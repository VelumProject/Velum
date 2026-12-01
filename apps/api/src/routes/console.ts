import type { FastifyReply, FastifyRequest } from 'fastify';
import { encodeFunctionData, type Hex } from 'viem';
import { z } from 'zod';
import { MerkleCreditDistributorAbi } from '@gw/chain';
import { AppError, Errors, microToUsd } from '@gw/shared';
import type { ApiApp, ApiDeps } from '../deps.ts';
import { cookieNames, parseBody, setSessionCookie } from '../http.ts';
import { doc } from '../openapi.ts';
import { Activity, Claim, PromoRedeemed, Rewards, Staking, Usage } from '../schemas.ts';
import { ConsoleQueries, type UsageGroup } from '../services/console.ts';

const DAY = 86_400_000;

const usageQuery = z
  .object({
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    group_by: z
      .string()
      .regex(/^(day|model|key)(,(day|model|key))*$/)
      .default('day')
      .describe('comma-separated: day, model, key'),
    key_id: z.uuid().optional(),
    format: z.enum(['json', 'csv']).default('json'),
  })
  .strict();
const pageQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), before: z.string().regex(/^\d{1,20}$/).optional() }).strict();
const promoBody = z.object({ code: z.string().min(1).max(64) }).strict();

/** RFC 4180 CSV with formula-injection protection (cells starting with = + - @ are prefixed with '). */
export function toCsv(header: string[], rows: Array<Array<string | number | null | undefined>>): string {
  const cell = (v: string | number | null | undefined) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function registerConsoleRoutes(app: ApiApp, d: ApiDeps): void {
  const names = cookieNames(d.http.cookieSecure);
  const maxAge = Math.floor(d.sessions.config.absoluteTtlMs / 1000);
  const q = new ConsoleQueries(d.db);
  const user = async (req: FastifyRequest, reply: FastifyReply) => {
    const r = await d.sessions.authenticate(req.cookies[names.user]);
    if (!r) throw Errors.unauthorized('Sign in required');
    if (r.rotatedToken) setSessionCookie(reply, names.user, r.rotatedToken, maxAge, d.http.cookieSecure);
    return r.session;
  };

  app.get('/api/usage', doc({ summary: 'Usage aggregated by day / model / key (JSON or CSV)', tags: ['usage'], auth: 'session', query: usageQuery, response: Usage, produces: ['text/csv'] }), async (req, reply) => {
    const s = await user(req, reply);
    const p = parseBody(usageQuery, req.query);
    const to = p.to ? new Date(p.to) : new Date();
    const from = p.from ? new Date(p.from) : new Date(to.getTime() - 30 * DAY);
    if (from >= to || to.getTime() - from.getTime() > 31 * DAY) throw Errors.badRequest('from must be before to, at most 31 days apart (usage is kept 30 days)');
    const groupBy = [...new Set(p.group_by.split(','))] as UsageGroup[];
    const rows = await q.usage(s.accountId, { from, to, groupBy, keyId: p.key_id });
    if (p.format === 'csv') {
      const cols = [...groupBy.map((g) => (g === 'key' ? 'key_id' : g)), 'calls', 'input_tokens', 'output_tokens', 'units', 'cost_usd'];
      const csv = toCsv(cols, rows.map((r) => [...groupBy.map((g) => (g === 'key' ? r.key_id : r[g])), r.calls, r.input_tokens, r.output_tokens, r.units, microToUsd(r.cost)]));
      return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="usage-${from.toISOString().slice(0, 10)}-${to.toISOString().slice(0, 10)}.csv"`).send(csv);
    }
    return {
      from,
      to,
      group_by: groupBy,
      data: rows.map(({ cost, ...r }) => ({ ...r, cost_usd: microToUsd(cost) })),
      total_usd: microToUsd(rows.reduce((t, r) => t + r.cost, 0n)),
    };
  });

  app.get('/api/activity', doc({ summary: 'Balance activity (cursor-paginated, newest first)', tags: ['usage'], auth: 'session', query: pageQuery, response: Activity }), async (req, reply) => {
    const s = await user(req, reply);
    const p = parseBody(pageQuery, req.query);
    const items = await q.activity(s.accountId, p.limit, p.before ? BigInt(p.before) : undefined);
    return {
      data: items.map((i) => ({ id: i.id, type: i.type, amount_usd: microToUsd(i.amount), at: i.at, details: i.details })),
      next_before: items.length === p.limit ? items[items.length - 1]!.cursor : null,
    };
  });

  app.get('/api/staking', doc({ summary: 'Staking positions, recent time-weighted weight and projected credit', tags: ['token'], auth: 'session', response: Staking }), async (req, reply) => {
    const s = await user(req, reply);
    const st = await q.staking(s.accountId);
    return {
      positions: st.positions.map((p) => ({ chain_id: p.chainId, position_id: p.positionId.toString(), amount_raw: p.amountRaw.toString(), tier: p.tier, weight_raw: p.weight.toString(), state: p.state, since_block: p.sinceBlock.toString() })),
      active_weight_raw: st.activeWeight.toString(),
      share_of_active_weight_bps: st.totalActiveWeight > 0n ? Number((st.activeWeight * 10_000n) / st.totalActiveWeight) : 0, // lint-allow-number (bps)
      recent_epochs: st.recent.map((r) => ({ epoch: r.epoch.toString(), twab_weight_raw: r.twabWeight.toString(), share_bps: r.shareBps, credit_usd: microToUsd(r.credit) })),
      projected_hourly_credit_usd: microToUsd(st.projectedHourly),
    };
  });

  app.get('/api/rewards', doc({ summary: 'Holder-credit rewards by epoch', tags: ['token'], auth: 'session', query: pageQuery, response: Rewards }), async (req, reply) => {
    const s = await user(req, reply);
    const p = parseBody(pageQuery, req.query);
    const rows = await q.rewards(s.accountId, p.limit, p.before ? BigInt(p.before) : undefined);
    return {
      data: rows.map((r) => ({ epoch: r.epoch.toString(), amount_usd: microToUsd(r.amount), claimed: r.claimed, auto_claim_submitted: r.relayedAt !== null, epoch_status: r.status, chain_id: r.chainId, merkle_root: r.root })),
      next_before: rows.length === p.limit ? rows[rows.length - 1]!.epoch.toString() : null,
    };
  });

  app.get<{ Params: { epoch: string } }>('/api/rewards/:epoch/claim', doc({ summary: 'Merkle proof + calldata to claim a reward from your wallet', tags: ['token'], auth: 'session', response: Claim }), async (req, reply) => {
    const s = await user(req, reply);
    if (!/^\d{1,20}$/.test(req.params.epoch)) throw Errors.notFound();
    if (!d.rewards) throw Errors.notImplemented('rewards are not configured');
    const c = await d.rewards.claimData(s.accountId, BigInt(req.params.epoch));
    if (!c) throw Errors.notFound('No posted reward for this epoch');
    return {
      chain_id: c.chainId,
      contract: c.distributor,
      account: c.account,
      epoch: c.epoch.toString(),
      amount_micro_usd: c.amountMicroUsd.toString(),
      proof: c.proof,
      calldata: encodeFunctionData({ abi: MerkleCreditDistributorAbi, functionName: 'claim', args: [c.account, c.epoch, c.amountMicroUsd, c.proof as Hex[]] }),
    };
  });

  app.post('/api/promo/redeem', doc({ summary: 'Redeem a promo code (one per wallet; sybil rules apply)', tags: ['billing'], auth: 'session', body: promoBody, response: PromoRedeemed }), async (req, reply) => {
    const s = await user(req, reply);
    if (!d.promo) throw Errors.notImplemented('promo codes are not configured');
    if (await d.pauses?.isPaused('promo')) throw new AppError({ status: 503, type: 'service_unavailable', message: 'Promo redemption is paused', code: 'paused' });
    if (d.limiter) {
      const r = await d.limiter.consume([{ key: `promo:${s.accountId}`, limit: 10, windowMs: 3_600_000, cost: 1 }]);
      if (!r.ok) throw Errors.rateLimited('Too many promo attempts; try again later');
    }
    const body = parseBody(promoBody, req.body);
    const out = await d.promo.redeem(s.accountId, body.code);
    return { credited_usd: microToUsd(out.amount) };
  });
}
