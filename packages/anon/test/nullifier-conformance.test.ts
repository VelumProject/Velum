import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { MemoryNullifierCache, RedisNullifierCache, type NullifierCache } from '../src/index.ts';

const url = process.env.TEST_REDIS_URL;
const redis = url ? new Redis(url, { maxRetriesPerRequest: 2 }) : undefined;
afterAll(async () => {
  await redis?.quit();
});
const caches: Array<[string, () => NullifierCache]> = [['memory', () => new MemoryNullifierCache()]];
if (redis) caches.push(['redis', () => new RedisNullifierCache(redis, 60_000)]);
const n = () => randomBytes(16).toString('hex');

describe.each(caches)('NullifierCache contract (%s)', (_name, make) => {
  it('reserve is all-or-nothing and exclusive; release frees', async () => {
    const c = make();
    const [a, b, x] = [n(), n(), n()];
    expect(await c.reserve([a, b])).toBe(true);
    expect(await c.reserve([x, b])).toBe(false); // b taken -> x must NOT be reserved either
    expect(await c.reserve([x])).toBe(true);
    await c.release([a]);
    expect(await c.reserve([a])).toBe(true);
    const y = n();
    const wins = await Promise.all(Array.from({ length: 8 }, () => c.reserve([y])));
    expect(wins.filter(Boolean)).toHaveLength(1);
  });
});
