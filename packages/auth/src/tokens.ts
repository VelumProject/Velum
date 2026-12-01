import { randomBytes } from 'node:crypto';

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Fixed-width base62 of a byte string (32 bytes -> 43 chars). */
export function base62(bytes: Buffer, width = Math.ceil((bytes.length * 8) / Math.log2(62))): string {
  let n = BigInt(`0x${bytes.toString('hex') || '0'}`);
  let out = '';
  while (n > 0n) {
    out = B62[Number(n % 62n)]! + out;
    n /= 62n;
  }
  return out.padStart(width, '0');
}

/** Opaque bearer token for cookies (256 bits). */
export const randomToken = () => randomBytes(32).toString('base64url');

/** SIWE nonces must be alphanumeric, >= 8 chars. */
export const randomNonce = () => randomBytes(16).toString('hex');
