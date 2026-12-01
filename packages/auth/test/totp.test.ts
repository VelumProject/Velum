import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { base32Decode, base32Encode, generateTotpSecret, hotp, otpauthUri, totpAt, totpStep, verifyTotp } from '../src/totp.ts';

describe('TOTP (RFC 6238)', () => {
  // RFC 6238 Appendix B, SHA-1, secret "12345678901234567890", 8 digits.
  const secret = Buffer.from('12345678901234567890');
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
  ])('matches the RFC vector at T=%i', (t, code) => {
    expect(hotp(secret, BigInt(Math.floor(t / 30)), 8)).toBe(code);
  });

  it('base32 round-trips', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (b) => {
        expect(base32Decode(base32Encode(Buffer.from(b))).equals(Buffer.from(b))).toBe(true);
      }),
    );
  });

  it('accepts ±1 step, rejects replays and out-of-window codes', () => {
    const s = generateTotpSecret();
    const now = new Date('2026-11-27T12:00:15Z');
    const step = totpStep(now);
    expect(verifyTotp(s, totpAt(s, now), now, null)).toBe(step);
    expect(verifyTotp(s, totpAt(s, new Date(now.getTime() - 30_000)), now, null)).toBe(step - 1n);
    expect(verifyTotp(s, totpAt(s, new Date(now.getTime() - 90_000)), now, null)).toBeNull();
    // replay: same step already used
    expect(verifyTotp(s, totpAt(s, now), now, step)).toBeNull();
    expect(verifyTotp(s, '12345', now, null)).toBeNull();
    expect(verifyTotp(s, 'abcdef', now, null)).toBeNull();
  });

  it('builds a standard otpauth URI', () => {
    expect(otpauthUri({ issuer: 'Gateway Admin', label: 'admin-1', secret: 'ABC' })).toBe(
      'otpauth://totp/Gateway%20Admin:admin-1?secret=ABC&issuer=Gateway%20Admin&algorithm=SHA1&digits=6&period=30',
    );
  });
});
