import { eq, sql } from 'drizzle-orm';
import { estimatorMargins, type Db } from '@gw/db';

export const DEFAULT_MARGIN_BPS = 1_000; // +10 %
export const MAX_MARGIN_BPS = 30_000; // +300 %

/**
 * Per-model input safety margin, persisted. Raised automatically whenever actual input usage exceeds the
 * margined estimate (an overage the platform had to absorb). Never lowered automatically: lowering is an
 * operator decision (admin, Phase 9), because a too-small margin costs real money.
 */
export class MarginTuner {
  readonly #db: Db;
  readonly #cache = new Map<string, { bps: number; at: number }>();
  readonly #ttlMs: number;

  constructor(db: Db, opts: { ttlMs?: number } = {}) {
    this.#db = db;
    this.#ttlMs = opts.ttlMs ?? 60_000;
  }

  async get(modelId: string): Promise<number> {
    const c = this.#cache.get(modelId);
    if (c && Date.now() - c.at < this.#ttlMs) return c.bps;
    const [row] = await this.#db.select().from(estimatorMargins).where(eq(estimatorMargins.modelId, modelId));
    const bps = row?.marginBps ?? DEFAULT_MARGIN_BPS;
    this.#cache.set(modelId, { bps, at: Date.now() });
    return bps;
  }

  /**
   * Called after an overage. `estimatedRaw` is the un-margined estimate, `actual` what the provider billed.
   * New margin = max(1.25 x current, what this call needed + 5 %), capped.
   */
  async recordOverage(modelId: string, estimatedRaw: number, actual: number): Promise<number> {
    const cur = await this.get(modelId);
    const needed = estimatedRaw > 0 ? Math.ceil((actual / estimatedRaw - 1) * 10_000) + 500 : MAX_MARGIN_BPS;
    const next = Math.min(MAX_MARGIN_BPS, Math.max(Math.ceil(cur * 1.25), needed, cur));
    await this.#db
      .insert(estimatorMargins)
      .values({ modelId, marginBps: next, overages: 1 })
      .onConflictDoUpdate({
        target: estimatorMargins.modelId,
        set: {
          marginBps: sql`greatest(${estimatorMargins.marginBps}, ${next})`,
          overages: sql`${estimatorMargins.overages} + 1`,
          updatedAt: new Date(),
        },
      });
    this.#cache.set(modelId, { bps: next, at: Date.now() });
    return next;
  }
}
