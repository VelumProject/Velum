import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import Fastify, { type FastifyRequest } from 'fastify';
import type { ChangeRequest } from '@gw/anon';
import { AppError, Errors, microToUsd, toOpenAiError } from '@gw/shared';
import type { GatewayDeps, Principal } from './deps.ts';
import { handleChat } from './routes/chat.ts';
import { cancelJob, createJob, getJob, imagesGenerations, jobContent } from './routes/jobs.ts';
import { handleEmbeddings, listModels, outgoingPreview, trialSession } from './routes/other.ts';

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return undefined;
  return /^Bearer\s+(\S+)$/i.exec(h)?.[1];
}

/**
 * OpenAI-compatible gateway (/v1). Auth = API key (Bearer) or, without one, a signed free-trial cookie.
 * Inbound headers are never forwarded anywhere; adapters build upstream requests from scratch.
 */
export function buildGatewayApp(d: GatewayDeps) {
  const app = Fastify({
    loggerInstance: d.logger,
    trustProxy: d.http.trustProxy,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    bodyLimit: 32 * 1024 * 1024,
  });
  app.register(cookie);

  // CORS only for the configured web-app origins (browser trial / console use). API keys work without it.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin && d.http.allowedOrigins.includes(origin)) {
      void reply.header('access-control-allow-origin', origin).header('access-control-allow-credentials', 'true').header('vary', 'Origin');
      void reply.header('access-control-expose-headers', 'x-ratelimit-limit-requests, x-ratelimit-remaining-requests, retry-after, x-anon-change-signatures, ' + Object.values(receiptNames(d.brand)).join(', '));
      if (req.method === 'OPTIONS') {
        void reply.header('access-control-allow-methods', 'GET, POST, OPTIONS').header('access-control-allow-headers', 'authorization, content-type, x-anon-tokens, x-anon-change').header('access-control-max-age', '600');
        return reply.status(204).send();
      }
    }
  });

  app.setErrorHandler((err, req, reply) => {
    const fe = err as { statusCode?: number; code?: string };
    if (!(err instanceof AppError) && fe.statusCode && fe.statusCode < 500) {
      void reply.status(fe.statusCode).send(Errors.badRequest(fe.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' ? 'Content-Type must be application/json' : 'Bad request').toJSON());
      return;
    }
    const { status, body } = toOpenAiError(err);
    if (status >= 500 && !(err instanceof AppError)) req.log.error({ err }, 'request failed');
    void reply.status(status).send(body);
  });
  app.setNotFoundHandler((_req, reply) => {
    void reply.status(404).send(Errors.notFound('Unknown endpoint').toJSON());
  });

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    const r = await d.readiness.run();
    return reply.status(r.ok ? 200 : 503).send(r);
  });

  app.register(
    async (v1) => {
      // Public, no auth: trial session, attestation evidence, anonymous-credit issuer keys.
      v1.post('/trial/session', async (_req, reply) => trialSession(d, reply));
      v1.get('/attestation/:model', async (req) => attestationFor(d, req));
      v1.get('/anon/keys', async () => anonKeys(d));

      v1.addHook('preHandler', async (req) => {
        if (OPEN.has(req.routeOptions.url ?? '')) return;
        if (d.pauses && (await d.pauses.isPaused('gateway'))) throw paused('Inference is temporarily paused by the operator');
        const token = bearer(req);
        if (token) {
          // req.ip is used in memory only (CIDR allow-list); it is never stored or logged.
          req.principal = { kind: 'key', key: await d.keys.authenticate(token, { ip: req.ip }) };
          return;
        }
        const anon = req.headers['x-anon-tokens'];
        if (typeof anon === 'string' && anon) {
          if (!d.anon) throw Errors.notImplemented('Anonymous credits are not enabled on this gateway');
          if (d.pauses && (await d.pauses.isPaused('anon_credits'))) throw paused('Anonymous credits are temporarily paused');
          if (req.method !== 'POST' || !ANON_ROUTES.has(req.routeOptions.url ?? '')) throw Errors.badRequest('Anonymous credits are accepted on POST /v1/chat/completions, /v1/embeddings and /v1/outgoing');
          const change = parseChange(req.headers['x-anon-change']);
          req.principal = { kind: 'anon', redemption: await d.anon.redeem(anon), change };
          return;
        }
        const trial = d.trial.verify(req.cookies.gw_trial);
        // the model list (ids, context, public prices) is the same catalog the status page publishes: no key needed
        if (!trial && req.method === 'GET' && req.routeOptions.url === '/v1/models') return;
        if (!trial) throw Errors.unauthorized('Missing API key. Send "Authorization: Bearer <key>" or start a free trial.');
        if (d.pauses && (await d.pauses.isPaused('trial'))) throw paused('The free trial is temporarily paused');
        req.principal = { kind: 'trial', trialId: trial.trialId };
        // Trial quota is only consumed by billable endpoints (media has its own, smaller daily pool).
        const url = req.routeOptions.url;
        if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/embeddings')) await d.trial.admit(trial.trialId, req.ip);
        if (req.method === 'POST' && (url === '/v1/jobs' || url === '/v1/images/generations')) await d.trial.admit(trial.trialId, req.ip, { media: true });
      });

      // Anonymous tokens reserved by a request that never reached settlement (validation error, 4xx, ...) are
      // released so they stay spendable. Streams settle themselves (every exit path of streamChat settles).
      // onSend, not onResponse: the release must finish BEFORE the client sees the reply, otherwise a client that
      // retries at once with the same tokens races the release and is wrongly refused as a double spend (409).
      v1.addHook('onSend', async (req, _reply, payload) => {
        const p = req.principal;
        if (p?.kind === 'anon' && !p.redemption.closed && !p.streaming) await d.anon?.release(p.redemption).catch((err) => req.log.error({ err }, 'anon release failed'));
        return payload;
      });

      v1.get('/models', async (req) => listModels(d, req));
      v1.post('/chat/completions', async (req, reply) => handleChat(d, req, reply));
      v1.post('/embeddings', async (req, reply) => handleEmbeddings(d, req, reply));
      v1.post('/outgoing', async (req, reply) => outgoingPreview(d, req, reply));
      v1.post('/images/generations', async (req, reply) => imagesGenerations(d, req, reply));
      v1.post('/jobs', async (req, reply) => createJob(d, req, reply));
      v1.get('/jobs/:id', async (req) => getJob(d, req));
      v1.delete('/jobs/:id', async (req) => cancelJob(d, req));
      v1.get('/jobs/:id/content', async (req, reply) => jobContent(d, req, reply));
    },
    { prefix: '/v1' },
  );

  return app;
}

