import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { balancesCache, journalEntries, journalTx, holds } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import {
  checkInvariants,
  IdempotencyConflictError,
  InsufficientFundsError,
  Ledger,
  UnbalancedPostingError,
} from '../src/index.ts';
import { newUser, rid } from './helpers.ts';

let h: TestDb;
let ledger: Ledger;
const overages: bigint[] = [];

beforeAll(async () => {
  h = await createTestDb();
  ledger = new Ledger(h.db, { onEvent: (e) => overages.push(e.overage) });
  await ledger.ensureSystemAccounts();
});
afterAll(async () => {
  await h?.close();
});

describe('deposits', () => {
  it('credits once per natural key', async () => {
    const u = await newUser(h.db);
    const key = `31337:0x${rid()}:0`;
    const a = await ledger.deposit({ accountId: u, amount: 5_000_000n, idemKey: key });
    const b = await ledger.deposit({ accountId: u, amount: 5_000_000n, idemKey: key });
    expect(a.replayed).toBe(false);
    expect(b).toEqual({ txId: a.txId, replayed: true });
    expect(await ledger.balance(u)).toEqual({ available: 5_000_000n, held: 0n });
  });

  it('handles NUMERIC(38,0)-scale amounts without precision loss', async () => {
    const u = await newUser(h.db);
    const big = 10n ** 30n + 7n;
    await ledger.deposit({ accountId: u, amount: big, idemKey: rid() });
    expect((await ledger.balance(u)).available).toBe(big);
  });

  it('reverses a deposit with compensating entries (original untouched)', async () => {
    const u = await newUser(h.db);
    const d = await ledger.deposit({ accountId: u, amount: 700n, idemKey: rid() });
    const r = await ledger.reverse({ txId: d.txId, idemKey: `reorg:${d.txId}` });
    const again = await ledger.reverse({ txId: d.txId, idemKey: `reorg:${d.txId}` });
    expect(again.replayed).toBe(true);
    expect(r.replayed).toBe(false);
    expect(await ledger.balance(u)).toEqual({ available: 0n, held: 0n });
    const orig = await h.db.select().from(journalEntries).where(eq(journalEntries.txId, d.txId));
    expect(orig).toHaveLength(2);
  });
});

describe('holds', () => {
  it('moves available -> held and rejects overdraft without side effects', async () => {
    const u = await newUser(h.db);
    await ledger.deposit({ accountId: u, amount: 1_000n, idemKey: rid() });
    const hold = await ledger.hold({ accountId: u, amount: 600n, idemKey: rid() });
    expect(await ledger.balance(u)).toEqual({ available: 400n, held: 600n });

    const key = rid();
    await expect(ledger.hold({ accountId: u, amount: 401n, idemKey: key })).rejects.toBeInstanceOf(InsufficientFundsError);
    expect(await ledger.balance(u)).toEqual({ available: 400n, held: 600n });
    // the failed attempt left no journal_tx behind, so the key is reusable
    const tx = await h.db.select().from(journalTx).where(eq(journalTx.idemKey, `hold:${key}`));
    expect(tx).toHaveLength(0);
    expect(hold.replayed).toBe(false);
  });

  it('is idempotent and detects key reuse with different parameters', async () => {
    const u = await newUser(h.db);
    await ledger.deposit({ accountId: u, amount: 1_000n, idemKey: rid() });
    const key = rid();
    const a = await ledger.hold({ accountId: u, amount: 100n, idemKey: key });
    const b = await ledger.hold({ accountId: u, amount: 100n, idemKey: key });
    expect(b.holdId).toBe(a.holdId);
    expect(b.replayed).toBe(true);
    await expect(ledger.hold({ accountId: u, amount: 200n, idemKey: key })).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await ledger.balance(u)).toEqual({ available: 900n, held: 100n });
  });

  it('runs guards inside the hold transaction; a failing guard rolls everything back', async () => {
    const u = await newUser(h.db);
    await ledger.deposit({ accountId: u, amount: 1_000n, idemKey: rid() });
    const guardErr = new Error('key spend cap exceeded');
    await expect(
      ledger.hold({
        accountId: u,
        amount: 100n,
        idemKey: rid(),
        guards: [
          async () => {
            throw guardErr;
          },
        ],
      }),
    ).rejects.toBe(guardErr);
    expect(await ledger.balance(u)).toEqual({ available: 1_000n, held: 0n });
  });

  it('composes into a caller transaction via savepoint (caller can recover from a failed hold)', async () => {
    const u = await newUser(h.db);
    await ledger.deposit({ accountId: u, amount: 100n, idemKey: rid() });
    const result = await h.db.transaction(async (tx) => {
      const ok = await ledger.hold({ accountId: u, amount: 60n, idemKey: rid() }, tx);
      await expect(ledger.hold({ accountId: u, amount: 60n, idemKey: rid() }, tx)).rejects.toBeInstanceOf(InsufficientFundsError);
      const ok2 = await ledger.hold({ accountId: u, amount: 40n, idemKey: rid() }, tx);
      return [ok, ok2];
    });
    expect(result).toHaveLength(2);
    expect(await ledger.balance(u)).toEqual({ available: 0n, held: 100n });
  });
});

