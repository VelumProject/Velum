import type { Db } from '@gw/db';
import { checkInvariants, type InvariantReport, type Ledger } from '@gw/ledger';
import { Counter, Gauge, type Logger, type Registry } from '@gw/observability';

export interface LedgerMetrics {
  ok: Gauge;
  drift: Gauge;
  unbalanced: Gauge;
  negative: Gauge;
  holdMismatch: Gauge;
  globalSumAbs: Gauge;
  lastRun: Gauge;
  runs: Counter<'result'>;
  expiredReleased: Counter;
}

export function ledgerMetrics(registry: Registry): LedgerMetrics {
  const g = (name: string, help: string) => new Gauge({ name, help, registers: [registry] });
  return {
    ok: g('ledger_invariants_ok', '1 if the last invariant check passed, 0 otherwise'),
    drift: g('ledger_drift_accounts', 'balances_cache rows that differ from SUM(journal_entries)'),
    unbalanced: g('ledger_unbalanced_tx', 'journal txs whose entries do not sum to zero'),
    negative: g('ledger_negative_accounts', 'floor-zero accounts with a negative recomputed balance'),
    holdMismatch: g('ledger_hold_mismatch_accounts', 'held accounts whose balance != sum of open holds'),
    globalSumAbs: g('ledger_global_sum_abs_micro', '|sum of all journal entries| (must be 0)'),
    lastRun: g('ledger_invariants_last_run_timestamp_seconds', 'unix time of the last completed check'),
    runs: new Counter({ name: 'ledger_invariant_runs_total', help: 'invariant check runs', labelNames: ['result'], registers: [registry] }),
    expiredReleased: new Counter({ name: 'ledger_expired_holds_released_total', help: 'expired holds auto-released', registers: [registry] }),
  };
}

/** Recompute balances from journals and alert (metric + error log) on any drift. Read-only. */
export async function runLedgerInvariants(deps: { db: Db; logger: Logger; metrics: LedgerMetrics }): Promise<InvariantReport> {
  const r = await checkInvariants(deps.db);
  const m = deps.metrics;
  m.ok.set(r.ok ? 1 : 0);
  m.drift.set(r.drift.length + r.missingCache.length);
  m.unbalanced.set(r.unbalancedTxs.length);
  m.negative.set(r.negative.length);
  m.holdMismatch.set(r.holdMismatch.length);
  const abs = r.globalSum < 0n ? -r.globalSum : r.globalSum;
  m.globalSumAbs.set(abs > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(abs));
  m.lastRun.set(Math.floor(r.checkedAt.getTime() / 1000));
  m.runs.inc({ result: r.ok ? 'ok' : 'violation' });

  if (r.ok) {
    deps.logger.info('ledger invariants ok');
  } else {
    // Only ids and amounts: no addresses, no PII.
    deps.logger.error(
      {
        alert: 'LEDGER_INVARIANT_VIOLATION',
        globalSum: r.globalSum.toString(),
        drift: r.drift.slice(0, 20).map((d) => ({ la: d.ledgerAccountId, cached: d.cached.toString(), computed: d.computed.toString() })),
        missingCache: r.missingCache.slice(0, 20),
        unbalancedTxs: r.unbalancedTxs.slice(0, 20).map((u) => ({ tx: u.txId, sum: u.sum.toString() })),
        negative: r.negative.slice(0, 20).map((n) => ({ la: n.ledgerAccountId, computed: n.computed.toString() })),
        holdMismatch: r.holdMismatch.slice(0, 20).map((h) => ({ la: h.ledgerAccountId, held: h.held.toString(), open: h.openHolds.toString() })),
      },
      'ledger invariant violation',
    );
  }
  return r;
}

export async function runReleaseExpiredHolds(deps: { ledger: Ledger; logger: Logger; metrics: LedgerMetrics }): Promise<number> {
  const n = await deps.ledger.releaseExpired();
  if (n > 0) {
    deps.metrics.expiredReleased.inc(n);
    deps.logger.warn({ released: n }, 'released expired holds');
  }
  return n;
}
