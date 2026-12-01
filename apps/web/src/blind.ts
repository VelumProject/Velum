// RFC 9474 RSABSSA-SHA384-PSS-Randomized, CLIENT side, in the browser (WebCrypto + BigInt).
// The issuer only ever sees blinded values; the finalized token is checked with WebCrypto's own RSA-PSS verify.
const HLEN = 48;
const SLEN = 48;
const enc = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const b64u = enc;
export const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const os2ip = (b: Uint8Array) => (b.length ? BigInt(`0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`) : 0n);
function i2osp(x: bigint, len: number): Uint8Array {
  const hex = x.toString(16).padStart(len * 2, '0');
  return Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
}
function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b %= m;
  for (; e > 0n; e >>= 1n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
  }
  return r;
}
function egcd(a: bigint, b: bigint): [bigint, bigint] {
  let [r0, r1, s0, s1] = [a, b, 1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  return [r0, s0];
}
const modInv = (a: bigint, n: bigint) => {
  const [g, x] = egcd(((a % n) + n) % n, n);
  if (g !== 1n) throw new Error('not invertible');
  return ((x % n) + n) % n;
};
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const sha384 = async (...parts: Uint8Array[]) => {
  const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) all.set(p, (o += p.length) - p.length);
  return new Uint8Array(await crypto.subtle.digest('SHA-384', all));
};
async function mgf1(seed: Uint8Array, len: number) {
  const out = new Uint8Array(Math.ceil(len / HLEN) * HLEN);
  for (let c = 0; c * HLEN < len; c++) out.set(await sha384(seed, Uint8Array.of(c >>> 24, (c >>> 16) & 255, (c >>> 8) & 255, c & 255)), c * HLEN);
  return out.subarray(0, len);
}
async function pssEncode(msg: Uint8Array, emBits: number) {
  const emLen = Math.ceil(emBits / 8);
  const salt = rand(SLEN);
  const h = await sha384(new Uint8Array(8), await sha384(msg), salt);
  const db = new Uint8Array(emLen - HLEN - 1);
  db[emLen - SLEN - HLEN - 2] = 1;
  db.set(salt, emLen - SLEN - HLEN - 1);
  const mask = await mgf1(h, db.length);
  for (let i = 0; i < db.length; i++) db[i]! ^= mask[i]!;
  db[0]! &= 0xff >> (8 * emLen - emBits);
  const em = new Uint8Array(emLen);
  em.set(db);
  em.set(h, db.length);
  em[emLen - 1] = 0xbc;
  return em;
}

export interface IssuerKey {
  id: string;
  denominationUsd: string;
  n: bigint;
  e: bigint;
  modBits: number;
  modLen: number;
  key: CryptoKey;
}

export async function importIssuer(id: string, denominationUsd: string, spkiB64: string): Promise<IssuerKey> {
  const der = Uint8Array.from(atob(spkiB64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('spki', der, { name: 'RSA-PSS', hash: 'SHA-384' }, true, ['verify']);
  const jwk = (await crypto.subtle.exportKey('jwk', key)) as { n: string; e: string };
  const n = os2ip(unb64u(jwk.n));
  const modBits = n.toString(2).length;
  return { id, denominationUsd, n, e: os2ip(unb64u(jwk.e)), modBits, modLen: Math.ceil(modBits / 8), key };
}

export interface Pending {
  prepared: Uint8Array;
  inv: bigint;
  blinded: Uint8Array;
}

/** A fresh token message (32 random bytes), RFC 9474 "randomized" prepare, then blind. */
export async function blindNew(k: IssuerKey): Promise<Pending> {
  const prepared = new Uint8Array(64);
  prepared.set(rand(32));
  prepared.set(rand(32), 32);
  const m = os2ip(await pssEncode(prepared, k.modBits - 1));
  for (;;) {
    const r = os2ip(rand(k.modLen)) % k.n;
    if (r < 2n || egcd(r, k.n)[0] !== 1n) continue;
    return { prepared, inv: modInv(r, k.n), blinded: i2osp((m * modPow(r, k.e, k.n)) % k.n, k.modLen) };
  }
}

/** Unblind and verify with the browser's RSA-PSS implementation; returns the wire token. */
export async function finalize(k: IssuerKey, p: Pending, blindSig: Uint8Array): Promise<string> {
  const sig = i2osp((os2ip(blindSig) * p.inv) % k.n, k.modLen);
  const ok = await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: SLEN }, k.key, new Uint8Array(sig), new Uint8Array(p.prepared));
  if (!ok) throw new Error('issuer signature did not verify; token discarded');
  return `${k.id}.${enc(p.prepared)}.${enc(sig)}`;
}

// ---------------------------------------------------------------- local token wallet (this browser only)
export interface StoredToken {
  keyId: string;
  usd: string;
  token: string;
}
const KEY = 'anon.tokens.v1';
export const loadTokens = (): StoredToken[] => JSON.parse(localStorage.getItem(KEY) ?? '[]') as StoredToken[];
export const saveTokens = (t: StoredToken[]) => localStorage.setItem(KEY, JSON.stringify(t));
export const addTokens = (t: StoredToken[]) => saveTokens([...loadTokens(), ...t]);
export const removeTokens = (tokens: string[]) => saveTokens(loadTokens().filter((t) => !tokens.includes(t.token)));
