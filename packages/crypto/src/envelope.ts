import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Kms } from './kms.ts';

/**
 * Envelope encryption: fresh AES-256-GCM data key per value, wrapped by KMS.
 * Format: "v1.<keyId>.<wrappedDK b64url>.<iv b64url>.<ciphertext+tag b64url>"
 * `aad` binds the ciphertext to its context (e.g. "accounts.addr_enc") so values cannot be swapped between columns.
 */
const b64u = (b: Buffer) => b.toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url');

export async function seal(kms: Kms, plaintext: string | Buffer, aad: string): Promise<string> {
  const dk = await kms.generateDataKey();
  try {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', dk.plaintext, iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
    if (dk.keyId.includes('.')) throw new Error('keyId must not contain "."');
    return ['v1', dk.keyId, b64u(dk.wrapped), b64u(iv), b64u(ct)].join('.');
  } finally {
    dk.plaintext.fill(0);
  }
}

export async function open(kms: Kms, sealed: string, aad: string): Promise<Buffer> {
  const parts = sealed.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') throw new Error('invalid sealed value');
  const [, keyId, wrapped, iv, ctTag] = parts as [string, string, string, string, string];
  const dk = await kms.unwrapDataKey(keyId, unb64u(wrapped));
  try {
    const buf = unb64u(ctTag);
    const d = createDecipheriv('aes-256-gcm', dk, unb64u(iv));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]);
  } finally {
    dk.fill(0);
  }
}

/**
 * Binary variant for large blobs (media results): returns the wrapped data key separately so the blob can
 * live in object storage and the key in Postgres. Neither alone reveals the content.
 * blob = iv(12) | tag(16) | ciphertext
 */
export async function sealBytes(kms: Kms, data: Buffer, aad: string): Promise<{ key: string; blob: Buffer }> {
  const dk = await kms.generateDataKey();
  try {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', dk.plaintext, iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(data), c.final()]);
    return { key: `${dk.keyId}.${b64u(dk.wrapped)}`, blob: Buffer.concat([iv, c.getAuthTag(), ct]) };
  } finally {
    dk.plaintext.fill(0);
  }
}

export async function openBytes(kms: Kms, key: string, blob: Buffer, aad: string): Promise<Buffer> {
  const dot = key.indexOf('.');
  if (dot < 0 || blob.length < 28) throw new Error('invalid sealed blob');
  const dk = await kms.unwrapDataKey(key.slice(0, dot), unb64u(key.slice(dot + 1)));
  try {
    const d = createDecipheriv('aes-256-gcm', dk, blob.subarray(0, 12));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
  } finally {
    dk.fill(0);
  }
}

export async function openString(kms: Kms, sealed: string, aad: string): Promise<string> {
  return (await open(kms, sealed, aad)).toString('utf8');
}
