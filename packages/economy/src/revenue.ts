import { and, eq, gte, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { calls, journalEntries, journalTx, ledgerAccounts, revenueSplits, type Db } from '@gw/db';
import type { Ledger } from '@gw/ledger';
import { maxBig, minBig } from '@gw/shared';
import { HOUR, toDate, windowOf, type EconomyConfig, type SplitBps } from './config.ts';

export interface SplitBuckets {
  provider: bigint;
  treasury: bigint;
  buyback: bigint;
  holder: bigint;
}

/**
 * Pure split. The provider bucket is at least the ACTUAL provider cost of the hour (capped at revenue), so the
 * platform never promises holders/buyback money it owes upstream. The rest is split treasury/buyback/holder in
 * proportion to their bps; integer rounding dust goes to the treasury. Buckets always sum to `revenue`.
 */
export function splitRevenue(revenue: bigint, providerActual: bigint, bps: SplitBps): SplitBuckets {
  if (revenue <= 0n) return { provider: 0n, treasury: 0n, buyback: 0n, holder: 0n };
  const provider = minBig(revenue, maxBig((revenue * BigInt(bps.provider)) / 10_000n, providerActual));
  const rest = revenue - provider;
  const denom = BigInt(bps.treasury + bps.buyback + bps.holder);
  const buyback = denom === 0n ? 0n : (rest * BigInt(bps.buyback)) / denom;
  const holder = denom === 0n ? 0n : (rest * BigInt(bps.holder)) / denom;
  return { provider, treasury: rest - buyback - holder, buyback, holder };
}

export type SplitOutcome = { status: 'not_ready' } | { status: 'done'; replayed: boolean; revenue: bigint; buckets: SplitBuckets };

/** Closes one hourly epoch: everything booked into `fees` during the hour is distributed in ONE journal tx. */
export class RevenueSplitter {
  readonly #db: Db;
  readonly #ledger: Ledger;
  readonly #cfg: EconomyConfig;

  constructor(db: Db, ledger: Ledger, cfg: EconomyConfig) {
    this.#db = db;
    this.#ledger = ledger;
    this.#cfg = cfg;
  }

  async split(epoch: bigint, now = new Date()): Promise<SplitOutcome> {
    const db = this.#db;
    const { start, end } = windowOf(epoch, HOUR);
    if (now.getTime() < toDate(end).getTime() + this.#cfg.graceMs) return { status: 'not_ready' };
    const [existing] = await db.select().from(revenueSplits).where(eq(revenueSplits.epoch, epoch));
    if (existing) return { status: 'done', replayed: true, revenue: existing.revenue, buckets: existing };

    const ids = await this.#ledger.ensureSystemAccounts();
    const [fees] = await db
      .select({ id: ledgerAccounts.id })
      .from(ledgerAccounts)
      .where(and(eq(ledgerAccounts.ownerType, 'fees'), isNull(ledgerAccounts.ownerId), eq(ledgerAccounts.kind, 'available')));
    const [{ revenue } = { revenue: '0' }] = await db
      .select({ revenue: sql<string>`coalesce(sum(${journalEntries.amountSigned}), 0)::text` })
      .from(journalEntries)
      .innerJoin(journalTx, eq(journalTx.id, journalEntries.txId))
      .where(
        and(
          eq(journalEntries.ledgerAccountId, fees!.id),
          ne(journalTx.type, 'revenue_split'),
          gte(journalTx.createdAt, toDate(start)),
          lt(journalTx.createdAt, toDate(end)),
        ),
      );
    const [{ actual } = { actual: '0' }] = await db
      .select({ actual: sql<string>`coalesce(sum(${calls.providerCost}), 0)::text` })
      .from(calls)
      .where(and(gte(calls.createdAt, toDate(start)), lt(calls.createdAt, toDate(end)), inArray(calls.status, ['ok', 'client_aborted'])));
    const rev = BigInt(revenue);
    const providerActual = BigInt(actual);
    const b = splitRevenue(rev, providerActual, this.#cfg.split);

    await db.transaction(async (tx) => {
      let journalTxId: string | null = null;
      if (rev > 0n) {
        const r = await this.#ledger.post(
          {
            type: 'revenue_split',
            idemKey: `split:${epoch}`,
            meta: { epoch: epoch.toString(), revenue: rev.toString(), providerActual: providerActual.toString() },
            lines: [
              { ledgerAccountId: ids.fees, amount: -rev },
              { ledgerAccountId: ids.provider_cost, amount: b.provider },
              { ledgerAccountId: ids.treasury, amount: b.treasury },
              { ledgerAccountId: ids.burn_reserve, amount: b.buyback },
              { ledgerAccountId: ids.holder_pool, amount: b.holder },
            ],
          },
          tx,
        );
        journalTxId = r.txId;
      }
      await tx
        .insert(revenueSplits)
        .values({ epoch, revenue: rev > 0n ? rev : 0n, providerActual, ...b, bps: JSON.stringify(this.#cfg.split), journalTxId })
        .onConflictDoNothing();
    });
    return { status: 'done', replayed: false, revenue: rev, buckets: b };
  }
}
