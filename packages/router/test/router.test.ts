import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { modelCatalog, providerBalances, providerRoutes, providers } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { MemoryHealthStore, MemoryRateLimiter, Router } from '../src/index.ts';

describe('sliding window rate limiter', () => {
  it('is all-or-nothing across limits', async () => {
    const l = new MemoryRateLimiter();
    const t = 1_000_000;
    const checks = (cost: number) => [
      { key: 'a', limit: 10, windowMs: 60_000, cost: 1 },
      { key: 'b', limit: 100, windowMs: 60_000, cost },
    ];
    expect((await l.consume(checks(60), t)).ok).toBe(true);
    const r = await l.consume(checks(50), t);
    expect(r).toMatchObject({ ok: false, failed: 1 });
    // the failing call consumed nothing from "a"
    expect((await l.consume([{ key: 'a', limit: 10, windowMs: 60_000, cost: 9 }], t)).ok).toBe(true);
  });

  it('property: within one window, never admits more than the limit', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 50 }), fc.array(fc.integer({ min: 1, max: 10 }), { maxLength: 60 }), async (limit, costs) => {
        const l = new MemoryRateLimiter();
        const t = 120_000; // start of a window, previous window empty
        let admitted = 0;
        for (const c of costs) if ((await l.consume([{ key: 'k', limit, windowMs: 60_000, cost: c }], t)).ok) admitted += c;
        expect(admitted).toBeLessThanOrEqual(limit);
      }),
    );
  });

  it('previous window decays linearly', async () => {
    const l = new MemoryRateLimiter();
    const c = (cost: number) => [{ key: 'k', limit: 10, windowMs: 60_000, cost }];
    expect((await l.consume(c(10), 0)).ok).toBe(true);
    expect((await l.consume(c(1), 60_000)).ok).toBe(false); // prev fully weighted at window start
    expect((await l.consume(c(5), 90_000)).ok).toBe(true); // half decayed
  });
});

describe('health + circuit breaker', () => {
  it('opens after enough failures, half-opens after cooldown, closes on a good probe', async () => {
    const h = new MemoryHealthStore({ minRequests: 4, errorRate: 0.5, openMs: 1_000 });
    for (let i = 0; i < 3; i++) await h.record('r', false, 10, 0);
    expect((await h.get('r', 0)).state).toBe('closed');
    await h.record('r', false, 10, 0);
    expect((await h.get('r', 500)).state).toBe('open');
    expect((await h.get('r', 1_500)).state).toBe('half_open');
    expect(await h.acquireProbe('r', 1_500)).toBe(true);
    expect(await h.acquireProbe('r', 1_500)).toBe(false); // one probe at a time
    await h.record('r', false, 10, 1_600); // failed probe -> open again
    expect((await h.get('r', 1_700)).state).toBe('open');
    await h.record('r', true, 10, 2_700); // good probe
    expect((await h.get('r', 2_800)).state).toBe('closed');
  });
});

describe('router planning', () => {
  let h: TestDb;
  beforeAll(async () => {
    h = await createTestDb();
    await h.db.insert(providers).values([
      { id: 'p1', kind: 'mock', baseUrl: 'http://p1' },
      { id: 'p2', kind: 'mock', baseUrl: 'http://p2' },
      { id: 'p3', kind: 'mock', baseUrl: 'http://p3' },
      { id: 'off', kind: 'mock', baseUrl: 'http://off', enabled: false },
    ]);
    await h.db.insert(modelCatalog).values({ id: 'm', name: 'm', maker: 'x', kind: 'chat', context: 1000 });
    await h.db.insert(providerRoutes).values([
      { modelId: 'm', providerId: 'p1', upstreamModel: 'u1', priority: 0, weight: 1, costInPer1m: 1_000_000n, costOutPer1m: 1_000_000n },
      { modelId: 'm', providerId: 'p2', upstreamModel: 'u2', priority: 0, weight: 3 },
      { modelId: 'm', providerId: 'p3', upstreamModel: 'u3', priority: 1, weight: 1 },
      { modelId: 'm', providerId: 'off', upstreamModel: 'u4', priority: 0, weight: 100 },
    ]);
    await h.db.insert(providerBalances).values({ providerId: 'p1', credits: 1_000n });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('orders by priority tier, skips disabled providers, applies the credit guard', async () => {
    const r = new Router(h.db, new MemoryHealthStore(), { random: () => 0 });
    const small = await r.plan('m', { inputTokens: 100, outputTokens: 100 });
    expect(small.map((c) => c.providerId).sort()).toEqual(['p1', 'p2', 'p3']);
    expect(small.at(-1)!.providerId).toBe('p3'); // lower priority last
    // p1 needs 2000 micro for 1000+1000 tokens but has 1000 credit -> excluded
    const big = await r.plan('m', { inputTokens: 1000, outputTokens: 1000 });
    expect(big.map((c) => c.providerId)).not.toContain('p1');
  });

  it('prefers heavier/healthier routes and skips open circuits', async () => {
    const health = new MemoryHealthStore({ minRequests: 2 });
    const r = new Router(h.db, health);
    const firsts: Record<string, number> = {};
    for (let i = 0; i < 400; i++) {
      const p = (await r.plan('m', { inputTokens: 1, outputTokens: 1 }))[0]!.providerId;
      firsts[p] = (firsts[p] ?? 0) + 1;
    }
    expect(firsts.p2!).toBeGreaterThan(firsts.p1!); // weight 3 vs 1
    for (let i = 0; i < 3; i++) await health.record('m|p2', false, 10);
    const after = await r.plan('m', { inputTokens: 1, outputTokens: 1 });
    expect(after.map((c) => c.providerId)).not.toContain('p2');
  });

  it('503s with a clear code when nothing can serve', async () => {
    const r = new Router(h.db, new MemoryHealthStore());
    await expect(r.plan('nope', { inputTokens: 1, outputTokens: 1 })).rejects.toMatchObject({ status: 503, code: 'no_route' });
  });
});
