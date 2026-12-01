import { and, eq, isNull, sql } from 'drizzle-orm';
import { balancesCache, holds, journalEntries, ledgerAccounts, type Db } from '@gw/db';

export interface InvariantReport {
  ok: boolean;
  checkedAt: Date;
  /** SUM of every journal line ever written. Must be exactly 0. */
  globalSum: bigint;
  /** journal txs whose lines don't sum to zero (the deferred trigger should make this impossible). */
  unbalancedTxs: Array<{ txId: string; sum: bigint }>;
  /** balances_cache rows that differ from SUM(journal_entries). */
  drift: Array<{ ledgerAccountId: string; cached: bigint; computed: bigint }>;
  /** ledger accounts that have journal lines but no cache row. */
  missingCache: string[];
  /** floor-zero accounts whose recomputed balance is negative. */
  negative: Array<{ ledgerAccountId: string; computed: bigint }>;
  /** held accounts whose balance != SUM(open holds). */
  holdMismatch: Array<{ ledgerAccountId: string; held: bigint; openHolds: bigint }>;
}

/**
 * Recompute everything from the immutable journal and compare. Read-only.
 * Runs in a REPEATABLE READ snapshot so concurrent postings can't produce false positives.
 */
export async function checkInvariants(db: Db): Promise<InvariantReport> {
  return db.transaction(
    async (t) => {
      const sums = t
        .select({
          la: journalEntries.ledgerAccountId,
          total: sql<string>`sum(${journalEntries.amountSigned})`.as('total'),
        })
        .from(journalEntries)
        .groupBy(journalEntries.ledgerAccountId)
        .as('sums');

      const [g] = await t.select({ s: sql<string>`coalesce(sum(${journalEntries.amountSigned}), 0)::text` }).from(journalEntries);

      const unbalanced = await t
        .select({ txId: journalEntries.txId, s: sql<string>`sum(${journalEntries.amountSigned})::text` })
        .from(journalEntries)
        .groupBy(journalEntries.txId)
        .having(sql`sum(${journalEntries.amountSigned}) <> 0`)
        .limit(100);

      const drift = await t
        .select({
          id: balancesCache.ledgerAccountId,
          cached: sql<string>`${balancesCache.amount}::text`,
          computed: sql<string>`coalesce(${sums.total}, 0)::text`,
        })
        .from(balancesCache)
        .leftJoin(sums, eq(sums.la, balancesCache.ledgerAccountId))
        .where(sql`${balancesCache.amount} <> coalesce(${sums.total}, 0)`)
        .limit(1000);

      const missing = await t
        .select({ id: sums.la })
        .from(sums)
        .leftJoin(balancesCache, eq(balancesCache.ledgerAccountId, sums.la))
        .where(isNull(balancesCache.ledgerAccountId))
        .limit(1000);

      const negative = await t
        .select({ id: ledgerAccounts.id, computed: sql<string>`${sums.total}::text` })
        .from(sums)
        .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, sums.la))
        .where(and(eq(ledgerAccounts.allowNegative, false), sql`${sums.total} < 0`))
        .limit(1000);

      const open = t
        .select({ la: holds.heldLa, total: sql<string>`sum(${holds.amount})`.as('open_total') })
        .from(holds)
        .where(eq(holds.status, 'open'))
        .groupBy(holds.heldLa)
        .as('open');
      const holdMismatch = await t
        .select({
          id: ledgerAccounts.id,
          held: sql<string>`${balancesCache.amount}::text`,
          openHolds: sql<string>`coalesce(${open.total}, 0)::text`,
        })
        .from(ledgerAccounts)
        .innerJoin(balancesCache, eq(balancesCache.ledgerAccountId, ledgerAccounts.id))
        .leftJoin(open, eq(open.la, ledgerAccounts.id))
        .where(and(eq(ledgerAccounts.kind, 'held'), sql`${balancesCache.amount} <> coalesce(${open.total}, 0)`))
        .limit(1000);

      const report: InvariantReport = {
        ok: false,
        checkedAt: new Date(),
        globalSum: BigInt(g?.s ?? '0'),
        unbalancedTxs: unbalanced.map((r) => ({ txId: r.txId, sum: BigInt(r.s) })),
        drift: drift.map((r) => ({ ledgerAccountId: r.id, cached: BigInt(r.cached), computed: BigInt(r.computed) })),
        missingCache: missing.map((r) => r.id),
        negative: negative.map((r) => ({ ledgerAccountId: r.id, computed: BigInt(r.computed) })),
        holdMismatch: holdMismatch.map((r) => ({ ledgerAccountId: r.id, held: BigInt(r.held), openHolds: BigInt(r.openHolds) })),
      };
      report.ok =
        report.globalSum === 0n &&
        report.unbalancedTxs.length === 0 &&
        report.drift.length === 0 &&
        report.missingCache.length === 0 &&
        report.negative.length === 0 &&
        report.holdMismatch.length === 0;
      return report;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
