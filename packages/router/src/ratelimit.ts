import type { Redis } from 'ioredis';

/**
 * Sliding-window-counter rate limiting (weighted previous + current fixed window).
 * A call passes only if EVERY check passes; then all counters are incremented together (no partial consumption).
 * `cost` lets the same limiter enforce requests/min (cost 1) and tokens/min (cost = tokens).
 */
export interface LimitCheck {
  /** Stable, non-identifying key, e.g. "key:<uuid>:rpm" or "ip:<hmac>:day". */
  key: string;
  limit: number;
  windowMs: number;
  cost: number;
}

export interface LimitResult {
  ok: boolean;
  /** Index of the first failing check. */
  failed?: number;
  retryAfterMs: number;
  /** Remaining capacity per check after this call (or now, if rejected). */
  remaining: number[];
  resetMs: number[];
}

export interface RateLimiter {
  consume(checks: LimitCheck[], nowMs?: number): Promise<LimitResult>;
}

function estimate(prev: number, cur: number, now: number, win: number): number {
  const elapsed = now % win;
  return prev * (1 - elapsed / win) + cur;
}

export class MemoryRateLimiter implements RateLimiter {
  readonly #m = new Map<string, number>();

  async consume(checks: LimitCheck[], nowMs = Date.now()): Promise<LimitResult> {
    const ests = checks.map((c) => {
      const w = Math.floor(nowMs / c.windowMs);
      return estimate(this.#m.get(`${c.key}:${w - 1}`) ?? 0, this.#m.get(`${c.key}:${w}`) ?? 0, nowMs, c.windowMs);
    });
    const resetMs = checks.map((c) => c.windowMs - (nowMs % c.windowMs));
    const failed = checks.findIndex((c, i) => ests[i]! + c.cost > c.limit);
    if (failed >= 0) {
      return { ok: false, failed, retryAfterMs: resetMs[failed]!, remaining: checks.map((c, i) => Math.max(0, Math.floor(c.limit - ests[i]!))), resetMs };
    }
    for (const c of checks) {
      const k = `${c.key}:${Math.floor(nowMs / c.windowMs)}`;
      this.#m.set(k, (this.#m.get(k) ?? 0) + c.cost);
    }
    if (this.#m.size > 100_000) this.#gc(nowMs, checks);
    return { ok: true, retryAfterMs: 0, remaining: checks.map((c, i) => Math.max(0, Math.floor(c.limit - ests[i]! - c.cost))), resetMs };
  }

  #gc(_now: number, _checks: LimitCheck[]) {
    // Test/single-process backend: crude bound on memory.
    this.#m.clear();
  }
}

/** All checks evaluated and applied in ONE Lua script -> atomic across concurrent gateway replicas. */
const LUA = `
local n = tonumber(ARGV[1])
local now = tonumber(ARGV[2])
local ests = {}
for i = 1, n do
  local base = 2 + (i - 1) * 3
  local limit = tonumber(ARGV[base + 1]); local win = tonumber(ARGV[base + 2]); local cost = tonumber(ARGV[base + 3])
  local cur = tonumber(redis.call('GET', KEYS[(i - 1) * 2 + 1]) or '0')
  local prev = tonumber(redis.call('GET', KEYS[(i - 1) * 2 + 2]) or '0')
  local est = prev * (1 - (now % win) / win) + cur
  ests[i] = tostring(est)
  if est + cost > limit then
    return {0, i, unpack(ests)}
  end
end
for i = 1, n do
  local base = 2 + (i - 1) * 3
  local win = tonumber(ARGV[base + 2]); local cost = tonumber(ARGV[base + 3])
  redis.call('INCRBY', KEYS[(i - 1) * 2 + 1], cost)
  redis.call('PEXPIRE', KEYS[(i - 1) * 2 + 1], win * 2)
end
return {1, 0, unpack(ests)}
`;

export class RedisRateLimiter implements RateLimiter {
  readonly #r: Redis;
  readonly #prefix: string;
  constructor(redis: Redis, prefix = 'rl:') {
    this.#r = redis;
    this.#prefix = prefix;
  }

  async consume(checks: LimitCheck[], nowMs = Date.now()): Promise<LimitResult> {
    const keys: string[] = [];
    const args: (string | number)[] = [checks.length, nowMs];
    for (const c of checks) {
      const w = Math.floor(nowMs / c.windowMs);
      keys.push(`${this.#prefix}${c.key}:${w}`, `${this.#prefix}${c.key}:${w - 1}`);
      args.push(c.limit, c.windowMs, Math.ceil(c.cost));
    }
    const res = (await this.#r.eval(LUA, keys.length, ...keys, ...args)) as [number, number, ...string[]];
    const ok = res[0] === 1;
    const ests = res.slice(2).map(Number);
    const resetMs = checks.map((c) => c.windowMs - (nowMs % c.windowMs));
    const failed = ok ? undefined : res[1] - 1;
    return {
      ok,
      ...(failed !== undefined ? { failed } : {}),
      retryAfterMs: failed !== undefined ? resetMs[failed]! : 0,
      remaining: checks.map((c, i) => Math.max(0, Math.floor(c.limit - (ests[i] ?? 0) - (ok ? c.cost : 0)))),
      resetMs,
    };
  }
}
