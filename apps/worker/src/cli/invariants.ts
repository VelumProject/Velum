// One-shot ledger invariant check (e.g. right after a load test): exits 1 on any violation.
//   DATABASE_URL=postgres://... pnpm invariants
import { createPgDb } from '@gw/db';
import { checkInvariants } from '@gw/ledger';
import { dbEnv, loadEnv } from '@gw/shared';

const env = loadEnv(dbEnv);
const db = createPgDb(env.DATABASE_URL, { max: 2, applicationName: 'gw-invariants' });
try {
  const r = await checkInvariants(db.db);
  const summary = {
    ok: r.ok,
    global_sum: r.globalSum.toString(),
    drift: r.drift.length,
    missing_cache: r.missingCache.length,
    unbalanced_txs: r.unbalancedTxs.length,
    negative: r.negative.length,
    hold_mismatch: r.holdMismatch.length,
    checked_at: r.checkedAt.toISOString(),
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  process.exitCode = r.ok ? 0 : 1;
} finally {
  await db.close();
}
