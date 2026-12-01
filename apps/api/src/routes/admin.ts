import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AdminRole } from '@gw/auth';
import type { ApiApp, ApiDeps } from '../deps.ts';
import { doc } from '../openapi.ts';
import { clearCookie, clientContext, cookieNames, parseBody, parseId, setSessionCookie } from '../http.ts';

const role = z.enum(['owner', 'operator', 'viewer']);
const siweBody = z.object({ message: z.string().max(4096), signature: z.string().max(20_000) });
const totpBody = z.object({ code: z.string().regex(/^\d{6}$/) });
const passwordBody = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) });
const addAdminBody = z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), role });
const patchAdminBody = z.object({ role: role.optional(), disabled: z.boolean().optional(), reset_totp: z.boolean().optional() }).strict();
const auditPageQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().regex(/^\d+$/).transform((s) => BigInt(s)).optional() });

export function registerAdminRoutes(app: ApiApp, d: ApiDeps): void {
  const names = cookieNames(d.http.cookieSecure);
  const maxAge = Math.floor(d.admin.config.sessionTtlMs / 1000);
  const auth = (req: FastifyRequest, min: AdminRole = 'viewer') => d.admin.authenticate(req.cookies[names.admin], min);

  // ---------------------------------------------------------------- login: SIWE (allow-listed) + TOTP
  app.post('/api/admin/auth/nonce', doc({ summary: 'Admin SIWE nonce', tags: ['admin-auth'], auth: 'public' }), async () => ({ nonce: await d.siwe.issueNonce(), expires_in: 600 }));

  app.post('/api/admin/auth/verify', doc({ summary: 'Admin wallet sign-in (allow-listed); TOTP required next', tags: ['admin-auth'], auth: 'public', body: siweBody }), async (req, reply) => {
    const body = parseBody(siweBody, req.body);
    const { address } = await d.siwe.verify(body.message, body.signature as `0x${string}`);
    const r = await d.admin.startLogin(address, clientContext(req));
    setSessionCookie(reply, names.admin, r.token, maxAge, d.http.cookieSecure);
    return r.enrollment
      ? { totp_required: true, enrollment: { secret: r.enrollment.secret, otpauth_uri: r.enrollment.otpauthUri } }
      : { totp_required: true };
  });

  app.get('/api/admin/auth/methods', doc({ summary: 'Which admin sign-in methods are enabled', tags: ['admin-auth'], auth: 'public' }), async () => ({
    wallet: true,
    password: d.admin.passwordLoginEnabled,
  }));

  app.post('/api/admin/auth/password', doc({ summary: 'Admin username + password sign-in; TOTP required next', tags: ['admin-auth'], auth: 'public', body: passwordBody }), async (req, reply) => {
    const body = parseBody(passwordBody, req.body);
    const r = await d.admin.startPasswordLogin(body.username, body.password, clientContext(req));
    setSessionCookie(reply, names.admin, r.token, maxAge, d.http.cookieSecure);
    if (r.totpRequired === false) return { totp_required: false };
    return r.enrollment
      ? { totp_required: true, enrollment: { secret: r.enrollment.secret, otpauth_uri: r.enrollment.otpauthUri } }
      : { totp_required: true };
  });

  app.post('/api/admin/auth/totp', doc({ summary: 'Complete admin login with a TOTP code', tags: ['admin-auth'], auth: 'admin', body: totpBody }), async (req) => {
    const body = parseBody(totpBody, req.body);
    const p = await d.admin.verifyTotp(req.cookies[names.admin], body.code);
    return { admin_id: p.adminId, role: p.role };
  });

  app.post('/api/admin/auth/logout', doc({ summary: 'End the admin session', tags: ['admin-auth'], auth: 'admin' }), async (req, reply) => {
    const p = await auth(req).catch(() => null);
    if (p) await d.admin.logout(p);
    clearCookie(reply, names.admin, d.http.cookieSecure);
    return { ok: true };
  });

  // ---------------------------------------------------------------- admin endpoints (Phase 9 adds the rest)
  app.get('/api/admin/me', doc({ summary: 'Current admin and role', tags: ['admin'], auth: 'admin', role: 'viewer' }), async (req) => {
    const p = await auth(req);
    return { admin_id: p.adminId, role: p.role };
  });

  app.get('/api/admin/admins', doc({ summary: 'List admins', tags: ['admin'], auth: 'admin', role: 'viewer' }), async (req) => {
    await auth(req, 'viewer');
    return { data: await d.admin.listAdmins() };
  });

  app.post('/api/admin/admins', doc({ summary: 'Allow-list an admin wallet', tags: ['admin'], auth: 'admin', role: 'owner', body: addAdminBody, status: 201 }), async (req, reply) => {
    const p = await auth(req, 'owner');
    const body = parseBody(addAdminBody, req.body);
    reply.status(201);
    return d.admin.addAdmin(p, body.address, body.role);
  });

  app.patch('/api/admin/admins/:id', doc({ summary: 'Change role / disable / reset TOTP', tags: ['admin'], auth: 'admin', role: 'owner', body: patchAdminBody }), async (req) => {
    const p = await auth(req, 'owner');
    const body = parseBody(patchAdminBody, req.body);
    await d.admin.updateAdmin(p, parseId((req.params as { id: string }).id), {
      ...(body.role ? { role: body.role } : {}),
      ...(body.disabled !== undefined ? { disabled: body.disabled } : {}),
      ...(body.reset_totp ? { resetTotp: true } : {}),
    });
    return { ok: true };
  });

  app.get('/api/admin/audit', doc({ summary: 'Audit log (newest first)', tags: ['admin'], auth: 'admin', role: 'viewer', query: auditPageQuery }), async (req) => {
    await auth(req, 'viewer');
    const q = parseBody(auditPageQuery, req.query);
    const rows = await d.admin.auditPage(q.limit, q.before);
    return {
      data: rows.map((r) => ({ id: r.id.toString(), actor: r.actor, actor_id: r.actorId, action: r.action, target: r.target, diff: r.diff, created_at: r.createdAt })),
      next_before: rows.length ? rows[rows.length - 1]!.id.toString() : null,
    };
  });
}
