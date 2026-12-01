import { Redis } from 'ioredis';
import { randomNonce } from './tokens.ts';

/** Single-use, TTL-bound SIWE nonces. */
export interface NonceStore {
  issue(ttlSec: number): Promise<string>;
  exists(nonce: string): Promise<boolean>;
  /** Atomically delete; true only for the single caller that consumed it. */
  consume(nonce: string): Promise<boolean>;
  close?(): Promise<void>;
}

export class RedisNonceStore implements NonceStore {
  readonly #r: Redis;
  readonly #prefix: string;
  constructor(url: string, prefix = 'siwe:nonce:') {
    this.#r = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 2 });
    this.#prefix = prefix;
  }
  async issue(ttlSec: number): Promise<string> {
    const n = randomNonce();
    await this.#r.set(this.#prefix + n, '1', 'EX', ttlSec, 'NX');
    return n;
  }
  async exists(nonce: string): Promise<boolean> {
    return (await this.#r.exists(this.#prefix + nonce)) === 1;
  }
  async consume(nonce: string): Promise<boolean> {
    return (await this.#r.getdel(this.#prefix + nonce)) !== null;
  }
  async ping(): Promise<void> {
    await this.#r.ping();
  }
  async close(): Promise<void> {
    await this.#r.quit();
  }
}

/** Test / single-process implementation. */
export class MemoryNonceStore implements NonceStore {
  readonly #m = new Map<string, number>();
  readonly #now: () => number;
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }
  async issue(ttlSec: number): Promise<string> {
    const n = randomNonce();
    this.#m.set(n, this.#now() + ttlSec * 1000);
    return n;
  }
  async exists(nonce: string): Promise<boolean> {
    const exp = this.#m.get(nonce);
    return exp !== undefined && exp > this.#now();
  }
  /** Synchronous check-and-delete: no await between them, so it is atomic like Redis GETDEL. */
  async consume(nonce: string): Promise<boolean> {
    const exp = this.#m.get(nonce);
    this.#m.delete(nonce);
    return exp !== undefined && exp > this.#now();
  }
}
