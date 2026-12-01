import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryNonceStore, RedisNonceStore, type NonceStore } from '../src/index.ts';

const url = process.env.TEST_REDIS_URL;
const stores: Array<[string, () => NonceStore]> = [['memory', () => new MemoryNonceStore()]];
const opened: NonceStore[] = [];
if (url) {
  stores.push([
    'redis',
    () => {
      const s = new RedisNonceStore(url, `siwe:${randomBytes(4).toString('hex')}:`);
      opened.push(s);
      return s;
    },
  ]);
}
afterAll(async () => {
  for (const s of opened) await s.close?.();
});

describe.each(stores)('NonceStore contract (%s)', (_name, make) => {
  it('nonces are single use, even when consumed concurrently', async () => {
    const s = make();
    const n = await s.issue(600);
    expect(await s.exists(n)).toBe(true);
    const wins = await Promise.all(Array.from({ length: 10 }, () => s.consume(n)));
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await s.exists(n)).toBe(false);
    expect(await s.consume('never-issued')).toBe(false);
  });
});