const paused = (message: string) => new AppError({ status: 503, type: 'service_unavailable', message, code: 'paused' });
const OPEN = new Set(['/v1/trial/session', '/v1/attestation/:model', '/v1/anon/keys']);
const ANON_ROUTES = new Set(['/v1/chat/completions', '/v1/embeddings', '/v1/outgoing']);

/** "X-Anon-Change: <keyId>:<blinded b64url>,<blinded b64url>,…" -> change request (optional). */
function parseChange(h: string | string[] | undefined): ChangeRequest | undefined {
  if (typeof h !== 'string' || !h) return undefined;
  const [keyId, list] = h.split(':');
  const blinded = (list ?? '').split(',').filter(Boolean);
  if (!keyId || !blinded.length || blinded.length > 50 || blinded.some((b) => !/^[A-Za-z0-9_-]+$/.test(b))) throw Errors.badRequest('malformed X-Anon-Change header');
  return { keyId, blinded: blinded.map((b) => Buffer.from(b, 'base64url')) };
}

/** Public attestation evidence for a sealed model: every TEE route, its verified report and the policy. */
async function attestationFor(d: GatewayDeps, req: FastifyRequest) {
  const id = (req.params as { model: string }).model;
  const model = await d.catalog.get(id);
  if (!model || !model.sealed) throw Errors.notFound('No sealed model with this id');
  if (!d.attestation) throw Errors.notImplemented('Attestation is not configured on this gateway');
  const routes = await d.router.plan(model.id, { inputTokens: 0, outputTokens: 0 }).catch(() => []);
  const out = [];
  for (const r of routes.filter((x) => x.kind === 'tee')) {
    const s = await d.attestation.check({ providerId: r.providerId, baseUrl: r.baseUrl });
    out.push({
      provider: r.providerId,
      status: s.status,
      reason: s.reason ?? null,
      verified_at: s.verifiedAt ? new Date(s.verifiedAt).toISOString() : null,
      report: s.report ?? null,
    });
  }
  return { model: model.id, sealed: true, routable: out.some((r) => r.status === 'valid'), policy: { ...d.attestation.verifier.policy(), reattest_after_seconds: Math.floor(d.attestation.maxAgeMs / 1000) }, routes: out };
}

async function anonKeys(d: GatewayDeps) {
  if (!d.anon) throw Errors.notImplemented('Anonymous credits are not enabled on this gateway');
  const keys = await d.anon.keys();
  return {
    suite: 'RSABSSA-SHA384-PSS-Randomized (RFC 9474)',
    data: keys.filter((k) => k.active).map((k) => ({ id: k.id, denomination_usd: microToUsd(k.denomination), public_key_spki_b64: k.publicSpki, modulus_bits: k.pub.modBits, expires_at: k.expiresAt.toISOString() })),
  };
}

function receiptNames(brand: string) {
  const slug = brand.replace(/[^A-Za-z0-9]/g, '') || 'Gateway';
  return { held: `X-${slug}-Held`, charged: `X-${slug}-Charged`, callId: `X-${slug}-Call-Id` };
}
