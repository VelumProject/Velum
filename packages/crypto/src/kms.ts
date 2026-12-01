import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Key Management interface. Production implementations wrap a cloud KMS / HSM;
 * the local implementation wraps data keys with a master key from env (DEV ONLY).
 *
 * The signing side (sweeper signer) lives behind a separate `Signer` interface added in Phase 6,
 * so that services that only need encryption never get a handle that can sign transactions.
 */
export interface DataKey {
  keyId: string;
  plaintext: Buffer; // 32 bytes, zeroize after use
  wrapped: Buffer;
}

export interface Kms {
  readonly keyId: string;
  generateDataKey(): Promise<DataKey>;
  unwrapDataKey(keyId: string, wrapped: Buffer): Promise<Buffer>;
}

const WRAP_AAD = Buffer.from('gw:kms:wrap:v1');

export class LocalKms implements Kms {
  readonly keyId: string;
  readonly #master: Buffer;

  constructor(masterKeyB64: string, keyId = 'local-1') {
    const k = Buffer.from(masterKeyB64, 'base64');
    if (k.length < 32) throw new Error('LocalKms master key must be >= 32 bytes');
    this.#master = k.subarray(0, 32);
    this.keyId = keyId;
  }

  async generateDataKey(): Promise<DataKey> {
    const plaintext = randomBytes(32);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.#master, iv);
    c.setAAD(WRAP_AAD);
    const ct = Buffer.concat([c.update(plaintext), c.final()]);
    return { keyId: this.keyId, plaintext, wrapped: Buffer.concat([iv, c.getAuthTag(), ct]) };
  }

  async unwrapDataKey(keyId: string, wrapped: Buffer): Promise<Buffer> {
    if (keyId !== this.keyId) throw new Error('unknown KMS key id');
    const iv = wrapped.subarray(0, 12);
    const tag = wrapped.subarray(12, 28);
    const ct = wrapped.subarray(28);
    const d = createDecipheriv('aes-256-gcm', this.#master, iv);
    d.setAAD(WRAP_AAD);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
  }
}
