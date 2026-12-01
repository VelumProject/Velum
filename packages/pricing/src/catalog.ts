import { and, desc, eq, lte } from 'drizzle-orm';
import { modelCatalog, modelPrices, type Db } from '@gw/db';
import { asFamily, type Family } from './tokenizer.ts';

export interface Price {
  version: number;
  inPer1m: bigint;
  outPer1m: bigint;
  unitPrice: bigint;
}

export interface ModelInfo {
  id: string;
  name: string;
  maker: string;
  kind: 'chat' | 'embedding' | 'image' | 'video' | 'audio';
  context: number;
  maxOutput: number;
  family: Family;
  imageTokens: number;
  vision: boolean;
  tools: boolean;
  freeTrial: boolean;
  sealed: boolean;
  createdAt: Date;
  price: Price;
}

/**
 * Model catalog with the price version in effect now. Cached for `ttlMs`; a price change takes effect on the
 * next refresh, and every call records the price version it was billed with.
 */
export class Catalog {
  readonly #db: Db;
  readonly #ttlMs: number;
  #cache: { at: number; models: Map<string, ModelInfo> } | undefined;
  #loading: Promise<Map<string, ModelInfo>> | undefined;

  constructor(db: Db, opts: { ttlMs?: number } = {}) {
    this.#db = db;
    this.#ttlMs = opts.ttlMs ?? 30_000;
  }

  async #load(): Promise<Map<string, ModelInfo>> {
    const now = new Date();
    const models = await this.#db.select().from(modelCatalog).where(eq(modelCatalog.enabled, true));
    const prices = await this.#db
      .select()
      .from(modelPrices)
      .where(lte(modelPrices.effectiveFrom, now))
      .orderBy(modelPrices.modelId, desc(modelPrices.version));
    const latest = new Map<string, (typeof prices)[number]>();
    for (const p of prices) if (!latest.has(p.modelId)) latest.set(p.modelId, p);
    const out = new Map<string, ModelInfo>();
    for (const m of models) {
      const p = latest.get(m.id);
      if (!p) continue; // a model without an effective price is not sellable
      out.set(m.id, {
        id: m.id,
        name: m.name,
        maker: m.maker,
        kind: m.kind,
        context: m.context,
        maxOutput: m.maxOutput,
        family: asFamily(m.family),
        imageTokens: m.imageTokens,
        vision: m.vision,
        tools: m.tools,
        freeTrial: m.freeTrial,
        sealed: m.sealed,
        createdAt: m.createdAt,
        price: { version: p.version, inPer1m: p.inPer1m, outPer1m: p.outPer1m, unitPrice: p.unitPrice },
      });
    }
    return out;
  }

  async models(): Promise<Map<string, ModelInfo>> {
    if (this.#cache && Date.now() - this.#cache.at < this.#ttlMs) return this.#cache.models;
    this.#loading ??= this.#load().finally(() => (this.#loading = undefined));
    const models = await this.#loading;
    this.#cache = { at: Date.now(), models };
    return models;
  }

  async get(id: string): Promise<ModelInfo | undefined> {
    return (await this.models()).get(id);
  }

  invalidate(): void {
    this.#cache = undefined;
  }
}

/** Helper for admin tooling/tests: the price row in effect for a model right now. */
export async function currentPrice(db: Db, modelId: string) {
  const [p] = await db
    .select()
    .from(modelPrices)
    .where(and(eq(modelPrices.modelId, modelId), lte(modelPrices.effectiveFrom, new Date())))
    .orderBy(desc(modelPrices.version))
    .limit(1);
  return p;
}
