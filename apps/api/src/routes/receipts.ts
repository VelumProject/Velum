import { Errors } from '@gw/shared';
import type { ApiApp, ApiDeps } from '../deps.ts';
import { doc } from '../openapi.ts';
import { ReceiptProof } from '../schemas.ts';
import { cookieNames, setSessionCookie } from '../http.ts';

export function registerReceiptRoutes(app: ApiApp, d: ApiDeps): void {
  const names = cookieNames(d.http.cookieSecure);
  const maxAge = Math.floor(d.sessions.config.absoluteTtlMs / 1000);

  /**
   * Inclusion proof of one of the caller's calls in the day's on-chain BillingCommitment. Anyone can then check
   * it with `verifyReceipt(epoch, receipt..., proof)` on the contract, without trusting this API.
   * Unknown, foreign and not-yet-committed calls all answer 404 (no existence oracle for other accounts' ids).
   */
  app.get<{ Params: { callId: string } }>('/api/receipts/:callId/proof', doc({ summary: 'Inclusion proof of a call in the on-chain billing commitment', tags: ['billing'], auth: 'session', response: ReceiptProof }), async (req, reply) => {
    const r = await d.sessions.authenticate(req.cookies[names.user]);
    if (!r) throw Errors.unauthorized('Sign in required');
    if (r.rotatedToken) setSessionCookie(reply, names.user, r.rotatedToken, maxAge, d.http.cookieSecure);
    if (!d.receipts) throw Errors.notImplemented('billing commitments are not configured');
    const proof = await d.receipts.proof(r.session.accountId, req.params.callId);
    if (!proof) throw Errors.notFound('No committed receipt for this call yet (commitments are daily)');
    return proof;
  });
}
