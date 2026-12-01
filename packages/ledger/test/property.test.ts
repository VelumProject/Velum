import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { checkInvariants, InsufficientFundsError, Ledger } from '../src/index.ts';
import { newUser, rid } from './helpers.ts';

/**
 * Property-based tests. On PGlite transactions serialize (interleavings at tx granularity);
 * with TEST_DATABASE_URL they run on real Postgres with a 32-connection pool and true parallelism.
 */
let h: TestDb;
let ledger: Ledger;

beforeAll(async () => {
  h = await createTestDb();
  ledger = new Ledger(h.db);
  await ledger.ensureSystemAccounts();
});
afterAll(async () => {
  await h?.close();
});

const amount = fc.bigInt({ min: 1n, max: 5_000_000n });
type Op =
  | { k: 'deposit'; amt: bigint }
  | { k: 'replayDeposit'; idx: number }
  | { k: 'hold'; amt: bigint }
  | { k: 'replayHold'; idx: number }
  | { k: 'settle'; idx: number; cost: bigint }
  | { k: 'release'; idx: number };

const op: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.record({ k: fc.constant('deposit' as const), amt: amount }), weight: 3 },
  { arbitrary: fc.record({ k: fc.constant('replayDeposit' as const), idx: fc.nat() }), weight: 1 },
  { arbitrary: fc.record({ k: fc.constant('hold' as const), amt: amount }), weight: 4 },
  { arbitrary: fc.record({ k: fc.constant('replayHold' as const), idx: fc.nat() }), weight: 1 },
  { arbitrary: fc.record({ k: fc.constant('settle' as const), idx: fc.nat(), cost: fc.bigInt({ min: 0n, max: 6_000_000n }) }), weight: 3 },
  { arbitrary: fc.record({ k: fc.constant('release' as const), idx: fc.nat() }), weight: 1 },
);

describe('model-based: sequential random operations match a reference model', () => {
  it('balances equal the model, never negative, journals balanced, cache == recomputed', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 25 }), async (ops) => {
        const u = await newUser(h.db);
        const run = rid();
        const model = { avail: 0n, held: 0n };
        const deposits: { key: string }[] = [];
        const hs: { key: string; amt: bigint; id: string; open: boolean }[] = [];

        for (const [i, o] of ops.entries()) {
          switch (o.k) {
            case 'deposit': {
              const key = `${run}:d${i}`;
              await ledger.deposit({ accountId: u, amount: o.amt, idemKey: key });
              deposits.push({ key });
              model.avail += o.amt;
              break;
            }
            case 'replayDeposit': {
              if (!deposits.length) break;
              const r = await ledger.deposit({ accountId: u, amount: 1n, idemKey: deposits[o.idx % deposits.length]!.key });
              expect(r.replayed).toBe(true);
              break;
            }
            case 'hold': {
              const key = `${run}:h${i}`;
              if (o.amt > model.avail) {
                await expect(ledger.hold({ accountId: u, amount: o.amt, idemKey: key })).rejects.toBeInstanceOf(InsufficientFundsError);
              } else {
                const r = await ledger.hold({ accountId: u, amount: o.amt, idemKey: key });
                hs.push({ key, amt: o.amt, id: r.holdId, open: true });
                model.avail -= o.amt;
                model.held += o.amt;
              }
              break;
            }
            case 'replayHold': {
              if (!hs.length) break;
              const x = hs[o.idx % hs.length]!;
              const r = await ledger.hold({ accountId: u, amount: x.amt, idemKey: x.key });
              expect(r).toMatchObject({ holdId: x.id, replayed: true });
              break;
            }
            case 'settle':
            case 'release': {
              if (!hs.length) break;
              const x = hs[o.idx % hs.length]!;
              const cost = o.k === 'settle' ? o.cost : 0n;
              const r = o.k === 'settle' ? await ledger.settle({ holdId: x.id, cost }) : await ledger.release({ holdId: x.id });
              if (x.open) {
                const charged = cost < x.amt ? cost : x.amt;
                expect(r.replayed).toBe(false);
                expect(r.charged).toBe(charged);
                expect(r.overage).toBe(cost - charged);
                model.held -= x.amt;
                model.avail += x.amt - charged;
                x.open = false;
              } else {
                expect(r.replayed).toBe(true);
              }
              break;
            }
          }
          expect(model.avail >= 0n && model.held >= 0n).toBe(true);
        }
        expect(await ledger.balance(u)).toEqual({ available: model.avail, held: model.held });
        const inv = await checkInvariants(h.db);
        expect(inv).toMatchObject({ ok: true, globalSum: 0n });
      }),
      { numRuns: 40 },
    );
  });
});

