import { and, desc, eq, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';
import { calls, holderEpochs, holderRewards, journalEntries, journalTx, ledgerAccounts, stakes, type Db } from '@gw/db';

export type UsageGroup = 'day' | 'model' | 'key';

export interface UsageRow {
  day?: string;
  model?: string;
  key_id?: string | null;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  units: number;
  cost: bigint;
}

/** Only these journal meta keys are ever shown back to the user (ids, never upstream/provider internals). */
const META_KEYS = ['callId', 'model', 'chainId', 'txHash', 'epoch', 'keyId', 'tokens', 'promo', 'reason'] as const;

/** Read models for the console. Everything is scoped by account id at the query level. */
export class ConsoleQueries {
  readonly #db: Db;
  constructor(db: Db) {
    this.#db = db;
  }

  /** Aggregated usage from `calls` (kept 30 days). Billed statuses only; failed-free calls cost nothing. */
  async usage(accountId: string, q: { from: Date; to: Date; groupBy: UsageGroup[]; keyId?: string | undefined }): Promise<UsageRow[]> {
    const cols: Record<UsageGroup, SQL> = {
      day: sql`to_char(date_trunc('day', ${calls.createdAt} at time zone 'UTC'), 'YYYY-MM-DD')`,
      model: sql`${calls.modelId}`,
      key: sql`${calls.keyId}::text`,
    };
    const groups = q.groupBy.length ? q.groupBy : (['day'] as UsageGroup[]);
    const select: Record<string, SQL> = {
      calls: sql<number>`count(*)::int`,
      input_tokens: sql<number>`coalesce(sum(${calls.tokIn}), 0)::int`,
      output_tokens: sql<number>`coalesce(sum(${calls.tokOut}), 0)::int`,
      units: sql<number>`coalesce(sum(${calls.units}), 0)::int`,
      cost: sql<string>`coalesce(sum(${calls.cost}), 0)::text`,
    };
    for (const g of groups) select[g === 'key' ? 'key_id' : g] = cols[g];
    const where = and(eq(calls.accountId, accountId), gte(calls.createdAt, q.from), lt(calls.createdAt, q.to), inArray(calls.status, ['ok', 'client_aborted', 'upstream_error']), q.keyId ? eq(calls.keyId, q.keyId) : undefined);
    const rows = (await this.#db
      .select(select)
      .from(calls)
      .where(where)
      .groupBy(...groups.map((g) => cols[g]))
      .orderBy(...groups.map((g) => cols[g]))) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({ ...r, cost: BigInt(r.cost as string) }) as UsageRow);
  }

  /**
   * Balance activity: one item per journal tx that changed the account's TOTAL (available + held), newest first.
   * Holds are internal moves (net 0) and are left out; their settle/release shows the net effect.
   * Cursor = the tx's highest journal entry id (monotonic), so pages are stable while new activity arrives.
   */
  async activity(accountId: string, limit: number, before?: bigint) {
    const las = this.#db.select({ id: ledgerAccounts.id }).from(ledgerAccounts).where(and(eq(ledgerAccounts.ownerType, 'user'), eq(ledgerAccounts.ownerId, accountId)));
    const cursor = sql<string>`max(${journalEntries.id})`;
    const rows = await this.#db
      .select({ txId: journalEntries.txId, type: journalTx.type, meta: journalTx.meta, at: journalTx.createdAt, net: sql<string>`sum(${journalEntries.amountSigned})::text`, cursor: sql<string>`${cursor}::text` })
      .from(journalEntries)
      .innerJoin(journalTx, eq(journalTx.id, journalEntries.txId))
      .where(inArray(journalEntries.ledgerAccountId, las))
      .groupBy(journalEntries.txId, journalTx.type, journalTx.meta, journalTx.createdAt)
      .having(before !== undefined ? sql`sum(${journalEntries.amountSigned}) <> 0 and ${cursor} < ${before.toString()}::bigint` : sql`sum(${journalEntries.amountSigned}) <> 0`)
      .orderBy(desc(cursor))
      .limit(limit);
    return rows.map((r) => ({
      id: r.txId,
      type: r.type,
      amount: BigInt(r.net),
      at: r.at,
      cursor: r.cursor,
      details: Object.fromEntries(META_KEYS.filter((k) => r.meta[k] !== undefined).map((k) => [k, r.meta[k]])),
    }));
  }

  /** Staking positions (mirrored from chain), recent time-weighted weights and a projection of hourly credit. */
  async staking(accountId: string) {
    const positions = await this.#db.select().from(stakes).where(eq(stakes.accountId, accountId));
    const recent = await this.#db
      .select({ epoch: holderRewards.epoch, weight: holderRewards.weight, amount: holderRewards.amount, total: holderEpochs.totalWeight })
      .from(holderRewards)
      .innerJoin(holderEpochs, eq(holderEpochs.epoch, holderRewards.epoch))
      .where(eq(holderRewards.accountId, accountId))
      .orderBy(desc(holderRewards.epoch))
      .limit(24);
    const pools = await this.#db.select({ pool: holderEpochs.allocated }).from(holderEpochs).orderBy(desc(holderEpochs.epoch)).limit(24);
    const [{ total } = { total: '0' }] = await this.#db.select({ total: sql<string>`coalesce(sum(${stakes.weight}), 0)::text` }).from(stakes).where(eq(stakes.state, 'active'));
    const mine = positions.filter((p) => p.state === 'active').reduce((s, p) => s + p.weight, 0n);
    const avgPool = pools.length ? pools.reduce((s, p) => s + p.pool, 0n) / BigInt(pools.length) : 0n;
    const allWeight = BigInt(total);
    return {
      positions,
      activeWeight: mine,
      totalActiveWeight: allWeight,
      recent: recent.map((r) => ({ epoch: r.epoch, twabWeight: r.weight / 3_600n, shareBps: r.total > 0n ? Number((r.weight * 10_000n) / r.total) : 0, credit: r.amount })), // lint-allow-number (bps)
      // Estimate only: average recent pool x current share of active weight (eligibility thresholds still apply).
      projectedHourly: allWeight > 0n ? (avgPool * mine) / allWeight : 0n,
    };
  }

  async rewards(accountId: string, limit: number, before?: bigint) {
    return this.#db
      .select({ epoch: holderRewards.epoch, amount: holderRewards.amount, weight: holderRewards.weight, claimed: holderRewards.claimed, relayedAt: holderRewards.relayedAt, status: holderEpochs.status, chainId: holderEpochs.chainId, root: holderEpochs.merkleRoot, postedAt: holderEpochs.postedAt })
      .from(holderRewards)
      .innerJoin(holderEpochs, eq(holderEpochs.epoch, holderRewards.epoch))
      .where(and(eq(holderRewards.accountId, accountId), before !== undefined ? lt(holderRewards.epoch, before) : undefined))
      .orderBy(desc(holderRewards.epoch))
      .limit(limit);
  }
}
