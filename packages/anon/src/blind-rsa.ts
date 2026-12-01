import { constants, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, verify, type KeyObject } from 'node:crypto';

/**
 * RFC 9474 RSA Blind Signatures, suite RSABSSA-SHA384-PSS-Randomized:
 *   Prepare = 32 random bytes || msg, EMSA-PSS with SHA-384 / MGF1-SHA-384 / sLen = 48.
 * The final signature is a plain RSASSA-PSS signature over the prepared message, so `verifyToken` uses
 * Node's standard RSA-PSS verifier: that independently checks this bigint implementation is correct.
 */
const H = 'sha384';
const HLEN = 48;
const SLEN = 48;

const os2ip = (b: Uint8Array): bigint => (b.length ? BigInt(`0x${Buffer.from(b).toString('hex')}`) : 0n);
function i2osp(x: bigint, len: number): Buffer {
  const hex = x.toString(16).padStart(len * 2, '0');
  if (hex.length > len * 2) throw new Error('integer too large');
  return Buffer.from(hex, 'hex');
}
function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return r;
}
function egcd(a: bigint, b: bigint): [bigint, bigint, bigint] {
  let [oldR, r] = [a, b];
  let [oldS, s] = [1n, 0n];
  let [oldT, t] = [0n, 1n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
    [oldT, t] = [t, oldT - q * t];
  }
  return [oldR, oldS, oldT];
}
function modInv(a: bigint, n: bigint): bigint {
  const [g, x] = egcd(((a % n) + n) % n, n);
  if (g !== 1n) throw new Error('not invertible');
  return ((x % n) + n) % n;
}
const b64u = (s: string) => os2ip(Buffer.from(s, 'base64url'));

function mgf1(seed: Buffer, len: number): Buffer {
  const out: Buffer[] = [];
  for (let c = 0; out.length * HLEN < len; c++) {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(c);
    out.push(createHash(H).update(seed).update(ctr).digest());
  }
  return Buffer.concat(out).subarray(0, len);
}

/** EMSA-PSS-ENCODE (RFC 8017 §9.1.1). */
function emsaPssEncode(msg: Buffer, emBits: number): Buffer {
  const emLen = Math.ceil(emBits / 8);
  const mHash = createHash(H).update(msg).digest();
  if (emLen < HLEN + SLEN + 2) throw new Error('encoding error');
  const salt = randomBytes(SLEN);
  const h = createHash(H).update(Buffer.alloc(8)).update(mHash).update(salt).digest();
  const db = Buffer.concat([Buffer.alloc(emLen - SLEN - HLEN - 2), Buffer.from([1]), salt]);
  const masked = mgf1(h, emLen - HLEN - 1);
  for (let i = 0; i < db.length; i++) db[i]! ^= masked[i]!;
  db[0]! &= 0xff >> (8 * emLen - emBits);
  return Buffer.concat([db, h, Buffer.from([0xbc])]);
}

export interface PublicParams {
  n: bigint;
  e: bigint;
  modBits: number;
  modLen: number;
  key: KeyObject;
}

export function publicParams(spkiDerB64: string): PublicParams {
  const key = createPublicKey({ key: Buffer.from(spkiDerB64, 'base64'), format: 'der', type: 'spki' });
  const jwk = key.export({ format: 'jwk' }) as { n: string; e: string };
  const n = b64u(jwk.n);
  const modBits = n.toString(2).length;
  return { n, e: b64u(jwk.e), modBits, modLen: Math.ceil(modBits / 8), key };
}

// ---------------------------------------------------------------- client side

/** RSABSSA Prepare (randomized): 32 random bytes || msg. */
export function prepare(msg: Buffer): Buffer {
  return Buffer.concat([randomBytes(32), msg]);
}

/** Blind (RFC 9474 §4.2). Keep `inv` secret; send `blinded` to the issuer. */
export function blind(pk: PublicParams, prepared: Buffer): { blinded: Buffer; inv: bigint } {
  const m = os2ip(emsaPssEncode(prepared, pk.modBits - 1));
  if (egcd(m, pk.n)[0] !== 1n) throw new Error('invalid input');
  for (;;) {
    const r = os2ip(randomBytes(pk.modLen)) % pk.n;
    if (r < 2n || egcd(r, pk.n)[0] !== 1n) continue;
    const z = (m * modPow(r, pk.e, pk.n)) % pk.n;
    return { blinded: i2osp(z, pk.modLen), inv: modInv(r, pk.n) };
  }
}

/** Finalize (RFC 9474 §4.4): unblind and verify. Throws if the issuer's signature is not valid. */
export function finalize(pk: PublicParams, prepared: Buffer, blindSig: Buffer, inv: bigint): Buffer {
  if (blindSig.length !== pk.modLen) throw new Error('unexpected input size');
  const sig = i2osp((os2ip(blindSig) * inv) % pk.n, pk.modLen);
  if (!verifyToken(pk, prepared, sig)) throw new Error('invalid signature');
  return sig;
}

// ---------------------------------------------------------------- issuer side

export interface PrivateParams {
  n: bigint;
  e: bigint;
  d: bigint;
  p: bigint;
  q: bigint;
  dp: bigint;
  dq: bigint;
  qi: bigint;
  modLen: number;
}

export function privateParams(pkcs8DerB64: string): PrivateParams {
  const jwk = createPrivateKeyJwk(pkcs8DerB64);
  const n = b64u(jwk.n);
  return { n, e: b64u(jwk.e), d: b64u(jwk.d), p: b64u(jwk.p), q: b64u(jwk.q), dp: b64u(jwk.dp), dq: b64u(jwk.dq), qi: b64u(jwk.qi), modLen: Math.ceil(n.toString(2).length / 8) };
}
function createPrivateKeyJwk(pkcs8DerB64: string): Record<'n' | 'e' | 'd' | 'p' | 'q' | 'dp' | 'dq' | 'qi', string> {
  const k = createPrivateKey({ key: Buffer.from(pkcs8DerB64, 'base64'), format: 'der', type: 'pkcs8' });
  return k.export({ format: 'jwk' }) as Record<'n' | 'e' | 'd' | 'p' | 'q' | 'dp' | 'dq' | 'qi', string>;
}

/** BlindSign (RFC 9474 §4.3), CRT, with the mandatory s^e == m check against fault attacks. */
export function blindSign(sk: PrivateParams, blinded: Buffer): Buffer {
  if (blinded.length !== sk.modLen) throw new Error('unexpected input size');
  const m = os2ip(blinded);
  if (m >= sk.n) throw new Error('message representative out of range');
  const s1 = modPow(m % sk.p, sk.dp, sk.p);
  const s2 = modPow(m % sk.q, sk.dq, sk.q);
  const h = (sk.qi * (((s1 - s2) % sk.p) + sk.p)) % sk.p;
  const s = s2 + h * sk.q;
  if (modPow(s, sk.e, sk.n) !== m) throw new Error('signing failure');
  return i2osp(s, sk.modLen);
}

/** Standard RSASSA-PSS (SHA-384, sLen 48) verification of a finalized token. */
export function verifyToken(pk: PublicParams, prepared: Buffer, sig: Buffer): boolean {
  if (sig.length !== pk.modLen) return false;
  try {
    return verify(H, prepared, { key: pk.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: SLEN }, sig);
  } catch {
    return false;
  }
}

export function generateIssuerKey(modulusLength = 2048): { publicSpki: string; privatePkcs8: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength, publicExponent: 65537 });
  return {
    publicSpki: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    privatePkcs8: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  };
}
