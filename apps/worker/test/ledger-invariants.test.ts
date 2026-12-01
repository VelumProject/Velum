import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts, balancesCache } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { Ledger } from '@gw/ledger';
import { createLogger, createRegistry } from '@gw/observability';
import { ledgerMetrics, runLedgerInvariants, runReleaseExpiredHolds } from '../src/jobs/ledger-invariants.ts';

let h: TestDb;
beforeAll(async () => {
  h = await createTestDb();
}, 120_000);
afterAll(async () => {
  await h?.close();
});

it('reports ok, then alerts via metric + log when the cache drifts', async () => {
  const lines: string[] = [];
  const logger = createLogger({ service: 'worker', destination: new Writable({ write: (c, _e, cb) => (lines.push(c.toString()), cb()) }) });
  const registry = createRegistry('worker', { defaultMetrics: false });
  const metrics = ledgerMetrics(registry);
  const ledger = new Ledger(h.db);
  await ledger.ensureSystemAccounts();
  const [u] = await h.db.insert(accounts).values({ addrHmac: randomBytes(8).toString('hex'), addrEnc: 'v1.x' }).returning();
  await ledger.deposit({ accountId: u!.id, amount: 1000n, idemKey: 'd1' });
  await ledger.hold({ accountId: u!.id, amount: 300n, idemKey: 'h1', ttlMs: 1 });

  expect((await runLedgerInvariants({ db: h.db, logger, metrics })).ok).toBe(true);
  expect((await registry.getSingleMetric('ledger_invariants_ok')!.get()).values[0]!.value).toBe(1);

  await new Promise((r) => setTimeout(r, 5));
  expect(await runReleaseExpiredHolds({ ledger, logger, metrics })).toBe(1);
  expect(await ledger.balance(u!.id)).toEqual({ available: 1000n, held: 0n });

  const { available } = await ledger.ensureUserAccounts(u!.id);
  await h.db.update(balancesCache).set({ amount: 999_999n }).where(eq(balancesCache.ledgerAccountId, available));
  const bad = await runLedgerInvariants({ db: h.db, logger, metrics });
  expect(bad.ok).toBe(false);
  expect((await registry.getSingleMetric('ledger_invariants_ok')!.get()).values[0]!.value).toBe(0);
  expect((await registry.getSingleMetric('ledger_drift_accounts')!.get()).values[0]!.value).toBe(1);
  expect(lines.join('')).toContain('LEDGER_INVARIANT_VIOLATION');
});
