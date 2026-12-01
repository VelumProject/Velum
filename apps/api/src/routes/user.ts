import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { KeyView, SessionInfo } from '@gw/auth';
import { Errors } from '@gw/shared';
import type { ApiApp, ApiDeps } from '../deps.ts';
import { doc } from '../openapi.ts';
import { Key, KeyCreated, KeyList, Me, Ok, Sessions } from '../schemas.ts';

const siweBody = z.object({ message: z.string().max(4096), signature: z.string().max(20_000) });
const revokeAllBody = z.object({ include_current: z.boolean().default(false) });
const rotateBody = z.object({ grace_seconds: z.number().int().min(0).max(604_800).default(3600) });
import { clearCookie, clientContext, cookieNames, parseBody, parseId, setSessionCookie, usd, usdString } from '../http.ts';

const keyJson = (k: KeyView) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  cap_usd: usd(k.cap),
  spent_usd: usd(k.spent),
  reserved_usd: usd(k.reserved),
  rpm_limit: k.rpmLimit,
  tpm_limit: k.tpmLimit,
  expires_at: k.expiresAt,
  allowed_models: k.allowedModels,
  allowed_ips_cidr: k.allowedIpsCidr,
  pii_redaction: k.piiRedaction,
  revoked_at: k.revokedAt,
  last_used_at: k.lastUsedAt,
  rotated_from: k.rotatedFrom,
  created_at: k.createdAt,
});

const keySettings = z
  .object({
    name: z.string().min(1).max(64),
    cap_usd: usdString.nullable().optional(),
    rpm_limit: z.number().int().positive().nullable().optional(),
    tpm_limit: z.number().int().positive().nullable().optional(),
    expires_at: z.iso.datetime().nullable().optional(),
    allowed_models: z.array(z.string()).max(200).nullable().optional(),
    allowed_ips_cidr: z.array(z.string()).max(50).nullable().optional(),
    pii_redaction: z.boolean().optional(),
  })
  .strict();

function toSettings(b: Partial<z.infer<typeof keySettings>>) {
  const out: Record<string, unknown> = {};
  if (b.name !== undefined) out.name = b.name;
  if (b.cap_usd !== undefined) out.cap = b.cap_usd;
  if (b.rpm_limit !== undefined) out.rpmLimit = b.rpm_limit;
  if (b.tpm_limit !== undefined) out.tpmLimit = b.tpm_limit;
  if (b.expires_at !== undefined) out.expiresAt = b.expires_at === null ? null : new Date(b.expires_at);
  if (b.allowed_models !== undefined) out.allowedModels = b.allowed_models;
  if (b.allowed_ips_cidr !== undefined) out.allowedIpsCidr = b.allowed_ips_cidr;
  if (b.pii_redaction !== undefined) out.piiRedaction = b.pii_redaction;
  return out;
}

