import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, desc, eq, lt } from 'drizzle-orm';
import { z } from 'zod';
import { assets, deposits } from '@gw/db';
import { chainsWithContracts } from '@gw/onchain';
import { Errors, microToUsd } from '@gw/shared';
import type { ApiApp, ApiDeps } from '../deps.ts';
import { doc } from '../openapi.ts';
import { DepositAddresses, Deposits } from '../schemas.ts';
import { cookieNames, parseBody, setSessionCookie } from '../http.ts';

const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), before: z.iso.datetime().optional() });

export function registerDepositRoutes(app: ApiApp, d: ApiDeps): void {
  const names = cookieNames(d.http.cookieSecure);
  const maxAge = Math.floor(d.sessions.config.absoluteTtlMs / 1000);
  const user = async (req: FastifyRequest, reply: FastifyReply) => {
    const r = await d.sessions.authenticate(req.cookies[names.user]);
    if (!r) throw Errors.unauthorized('Sign in required');
    if (r.rotatedToken) setSessionCookie(reply, names.user, r.rotatedToken, maxAge, d.http.cookieSecure);
    if (!d.depositAddresses) throw Errors.notImplemented('deposits are not configured');
    return { s: r.session, svc: d.depositAddresses };
  };

  /** One CREATE2 forwarder per enabled chain; usable immediately (deployed lazily by the sweeper). */
  app.get('/api/deposits/addresses', doc({ summary: 'Your CREATE2 deposit address per chain and accepted tokens', tags: ['deposits'], auth: 'session', response: DepositAddresses }), async (req, reply) => {
    const { s, svc } = await user(req, reply);
    const out = [];
    for (const chainId of await chainsWithContracts(d.db)) {
      const a = await svc.assign(s.accountId, chainId);
      const tokens = await d.db.select({ symbol: assets.symbol, address: assets.address, decimals: assets.decimals }).from(assets).where(eq(assets.chainId, chainId));
      out.push({ chain_id: chainId, address: a.address, accepted_tokens: tokens });
    }
    return { data: out };
  });

  app.get('/api/deposits', doc({ summary: 'Deposit history with statuses (cursor: created_at)', tags: ['deposits'], auth: 'session', query: listQuery, response: Deposits }), async (req, reply) => {
    const { s } = await user(req, reply);
    const q = parseBody(listQuery, req.query);
    const rows = await d.db
      .select({ dep: deposits, symbol: assets.symbol, decimals: assets.decimals })
      .from(deposits)
      .innerJoin(assets, eq(assets.id, deposits.assetId))
      .where(and(eq(deposits.accountId, s.accountId), q.before ? lt(deposits.createdAt, new Date(q.before)) : undefined))
      .orderBy(desc(deposits.createdAt))
      .limit(q.limit);
    return {
      data: rows.map(({ dep, symbol, decimals }) => ({
        ref: dep.ref,
        chain_id: dep.chainId,
        tx_hash: dep.txHash,
        token: symbol,
        amount_raw: dep.amountRaw.toString(),
        decimals,
        usd: dep.usdMicro === null ? null : microToUsd(dep.usdMicro),
        status: dep.status,
        note: dep.status === 'review' ? 'Under manual review' : null,
        created_at: dep.createdAt,
        credited_at: dep.creditedAt,
      })),
      next_before: rows.length === q.limit ? rows[rows.length - 1]!.dep.createdAt.toISOString() : null,
    };
  });
}
