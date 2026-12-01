import type { Redis } from 'ioredis';

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface RouteHealth {
  requests: number;
  errors: number;
  avgLatencyMs: number;
  state: CircuitState;
}

export interface BreakerConfig {
  /** Stats window. */
  windowMs: number;
  bucketMs: number;
  /** Trip when at least `minRequests` in the window and error rate >= `errorRate`. */
  minRequests: number;
  errorRate: number;
  openMs: number;
}

export const DEFAULT_BREAKER: BreakerConfig = { windowMs: 60_000, bucketMs: 10_000, minRequests: 5, errorRate: 0.5, openMs: 30_000 };

/** Shared provider health (latency / error rate per route) + circuit breaker state. */
export interface HealthStore {
  record(route: string, ok: boolean, latencyMs: number, now?: number): Promise<void>;
  get(route: string, now?: number): Promise<RouteHealth>;
  /** In half-open state, only one caller at a time gets to send a probe request. */
  acquireProbe(route: string, now?: number): Promise<boolean>;
}

interface Bucket {
  req: number;
  err: number;
  lat: number;
}

export class MemoryHealthStore implements HealthStore {
  readonly #cfg: BreakerConfig;
  readonly #buckets = new Map<string, Map<number, Bucket>>();
  readonly #openUntil = new Map<string, number>();
  readonly #tripped = new Set<string>();
  readonly #probeUntil = new Map<string, number>();

  constructor(cfg: Partial<BreakerConfig> = {}) {
    this.#cfg = { ...DEFAULT_BREAKER, ...cfg };
  }

  #window(route: string, now: number): Bucket {
    const b = this.#buckets.get(route);
    const out: Bucket = { req: 0, err: 0, lat: 0 };
    if (!b) return out;
    const min = Math.floor((now - this.#cfg.windowMs) / this.#cfg.bucketMs);
    for (const [k, v] of b) {
      if (k <= min) b.delete(k);
      else {
        out.req += v.req;
        out.err += v.err;
        out.lat += v.lat;
      }
    }
    return out;
  }

  async record(route: string, ok: boolean, latencyMs: number, now = Date.now()): Promise<void> {
    const k = Math.floor(now / this.#cfg.bucketMs);
    let b = this.#buckets.get(route);
    if (!b) this.#buckets.set(route, (b = new Map()));
    const cur = b.get(k) ?? { req: 0, err: 0, lat: 0 };
    cur.req++;
    cur.lat += latencyMs;
    if (!ok) cur.err++;
    b.set(k, cur);
    this.#probeUntil.delete(route);

    if (this.#tripped.has(route) && (this.#openUntil.get(route) ?? 0) <= now) {
      // half-open probe result
      if (ok) {
        this.#tripped.delete(route);
        this.#openUntil.delete(route);
        this.#buckets.delete(route);
      } else this.#openUntil.set(route, now + this.#cfg.openMs);
      return;
    }
    if (!ok) {
      const w = this.#window(route, now);
      if (w.req >= this.#cfg.minRequests && w.err / w.req >= this.#cfg.errorRate) {
        this.#tripped.add(route);
        this.#openUntil.set(route, now + this.#cfg.openMs);
      }
    }
  }

  async get(route: string, now = Date.now()): Promise<RouteHealth> {
    const w = this.#window(route, now);
    const open = (this.#openUntil.get(route) ?? 0) > now;
    const state: CircuitState = open ? 'open' : this.#tripped.has(route) ? 'half_open' : 'closed';
    return { requests: w.req, errors: w.err, avgLatencyMs: w.req ? w.lat / w.req : 0, state };
  }

  async acquireProbe(route: string, now = Date.now()): Promise<boolean> {
    if ((this.#probeUntil.get(route) ?? 0) > now) return false;
    this.#probeUntil.set(route, now + 10_000);
    return true;
  }
}

/** Redis-backed store so every gateway replica shares health and breaker state. */
export class RedisHealthStore implements HealthStore {
  readonly #r: Redis;
  readonly #cfg: BreakerConfig;
  constructor(redis: Redis, cfg: Partial<BreakerConfig> = {}) {
    this.#r = redis;
    this.#cfg = { ...DEFAULT_BREAKER, ...cfg };
  }
  #k(route: string, s: string) {
    return `health:{${route}}:${s}`;
  }

  async #window(route: string, now: number): Promise<Bucket> {
    const n = Math.ceil(this.#cfg.windowMs / this.#cfg.bucketMs);
    const cur = Math.floor(now / this.#cfg.bucketMs);
    const p = this.#r.pipeline();
    for (let i = 0; i < n; i++) p.hmget(this.#k(route, `b:${cur - i}`), 'req', 'err', 'lat');
    const rows = (await p.exec()) ?? [];
    const out: Bucket = { req: 0, err: 0, lat: 0 };
    for (const [, v] of rows) {
      const [req, err, lat] = (v as (string | null)[]) ?? [];
      out.req += Number(req ?? 0);
      out.err += Number(err ?? 0);
      out.lat += Number(lat ?? 0);
    }
    return out;
  }

  async record(route: string, ok: boolean, latencyMs: number, now = Date.now()): Promise<void> {
    const bk = this.#k(route, `b:${Math.floor(now / this.#cfg.bucketMs)}`);
    await this.#r
      .multi()
      .hincrby(bk, 'req', 1)
      .hincrby(bk, 'err', ok ? 0 : 1)
      .hincrby(bk, 'lat', Math.round(latencyMs))
      .pexpire(bk, this.#cfg.windowMs * 2)
      .del(this.#k(route, 'probe'))
      .exec();
    const [tripped, open] = await this.#r.mget(this.#k(route, 'tripped'), this.#k(route, 'open'));
    if (tripped && !open) {
      if (ok) await this.#r.del(this.#k(route, 'tripped'));
      else await this.#r.set(this.#k(route, 'open'), '1', 'PX', this.#cfg.openMs);
      return;
    }
    if (!ok) {
      const w = await this.#window(route, now);
      if (w.req >= this.#cfg.minRequests && w.err / w.req >= this.#cfg.errorRate) {
        await this.#r.multi().set(this.#k(route, 'tripped'), '1').set(this.#k(route, 'open'), '1', 'PX', this.#cfg.openMs).exec();
      }
    }
  }

  async get(route: string, now = Date.now()): Promise<RouteHealth> {
    const [w, [tripped, open]] = await Promise.all([this.#window(route, now), this.#r.mget(this.#k(route, 'tripped'), this.#k(route, 'open'))]);
    const state: CircuitState = open ? 'open' : tripped ? 'half_open' : 'closed';
    return { requests: w.req, errors: w.err, avgLatencyMs: w.req ? w.lat / w.req : 0, state };
  }

  async acquireProbe(route: string): Promise<boolean> {
    return (await this.#r.set(this.#k(route, 'probe'), '1', 'PX', 10_000, 'NX')) === 'OK';
  }
}
