import { z } from 'zod';
import { InsufficientFundsError } from '@gw/ledger';
import { Errors, microToUsd } from '@gw/shared';
import type { ApiApp, ApiDeps } from '../deps.ts';
import { doc } from '../openapi.ts';
import { Status } from '../schemas.ts';
import { cookieNames, parseBody, setSessionCookie } from '../http.ts';

const issueBody = z.object({ key_id: z.string().min(1).max(64), blinded: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/).max(2_000)).min(1).max(200) }).strict();

export function registerTransparencyRoutes(app: ApiApp, d: ApiDeps): void {
  const names = cookieNames(d.http.cookieSecure);
  const maxAge = Math.floor(d.sessions.config.absoluteTtlMs / 1000);

  /** Public, unauthenticated: build identity, contracts, health, success rates, retention evidence. */
  app.get('/api/status', doc({ summary: 'Public transparency status', tags: ['transparency'], auth: 'public', response: Status }), async (_req, reply) => {
    if (!d.status) throw Errors.notImplemented('status is not configured');
    void reply.header('cache-control', 'public, max-age=15');
    return d.status.get();
  });

  /**
   * Convert balance into anonymous credit: the client sends BLINDED token messages; we debit
   * n x denomination and return blind signatures. We never see the tokens themselves, so later spends on /v1
   * cannot be linked back to this account (beyond timing/amount correlation, see SECURITY.md).
   */
  app.post('/api/anon/issue', doc({ summary: 'Blind-sign anonymous credit tokens (RFC 9474)', tags: ['billing'], auth: 'session', body: issueBody }), async (req, reply) => {
    const r = await d.sessions.authenticate(req.cookies[names.user]);
    if (!r) throw Errors.unauthorized('Sign in required');
    if (r.rotatedToken) setSessionCookie(reply, names.user, r.rotatedToken, maxAge, d.http.cookieSecure);
    if (!d.anon) throw Errors.notImplemented('anonymous credits are not enabled');
    const body = parseBody(issueBody, req.body);
    try {
      const out = await d.anon.issue(r.session.accountId, body.key_id, body.blinded.map((b) => Buffer.from(b, 'base64url')));
      return { key_id: body.key_id, signatures: out.signatures.map((s) => s.toString('base64url')), charged_usd: microToUsd(out.amount) };
    } catch (e) {
      if (e instanceof InsufficientFundsError) throw Errors.insufficientFunds('Insufficient balance for this many tokens');
      throw e;
    }
  });
}
