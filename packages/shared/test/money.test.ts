import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { micro, microToUsd, MoneyError, rawToMicro, usdToMicro } from '../src/money.ts';
import { loadEnv, commonEnv, EnvError, secretsEnv } from '../src/env.ts';

describe('money', () => {
  it('parses USD strings exactly', () => {
    expect(usdToMicro('1')).toBe(1_000_000n);
    expect(usdToMicro('0.000001')).toBe(1n);
    expect(usdToMicro('-12.5')).toBe(-12_500_000n);
    expect(() => usdToMicro('0.0000001')).toThrow(MoneyError);
    expect(() => usdToMicro('1e3')).toThrow(MoneyError);
  });

  it('round-trips micro <-> usd string', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }), (v) => {
        expect(usdToMicro(microToUsd(v))).toBe(v);
      }),
    );
  });

  it('rejects unsafe numbers and fractional values', () => {
    expect(() => micro(0.1)).toThrow(MoneyError);
    expect(() => micro(2 ** 60)).toThrow(MoneyError);
    expect(() => micro('1.5')).toThrow(MoneyError);
    expect(() => micro(10n ** 38n)).toThrow(MoneyError);
  });

  it('converts raw token amounts rounding down', () => {
    // 1.5 USDC (6 dp) at $1.00 -> 1_500_000 micro
    expect(rawToMicro(1_500_000n, 6, 1_000_000n)).toBe(1_500_000n);
    // 1 wei of an 18dp token at $3000 -> 0 micro (rounded down)
    expect(rawToMicro(1n, 18, 3_000_000_000n)).toBe(0n);
  });
});

describe('env', () => {
  it('fails fast listing keys but not values', () => {
    const secret = 'c2hvcnQ='; // "short"
    try {
      loadEnv(commonEnv.extend(secretsEnv.shape), { KMS_LOCAL_MASTER_KEY: secret });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      const msg = (e as Error).message;
      expect(msg).toContain('KMS_LOCAL_MASTER_KEY');
      expect(msg).toContain('HMAC_PEPPER');
      expect(msg).not.toContain(secret);
    }
  });
});
