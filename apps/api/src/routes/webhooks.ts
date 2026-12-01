import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { WebhookView } from '@gw/media';
import { Errors } from '@gw/shared';
import type { ApiApp, ApiDeps } from '../deps.ts';
import { doc } from '../openapi.ts';
import { Ok } from '../schemas.ts';
import { cookieNames, parseBody, parseId, setSessionCookie } from '../http.ts';

const createBody = z.object({ url: z.string().max(2048), events: z.array(z.string()).min(1).max(10) }).strict();
const patchBody = z.object({ enabled: z.boolean() }).strict();
const json = (w: WebhookView) => ({ id: w.id, url: w.url, events: w.events, enabled: w.enabled, disabled_reason: w.disabledReason, created_at: w.createdAt });

export function registerWebhookRoutes(app: ApiApp, d: ApiDeps): void {
  const names = cookieNames(d.http.cookieSecure);
  const maxAge = Math.floor(d.sessions.config.absoluteTtlMs / 1000);
  const user = async (req: FastifyRequest, reply: FastifyReply) => {
    const r = await d.sessions.authenticate(req.cookies[names.user]);
    if (!r) throw Errors.unauthorized('Sign in required');
    if (r.rotatedToken) setSessionCookie(reply, names.user, r.rotatedToken, maxAge, d.http.cookieSecure);
    if (!d.webhooks) throw Errors.notImplemented('webhooks are not configured');
    return { s: r.session, wh: d.webhooks };
  };

  app.get('/api/webhooks', doc({ summary: 'List webhooks', tags: ['webhooks'], auth: 'session' }), async (req, reply) => {
    const { s, wh } = await user(req, reply);
    return { data: (await wh.list(s.accountId)).map(json), signature_header: wh.signatureHeader };
  });

  app.post('/api/webhooks', doc({ summary: 'Create a webhook (signing secret shown once)', tags: ['webhooks'], auth: 'session', body: createBody, status: 201 }), async (req, reply) => {
    const { s, wh } = await user(req, reply);
    const body = parseBody(createBody, req.body);
    const { secret, view } = await wh.create(s.accountId, body);
    reply.status(201);
    return {
      ...json(view),
      secret,
      signature_header: wh.signatureHeader,
      notice: 'Store this secret now. It will not be shown again. Verify each delivery: HMAC-SHA256(secret, "<t>.<raw body>") must equal v1 in the signature header, and t must be recent.',
    };
  });

  app.patch('/api/webhooks/:id', doc({ summary: 'Enable / disable a webhook', tags: ['webhooks'], auth: 'session', body: patchBody, response: Ok }), async (req, reply) => {
    const { s, wh } = await user(req, reply);
    const body = parseBody(patchBody, req.body);
    await wh.setEnabled(s.accountId, parseId((req.params as { id: string }).id), body.enabled);
    return { ok: true };
  });

  app.delete('/api/webhooks/:id', doc({ summary: 'Delete a webhook', tags: ['webhooks'], auth: 'session', response: Ok }), async (req, reply) => {
    const { s, wh } = await user(req, reply);
    await wh.remove(s.accountId, parseId((req.params as { id: string }).id));
    return { ok: true };
  });

  app.post('/api/webhooks/:id/test', doc({ summary: 'Send a signed test event', tags: ['webhooks'], auth: 'session', status: 202 }), async (req, reply) => {
    const { s, wh } = await user(req, reply);
    await wh.test(s.accountId, parseId((req.params as { id: string }).id));
    reply.status(202);
    return { queued: true };
  });
}
