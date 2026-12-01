import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Keyed lookup hashes. Each purpose uses a domain-separated subkey derived from the pepper,
 * so an address HMAC can never be compared against an API-key HMAC or an IP HMAC.
 */
export type HmacPurpose = 'addr' | 'api_key' | 'session' | 'ip' | 'ua' | 'trial' | 'promo' | 'forwarder' | 'receipt';

export class Hmacer {
  readonly #pepper: Buffer;
  readonly #subkeys = new Map<string, Buffer>();

  constructor(pepperB64: string) {
    const p = Buffer.from(pepperB64, 'base64');
    if (p.length < 32) throw new Error('HMAC pepper must be >= 32 bytes');
    this.#pepper = p;
  }

  #key(purpose: HmacPurpose, rotation = ''): Buffer {
    const id = `${purpose}:${rotation}`;
    let k = this.#subkeys.get(id);
    if (!k) {
      k = createHmac('sha256', this.#pepper).update(`gw:hmac:${id}`).digest();
      this.#subkeys.set(id, k);
    }
    return k;
  }

  /** hex HMAC-SHA256. `rotation` lets callers use e.g. a daily-rotating salt for IPs. */
  hex(purpose: HmacPurpose, data: string | Buffer, rotation = ''): string {
    return createHmac('sha256', this.#key(purpose, rotation)).update(data).digest('hex');
  }

  /** Address lookup key: case-insensitive EVM address. */
  address(addr: string): string {
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new Error('invalid EVM address');
    return this.hex('addr', addr.toLowerCase());
  }

  verify(purpose: HmacPurpose, data: string | Buffer, expectedHex: string, rotation = ''): boolean {
    const a = Buffer.from(this.hex(purpose, data, rotation), 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
