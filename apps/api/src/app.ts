import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { AppError, Errors, toOpenAiError } from '@gw/shared';
import type { ApiDeps } from './deps.ts';
import { registerAdminRoutes } from './routes/admin.ts';
import { registerUserRoutes } from './routes/user.ts';
import { registerWebhookRoutes } from './routes/webhooks.ts';
import { registerDepositRoutes } from './routes/deposits.ts';
import { registerReceiptRoutes } from './routes/receipts.ts';
import { registerTransparencyRoutes } from './routes/transparency.ts';
import { registerConsoleRoutes } from './routes/console.ts';
import { registerAdminOpsRoutes } from './routes/admin-ops.ts';
import { registerTokenRoutes } from './routes/token.ts';
import { doc, OpenApiRegistry } from './openapi.ts';

declare module 'fastify' {
  interface FastifyInstance {
    openapi: OpenApiRegistry;
  }
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Account / console API (cookie sessions). */
export function buildApiApp(d: ApiDeps) {
  const app = Fastify({
    loggerInstance: d.logger,
    trustProxy: d.http.trustProxy,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    bodyLimit: 256 * 1024,
  });

  app.register(cookie);

  // CSRF: SameSite=Lax cookies + every state-changing /api request must come from an allowed Origin.
  // Fastify only parses JSON/text bodies, so classic form posts are rejected with 415 anyway.
  app.addHook('onRequest', async (req) => {
    if (!UNSAFE.has(req.method) || !req.url.startsWith('/api/')) return;
    const origin = req.headers.origin;
    if (!origin || !d.http.allowedOrigins.includes(origin)) {
      throw new AppError({ status: 403, type: 'permission_error', message: 'Origin not allowed', code: 'bad_origin' });
    }
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    // private by default; only public, aggregate-only routes (e.g. /api/status) opt into caching
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    // Fastify validation / content-type errors -> 4xx in OpenAI shape
    const fe = err as { statusCode?: number; code?: string };
    if (!(err instanceof AppError) && fe.statusCode && fe.statusCode < 500) {
      void reply.status(fe.statusCode).send(Errors.badRequest(fe.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' ? 'Unsupported content type' : 'Bad request').toJSON());
      return;
    }
    const { status, body } = toOpenAiError(err);
    if (status >= 500) req.log.error({ err }, 'request failed');
    void reply.status(status).send(body);
  });
  app.setNotFoundHandler((_req, reply) => {
    void reply.status(404).send(Errors.notFound('Unknown endpoint').toJSON());
  });

  // Brute-force protection on sign-in: per hashed client IP (the raw IP never reaches Redis).
  app.addHook('onRequest', async (req) => {
    if (!d.limiter || !d.ipHash || req.method !== 'POST' || !/^\/api\/(admin\/)?auth\//.test(req.url)) return;
    const r = await d.limiter.consume([{ key: `auth:${d.ipHash(req.ip)}`, limit: 30, windowMs: 60_000, cost: 1 }]);
    if (!r.ok) throw Errors.rateLimited('Too many sign-in attempts; try again in a minute');
  });

  const openapi = new OpenApiRegistry();
  app.addHook('onRoute', (r) => openapi.collect(r));
  app.get('/api/openapi.json', doc({ summary: 'This OpenAPI 3.1 document', tags: ['meta'], auth: 'public' }), async (_req, reply) => {
    void reply.header('cache-control', 'public, max-age=300');
    return openapi.build({ title: `${d.brand ?? 'Gateway'} console API`, version: d.buildSha });
  });
  app.decorate('openapi', openapi);

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    const r = await d.readiness.run();
    return reply.status(r.ok ? 200 : 503).send(r);
  });
  app.get('/api/version', doc({ summary: 'Build identifier', tags: ['meta'], auth: 'public' }), async () => ({ build: d.buildSha }));

  registerUserRoutes(app, d);
  registerAdminRoutes(app, d);
  registerWebhookRoutes(app, d);
  registerDepositRoutes(app, d);
  registerReceiptRoutes(app, d);
  registerTransparencyRoutes(app, d);
  registerConsoleRoutes(app, d);
  registerAdminOpsRoutes(app, d);
  registerTokenRoutes(app, d);
  return app;
}
