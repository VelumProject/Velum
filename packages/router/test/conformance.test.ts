import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { MemoryHealthStore, MemoryRateLimiter, RedisHealthStore, RedisRateLimiter, type HealthStore, type RateLimiter } from '../src/index.ts';

/**
 * Same behaviour contract for the in-memory and the Redis implementations. The Redis variants run when
 * TEST_REDIS_URL is set (`pnpm test:integration` starts Redis with Testcontainers; CI always does).
 */
const url = process.env.TEST_REDIS_URL;
const redis = url ? new Redis(url, { maxRetriesPerRequest: 2 }) : undefined;
afterAll(async () => {
  await redis?.quit();
});
const ns = () => randomBytes(6).toString('hex');

const limiters: Array<[string, () => RateLimiter]> = [['memory', () => new MemoryRateLimiter()]];
const healths: Array<[string, () => HealthStore]> = [['memory', () => new MemoryHealthStore({ openMs: 1_000 })]];
if (redis) {
  limiters.push(['redis', () => new RedisRateLimiter(redis, `rl:${ns()}:`)]);
  healths.push(['redis', () => new RedisHealthStore(redis, { openMs: 1_000 })]);
}

describe.each(limiters)('RateLimiter contract (%s)', (_name, make) => {
  it('sliding window: limit, retry-after, and all-or-nothing across checks', async () => {
    const l = make();
    const now = 1_000_000;
    const k = ns();
    for (let i = 0; i < 3; i++) expect((await l.consume([{ key: `a${k}`, limit: 3, windowMs: 60_000, cost: 1 }], now + i)).ok).toBe(true);
    const r = await l.consume([{ key: `a${k}`, limit: 3, windowMs: 60_000, cost: 1 }], now + 10);
    expect(r).toMatchObject({ ok: false, failed: 0 });
    expect(r.retryAfterMs).toBeGreaterThan(0);
    // a failing second check must not consume from the first
    const before = (await l.consume([{ key: `b${k}`, limit: 5, windowMs: 60_000, cost: 0 }], now)).remaining[0];
    expect((await l.consume([{ key: `b${k}`, limit: 5, windowMs: 60_000, cost: 1 }, { key: `a${k}`, limit: 3, windowMs: 60_000, cost: 1 }], now + 20)).ok).toBe(false);
    expect((await l.consume([{ key: `b${k}`, limit: 5, windowMs: 60_000, cost: 0 }], now + 30)).remaining[0]).toBe(before);
    // window slides
    expect((await l.consume([{ key: `a${k}`, limit: 3, windowMs: 60_000, cost: 1 }], now + 61_000)).ok).toBe(true);
  });

  it('is atomic under concurrency: exactly `limit` of N parallel requests pass', async () => {
    const l = make();
    const k = `c${ns()}`;
    const rs = await Promise.all(Array.from({ length: 40 }, () => l.consume([{ key: k, limit: 10, windowMs: 60_000, cost: 1 }], 5_000_000)));
    expect(rs.filter((r) => r.ok)).toHaveLength(10);
  });
});

describe.each(healths)('HealthStore contract (%s)', (_name, make) => {
  it('opens on errors, half-opens after openMs with a single probe, closes on success', async () => {
    const h = make();
    const route = `r${ns()}`;
    const t = 10_000_000;
    for (let i = 0; i < 6; i++) await h.record(route, false, 100, t + i);
    expect((await h.get(route, t + 10)).state).toBe('open');
    // the Redis store expires the open state with a real key TTL (PX openMs), not with the `now` argument,
    // so let openMs (1s) pass in wall-clock time too
    await new Promise((r) => setTimeout(r, 1_200));
    const later = t + 1_500;
    expect((await h.get(route, later)).state).toBe('half_open');
    const probes = await Promise.all([h.acquireProbe(route, later), h.acquireProbe(route, later), h.acquireProbe(route, later)]);
    expect(probes.filter(Boolean)).toHaveLength(1);
    await h.record(route, true, 50, later + 1);
    expect((await h.get(route, later + 2)).state).toBe('closed');
  });
});
