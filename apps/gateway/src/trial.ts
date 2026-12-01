import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Hmacer } from '@gw/crypto';
import type { LimitCheck, RateLimiter } from '@gw/router';
import { AppError } from '@gw/shared';

export interface TrialConfig {
  perTrialPerDay: number;
  perIpPerDay: number;
  perSubnetPerDay: number;
  globalPerDay: number;
  maxOutputTokens: number;
  cookieMaxAgeSec: number;
  perTrialMediaPerDay: number;
  globalMediaPerDay: number;
}

export const DEFAULT_TRIAL: TrialConfig = {
  perTrialMediaPerDay: 2,
  globalMediaPerDay: 500,
  perTrialPerDay: 20,
  perIpPerDay: 40,
  perSubnetPerDay: 150,
  globalPerDay: 5_000,
  maxOutputTokens: 512,
  cookieMaxAgeSec: 30 * 86_400,
};

const DAY = 86_400_000;

/** /24 for IPv4, /48 for IPv6: a cheap "same network" heuristic that needs no ASN database. */
export function subnetOf(ip: string): string {
  if (isIP(ip) === 4) return ip.split('.').slice(0, 3).join('.') + '.0/24';
  if (isIP(ip) === 6) {
    const full = ip.includes('::') ? expandV6(ip) : ip;
    return full.split(':').slice(0, 3).join(':') + '::/48';
  }
  return 'unknown';
}
function expandV6(ip: string): string {
  const [a = '', b = ''] = ip.split('::');
  const left = a ? a.split(':') : [];
  const right = b ? b.split(':') : [];
  return [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].join(':');
}

/**
 * Free trial without a wallet: a signed cookie (random trial id, nothing else), on free_trial models only,
 * with daily limits per trial id, per hashed IP, per hashed subnet, and a global daily pool.
 * IPs are never stored: only HMAC(ip, day) keys in the rate limiter, which expire within 48 h.
 */
export class TrialService {
  readonly #signKey: Buffer;
  readonly #hmac: Hmacer;
  readonly #limiter: RateLimiter;
  readonly cfg: TrialConfig;

  constructor(hmac: Hmacer, limiter: RateLimiter, cfg: Partial<TrialConfig> = {}) {
    this.#hmac = hmac;
    this.#limiter = limiter;
    this.cfg = { ...DEFAULT_TRIAL, ...cfg };
    this.#signKey = Buffer.from(hmac.hex('trial', 'cookie-signing-key'), 'hex');
  }

  #sign(payload: string): string {
    return createHmac('sha256', this.#signKey).update(payload).digest('base64url');
  }

  issue(now = Date.now()): string {
    const payload = Buffer.from(JSON.stringify({ t: randomBytes(16).toString('base64url'), i: Math.floor(now / 1000) })).toString('base64url');
    return `${payload}.${this.#sign(payload)}`;
  }

  verify(token: string | undefined, now = Date.now()): { trialId: string } | null {
    if (!token || token.length > 256) return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expect = Buffer.from(this.#sign(payload));
    const got = Buffer.from(sig);
    if (expect.length !== got.length || !timingSafeEqual(expect, got)) return null;
    try {
      const { t, i } = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { t: string; i: number };
      if (typeof t !== 'string' || now / 1000 - i > this.cfg.cookieMaxAgeSec) return null;
      return { trialId: t };
    } catch {
      return null;
    }
  }

  /** Stable, non-reversible owner id for trial-bound jobs. */
  hashId(trialId: string): string {
    return this.#hmac.hex('trial', trialId);
  }

  /** Consume one trial prompt (and, for media, one slot of the smaller media pool) or throw 429. */
  async admit(trialId: string, ip: string, opts: { media?: boolean } = {}, now = Date.now()): Promise<void> {
    const day = new Date(now).toISOString().slice(0, 10);
    const checks: LimitCheck[] = [
      { key: `trial:global`, limit: this.cfg.globalPerDay, windowMs: DAY, cost: 1 },
      { key: `trial:id:${this.hashId(trialId)}`, limit: this.cfg.perTrialPerDay, windowMs: DAY, cost: 1 },
      { key: `trial:ip:${this.#hmac.hex('ip', ip, day)}`, limit: this.cfg.perIpPerDay, windowMs: DAY, cost: 1 },
      { key: `trial:net:${this.#hmac.hex('ip', subnetOf(ip), day)}`, limit: this.cfg.perSubnetPerDay, windowMs: DAY, cost: 1 },
    ];
    if (opts.media) {
      checks.push(
        { key: `trial:media:global`, limit: this.cfg.globalMediaPerDay, windowMs: DAY, cost: 1 },
        { key: `trial:media:id:${this.hashId(trialId)}`, limit: this.cfg.perTrialMediaPerDay, windowMs: DAY, cost: 1 },
      );
    }
    const r = await this.#limiter.consume(checks, now);
    if (!r.ok) {
      throw new AppError({
        status: 429,
        type: 'rate_limit_error',
        message: r.failed === 0 ? 'The free trial pool is used up for today. Connect a wallet to continue.' : 'Daily free trial limit reached. Connect a wallet to continue.',
        code: 'trial_limit_reached',
      });
    }
  }
}
