import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hmacer, LocalKms, open, openString, seal } from '../src/index.ts';

const kms = new LocalKms(randomBytes(32).toString('base64'));
const addr = '0xAbCdEf0123456789aBcDeF0123456789ABCDEF01';

describe('envelope encryption', () => {
  it('round-trips and uses a fresh IV/data key each time', async () => {
    const a = await seal(kms, addr, 'accounts.addr_enc');
    const b = await seal(kms, addr, 'accounts.addr_enc');
    expect(a).not.toBe(b);
    expect(a).not.toContain(addr);
    expect(await openString(kms, a, 'accounts.addr_enc')).toBe(addr);
  });

  it('fails on wrong AAD (column swap) and on tampering', async () => {
    const s = await seal(kms, 'secret', 'ctx-a');
    await expect(open(kms, s, 'ctx-b')).rejects.toThrow();
    const parts = s.split('.');
    const ct = Buffer.from(parts[4]!, 'base64url');
    ct[0] = ct[0]! ^ 1;
    parts[4] = ct.toString('base64url');
    await expect(open(kms, parts.join('.'), 'ctx-a')).rejects.toThrow();
  });

  it('fails with a different master key', async () => {
    const s = await seal(kms, 'secret', 'ctx');
    const other = new LocalKms(randomBytes(32).toString('base64'));
    await expect(open(other, s, 'ctx')).rejects.toThrow();
  });
});

describe('hmac', () => {
  const h = new Hmacer(randomBytes(32).toString('base64'));
  it('is case-insensitive for addresses and domain-separated by purpose', () => {
    expect(h.address(addr)).toBe(h.address(addr.toLowerCase()));
    expect(h.hex('addr', addr.toLowerCase())).not.toBe(h.hex('api_key', addr.toLowerCase()));
    expect(h.hex('ip', '1.2.3.4', '2026-11-27')).not.toBe(h.hex('ip', '1.2.3.4', '2026-11-28'));
  });
  it('verifies in constant time', () => {
    const v = h.hex('api_key', 'k');
    expect(h.verify('api_key', 'k', v)).toBe(true);
    expect(h.verify('api_key', 'x', v)).toBe(false);
    expect(h.verify('api_key', 'k', 'abcd')).toBe(false);
  });
  it('rejects short peppers', () => {
    expect(() => new Hmacer(Buffer.alloc(8).toString('base64'))).toThrow();
  });
});