describe('settle / release', () => {
  it('charges actual cost and releases the remainder exactly once', async () => {
    const u = await newUser(h.db);
    await ledger.deposit({ accountId: u, amount: 1_000n, idemKey: rid() });
    const { holdId } = await ledger.hold({ accountId: u, amount: 500n, idemKey: rid() });
    const feesBefore = (await ledger.systemBalances()).fees;
    const s = await ledger.settle({ holdId, cost: 120n });
    expect(s).toMatchObject({ status: 'settled', charged: 120n, released: 380n, overage: 0n, replayed: false });
    const s2 = await ledger.settle({ holdId, cost: 999n });
    expect(s2).toMatchObject({ status: 'settled', charged: 120n, released: 380n, replayed: true });
    expect(await ledger.balance(u)).toEqual({ available: 880n, held: 0n });
    expect((await ledger.systemBalances()).fees - feesBefore).toBe(120n);
  });

  it('books overage as a platform loss and never charges beyond the hold', async () => {
    const u = await newUser(h.db);
    await ledger.deposit({ accountId: u, amount: 1_000n, idemKey: rid() });
    const { holdId } = await ledger.hold({ accountId: u, amount: 100n, idemKey: rid() });
    const before = await ledger.systemBalances();
    const s = await ledger.settle({ holdId, cost: 130n });
    const after = await ledger.systemBalances();
    expect(s).toMatchObject({ charged: 100n, released: 0n, overage: 30n });
    expect(after.provider_cost - before.provider_cost).toBe(30n);
    expect(after.treasury - before.treasury).toBe(-30n);
    expect(await ledger.balance(u)).toEqual({ available: 900n, held: 0n });
    expect(overages).toContain(30n);
  });

  it('release returns the full hold; later settle is a no-op replay', async () => {
    const u = await newUser(h.db);
    await ledger.deposit({ accountId: u, amount: 50n, idemKey: rid() });
    const { holdId } = await ledger.hold({ accountId: u, amount: 50n, idemKey: rid() });
    expect(await ledger.release({ holdId })).toMatchObject({ status: 'released', charged: 0n, released: 50n });
    expect(await ledger.settle({ holdId, cost: 10n })).toMatchObject({ status: 'released', replayed: true });
    expect(await ledger.balance(u)).toEqual({ available: 50n, held: 0n });
  });

  it('releases expired holds', async () => {
    const u = await newUser(h.db);
    await ledger.deposit({ accountId: u, amount: 10n, idemKey: rid() });
    await ledger.hold({ accountId: u, amount: 10n, idemKey: rid(), ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    expect(await ledger.releaseExpired()).toBeGreaterThanOrEqual(1);
    expect(await ledger.balance(u)).toEqual({ available: 10n, held: 0n });
  });
});

describe('database-level guarantees', () => {
  it('library rejects unbalanced postings', async () => {
    const sys = await ledger.ensureSystemAccounts();
    await expect(
      ledger.post({ type: 'adjustment', idemKey: rid(), lines: [{ ledgerAccountId: sys.treasury, amount: 5n }] }),
    ).rejects.toBeInstanceOf(UnbalancedPostingError);
  });

  it('deferred trigger rejects unbalanced raw inserts at commit', async () => {
    const sys = await ledger.ensureSystemAccounts();
    await expect(
      h.db.transaction(async (tx) => {
        const [t] = await tx.insert(journalTx).values({ type: 'adjustment', idemKey: rid() }).returning({ id: journalTx.id });
        await tx.insert(journalEntries).values({ txId: t!.id, ledgerAccountId: sys.treasury, amountSigned: 5n });
      }),
    ).rejects.toThrow();
  });

  it('journal and audit tables are append-only', async () => {
    await expect(h.db.update(journalEntries).set({ amountSigned: 1n })).rejects.toThrow();
    await expect(h.db.delete(journalTx)).rejects.toThrow();
    await expect(h.db.execute(sql`truncate journal_entries`)).rejects.toThrow();
  });

  it('CHECK constraint blocks negative cached balances even if code is bypassed', async () => {
    const u = await newUser(h.db);
    const { available } = await ledger.ensureUserAccounts(u);
    await expect(
      h.db.update(balancesCache).set({ amount: -1n }).where(eq(balancesCache.ledgerAccountId, available)),
    ).rejects.toThrow();
  });

  it('closed holds cannot be reopened', async () => {
    const u = await newUser(h.db);
    await ledger.deposit({ accountId: u, amount: 5n, idemKey: rid() });
    const { holdId } = await ledger.hold({ accountId: u, amount: 5n, idemKey: rid() });
    await ledger.release({ holdId });
    await expect(h.db.update(holds).set({ status: 'open' }).where(eq(holds.id, holdId))).rejects.toThrow();
  });
});

describe('invariants', () => {
  it('pass on a healthy ledger and detect cache drift', async () => {
    const ok = await checkInvariants(h.db);
    expect(ok.ok).toBe(true);
    expect(ok.globalSum).toBe(0n);

    // Simulate a bug that mutates the cache outside the ledger (positive drift passes the CHECK).
    const u = await newUser(h.db);
    const { available } = await ledger.ensureUserAccounts(u);
    await h.db.update(balancesCache).set({ amount: 42n }).where(eq(balancesCache.ledgerAccountId, available));
    const bad = await checkInvariants(h.db);
    expect(bad.ok).toBe(false);
    expect(bad.drift).toEqual([{ ledgerAccountId: available, cached: 42n, computed: 0n }]);
    // repair for subsequent tests
    await h.db.update(balancesCache).set({ amount: 0n }).where(eq(balancesCache.ledgerAccountId, available));
  });
});
