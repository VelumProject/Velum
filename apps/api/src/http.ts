import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ClientContext } from '@gw/auth';
import { Errors, microToUsd, usdToMicro } from '@gw/shared';

export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw Errors.badRequest(i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'invalid body', i?.path.join('.') || undefined);
  }
  return r.data;
}

export function parseId(raw: unknown): string {
  const r = z.uuid().safeParse(raw);
  if (!r.success) throw Errors.notFound();
  return r.data;
}

export function clientContext(req: FastifyRequest): ClientContext {
  const ua = req.headers['user-agent'];
  return { ip: req.ip, userAgent: typeof ua === 'string' ? ua.slice(0, 512) : '' };
}

/** "12.34" (max 6 dp) -> bigint micro-USD. */
export const usdString = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,6})?$/, 'must be a USD amount like "12.50"')
  .transform((s) => usdToMicro(s));

export const usd = (v: bigint | null | undefined) => (v === null || v === undefined ? null : microToUsd(v));

export interface CookieNames {
  user: string;
  admin: string;
}

export function cookieNames(secure: boolean): CookieNames {
  // __Host- prefix pins the cookie to this exact host, Path=/, Secure, no Domain.
  return secure ? { user: '__Host-gw_session', admin: '__Host-gw_admin' } : { user: 'gw_session', admin: 'gw_admin' };
}

export function setSessionCookie(reply: FastifyReply, name: string, token: string, maxAgeSec: number, secure: boolean): void {
  reply.setCookie(name, token, { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: maxAgeSec });
}

export function clearCookie(reply: FastifyReply, name: string, secure: boolean): void {
  reply.clearCookie(name, { httpOnly: true, secure, sameSite: 'lax', path: '/' });
}