describe('concurrency', () => {
  it('parallel holds never exceed the balance (no overdraft under races)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.array(fc.bigInt({ min: 1n, max: 300_000n }), { minLength: 2, maxLength: 30 }),
        async (deposit, asks) => {
          const u = await newUser(h.db);
          await ledger.deposit({ accountId: u, amount: deposit, idemKey: rid() });
          const results = await Promise.allSettled(asks.map((a) => ledger.hold({ accountId: u, amount: a, idemKey: rid() })));
          for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(InsufficientFundsError);
          const granted = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value.amount] : [])).reduce((s, x) => s + x, 0n);
          expect(granted <= deposit).toBe(true);
          expect(await ledger.balance(u)).toEqual({ available: deposit - granted, held: granted });
        },
      ),
      { numRuns: 15 },
    );
    expect((await checkInvariants(h.db)).ok).toBe(true);
  });

  it('racing duplicate settles/releases of the same holds apply exactly once', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ amt: fc.bigInt({ min: 1n, max: 1000n }), cost: fc.bigInt({ min: 0n, max: 1500n }) }), { minLength: 1, maxLength: 10 }),
        async (items) => {
          const u = await newUser(h.db);
          const total = items.reduce((s, x) => s + x.amt, 0n);
          await ledger.deposit({ accountId: u, amount: total, idemKey: rid() });
          const hs = await Promise.all(items.map((x) => ledger.hold({ accountId: u, amount: x.amt, idemKey: rid() })));
          // every hold gets 3 concurrent settles + 1 concurrent release; exactly one wins
          const closes = hs.flatMap((hh, i) => [
            ledger.settle({ holdId: hh.holdId, cost: items[i]!.cost }),
            ledger.settle({ holdId: hh.holdId, cost: items[i]!.cost }),
            ledger.release({ holdId: hh.holdId }),
            ledger.settle({ holdId: hh.holdId, cost: items[i]!.cost }),
          ]);
          const out = await Promise.all(closes);
          const winners = out.filter((r) => !r.replayed);
          expect(winners).toHaveLength(hs.length);
          const charged = winners.reduce((s, r) => s + r.charged, 0n);
          expect(await ledger.balance(u)).toEqual({ available: total - charged, held: 0n });
        },
      ),
      { numRuns: 15 },
    );
    const inv = await checkInvariants(h.db);
    expect(inv.ok).toBe(true);
    expect(inv.globalSum).toBe(0n);
  });

  it('interleaved deposits, holds and settles across many users keep global invariants', async () => {
    const users = await Promise.all(Array.from({ length: 8 }, () => newUser(h.db)));
    await Promise.all(users.map((u) => ledger.deposit({ accountId: u, amount: 10_000n, idemKey: rid() })));
    const work = users.flatMap((u) =>
      Array.from({ length: 10 }, async (_, i) => {
        try {
          const hh = await ledger.hold({ accountId: u, amount: BigInt(500 + i * 137), idemKey: rid() });
          if (i % 3 === 0) await ledger.release({ holdId: hh.holdId });
          else await ledger.settle({ holdId: hh.holdId, cost: BigInt(i * 211) });
        } catch (e) {
          if (!(e instanceof InsufficientFundsError)) throw e;
        }
      }),
    );
    await Promise.all(work);
    for (const u of users) {
      const b = await ledger.balance(u);
      expect(b.held).toBe(0n);
      expect(b.available >= 0n).toBe(true);
    }
    expect((await checkInvariants(h.db)).ok).toBe(true);
  });
});