export function registerUserRoutes(app: ApiApp, d: ApiDeps): void {
  const names = cookieNames(d.http.cookieSecure);
  const maxAge = Math.floor(d.sessions.config.absoluteTtlMs / 1000);

  /** Resolve the session cookie (rotating it when due) or throw 401. */
  async function requireUser(req: FastifyRequest, reply: FastifyReply): Promise<SessionInfo> {
    const r = await d.sessions.authenticate(req.cookies[names.user]);
    if (!r) throw Errors.unauthorized('Sign in required');
    if (r.rotatedToken) setSessionCookie(reply, names.user, r.rotatedToken, maxAge, d.http.cookieSecure);
    return r.session;
  }

  // ---------------------------------------------------------------- SIWE
  app.post('/api/auth/nonce', doc({ summary: 'SIWE nonce (single use, 10 min)', tags: ['auth'], auth: 'public' }), async () => ({ nonce: await d.siwe.issueNonce(), expires_in: 600 }));

  app.post('/api/auth/verify', doc({ summary: 'Verify a SIWE message and start a session (EOA, EIP-1271, EIP-6492)', tags: ['auth'], auth: 'public', body: siweBody }), async (req, reply) => {
    const body = parseBody(siweBody, req.body);
    const { address, chainId } = await d.siwe.verify(body.message, body.signature as `0x${string}`);
    const acc = await d.accounts.findOrCreate(address);
    if (acc.status !== 'active') throw Errors.forbidden('Account is not active');
    const { token } = await d.sessions.create(acc.id, chainId, clientContext(req));
    setSessionCookie(reply, names.user, token, maxAge, d.http.cookieSecure);
    return { account: { id: acc.id, address, created: acc.created }, chain_id: chainId };
  });

  app.post('/api/auth/logout', doc({ summary: 'End this session', tags: ['auth'], auth: 'session', response: Ok }), async (req, reply) => {
    const r = await d.sessions.authenticate(req.cookies[names.user]);
    if (r) await d.sessions.revoke(r.session.accountId, r.session.id);
    clearCookie(reply, names.user, d.http.cookieSecure);
    return { ok: true };
  });

  // ---------------------------------------------------------------- me
  app.get('/api/me', doc({ summary: 'Account and balance', tags: ['account'], auth: 'session', response: Me }), async (req, reply) => {
    const s = await requireUser(req, reply);
    const acc = await d.accounts.get(s.accountId);
    if (!acc) throw Errors.unauthorized();
    const bal = await d.ledger.balance(s.accountId);
    return {
      id: acc.id,
      address: acc.address,
      status: acc.status,
      tier: acc.tier,
      chain_id: s.chainId,
      created_at: acc.createdAt,
      balance: { available_usd: usd(bal.available), held_usd: usd(bal.held) },
    };
  });

  // ---------------------------------------------------------------- sessions (device list)
  app.get('/api/sessions', doc({ summary: 'Signed-in devices', tags: ['account'], auth: 'session', response: Sessions }), async (req, reply) => {
    const s = await requireUser(req, reply);
    const list = await d.sessions.list(s.accountId, s.id, clientContext(req));
    return {
      data: list.map((x) => ({ id: x.id, device: x.deviceLabel, chain_id: x.chainId, created_at: x.createdAt, last_seen_at: x.lastSeenAt, current: x.current, same_network: x.sameNetwork })),
    };
  });

  app.delete('/api/sessions/:id', doc({ summary: 'Revoke one session', tags: ['account'], auth: 'session', response: Ok }), async (req, reply) => {
    const s = await requireUser(req, reply);
    const id = parseId((req.params as { id: string }).id);
    if (!(await d.sessions.revoke(s.accountId, id))) throw Errors.notFound('Session not found');
    if (id === s.id) clearCookie(reply, names.user, d.http.cookieSecure);
    return { ok: true };
  });

  app.post('/api/sessions/revoke-all', doc({ summary: 'Revoke other (or all) sessions', tags: ['account'], auth: 'session', body: revokeAllBody }), async (req, reply) => {
    const s = await requireUser(req, reply);
    const body = parseBody(revokeAllBody, req.body);
    const n = await d.sessions.revokeAll(s.accountId, body.include_current ? undefined : s.id);
    if (body.include_current) clearCookie(reply, names.user, d.http.cookieSecure);
    return { revoked: n };
  });

  // ---------------------------------------------------------------- API keys
  app.get('/api/keys', doc({ summary: 'List API keys', tags: ['keys'], auth: 'session', response: KeyList }), async (req, reply) => {
    const s = await requireUser(req, reply);
    return { data: (await d.keys.list(s.accountId)).map(keyJson) };
  });

  app.post('/api/keys', doc({ summary: 'Create an API key (shown once)', tags: ['keys'], auth: 'session', body: keySettings, response: KeyCreated, status: 201 }), async (req, reply) => {
    const s = await requireUser(req, reply);
    const body = parseBody(keySettings, req.body);
    const { key, view } = await d.keys.create(s.accountId, toSettings(body) as never);
    reply.status(201);
    return { key, notice: 'Store this key now. It will not be shown again.', ...keyJson(view) };
  });

  app.get('/api/keys/:id', doc({ summary: 'Get one API key', tags: ['keys'], auth: 'session', response: Key }), async (req, reply) => {
    const s = await requireUser(req, reply);
    return keyJson(await d.keys.get(s.accountId, parseId((req.params as { id: string }).id)));
  });

  app.patch('/api/keys/:id', doc({ summary: 'Update key limits / allow-lists', tags: ['keys'], auth: 'session', body: keySettings.partial(), response: Key }), async (req, reply) => {
    const s = await requireUser(req, reply);
    const body = parseBody(keySettings.partial(), req.body);
    return keyJson(await d.keys.update(s.accountId, parseId((req.params as { id: string }).id), toSettings(body)));
  });

  app.delete('/api/keys/:id', doc({ summary: 'Revoke an API key', tags: ['keys'], auth: 'session', response: Ok }), async (req, reply) => {
    const s = await requireUser(req, reply);
    await d.keys.revoke(s.accountId, parseId((req.params as { id: string }).id));
    return { ok: true };
  });

  app.post('/api/keys/:id/rotate', doc({ summary: 'Rotate a key (old one valid for a grace period)', tags: ['keys'], auth: 'session', body: rotateBody, response: KeyCreated, status: 201 }), async (req, reply) => {
    const s = await requireUser(req, reply);
    const body = parseBody(rotateBody, req.body);
    const { key, view } = await d.keys.rotate(s.accountId, parseId((req.params as { id: string }).id), body.grace_seconds);
    reply.status(201);
    return { key, notice: 'Store this key now. It will not be shown again.', ...keyJson(view) };
  });
}
