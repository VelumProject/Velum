import { pauseSwitches, type Db } from '@gw/db';

/** Operator kill switches. Each service checks the ones it owns; flipping one is an audited admin action. */
export const PAUSE_SWITCHES = {
  gateway: 'All /v1 inference calls (503 paused)',
  trial: 'Free trial on /v1',
  anon_credits: 'Issuing and spending anonymous credits',
  deposit_crediting: 'Indexer credits new deposits (detection continues; credits resume when unpaused)',
  sweeps: 'Sweeper moves deposits to the treasury',
  keeper: 'Revenue split, holder epochs, billing commitments, buyback/burn',
  promo: 'Promo code redemption',
} as const;
export type PauseName = keyof typeof PAUSE_SWITCHES;

export class PauseSwitches {
  readonly #db: Db;
  readonly #ttlMs: number;
  #cache: { at: number; map: Map<string, { paused: boolean; reason: string | null; updatedAt: Date }> } | undefined;

  constructor(db: Db, opts: { ttlMs?: number } = {}) {
    this.#db = db;
    this.#ttlMs = opts.ttlMs ?? 5_000;
  }

  async all(now = Date.now()) {
    if (!this.#cache || now - this.#cache.at > this.#ttlMs) {
      const rows = await this.#db.select().from(pauseSwitches);
      this.#cache = { at: now, map: new Map(rows.map((r) => [r.name, { paused: r.paused, reason: r.reason, updatedAt: r.updatedAt }])) };
    }
    return Object.fromEntries(
      (Object.keys(PAUSE_SWITCHES) as PauseName[]).map((n) => {
        const r = this.#cache!.map.get(n);
        return [n, { paused: r?.paused ?? false, reason: r?.reason ?? null, updated_at: r?.updatedAt?.toISOString() ?? null, description: PAUSE_SWITCHES[n] }];
      }),
    ) as Record<PauseName, { paused: boolean; reason: string | null; updated_at: string | null; description: string }>;
  }

  async isPaused(name: PauseName): Promise<boolean> {
    return (await this.all())[name].paused;
  }

  invalidate(): void {
    this.#cache = undefined;
  }
}
