import { and, eq } from 'drizzle-orm';
import { providerBalances, providerRoutes, providers, type Db } from '@gw/db';
import { costMicro } from '@gw/pricing';
import type { ProviderKind } from '@gw/providers';
import { AppError } from '@gw/shared';
import type { HealthStore } from './health.ts';

export interface RouteCandidate {
  /** Health/circuit key. */
  key: string;
  modelId: string;
  providerId: string;
  kind: ProviderKind;
  baseUrl: string;
  upstreamModel: string;
  priority: number;
  weight: number;
  costInPer1m: bigint;
  costOutPer1m: bigint;
}

interface RouteRow extends RouteCandidate {
  credits: bigint | null;
}

/**
 * Picks providers for a model: priority tiers first; inside a tier, weighted random by
 * weight x health score. Open circuits are skipped (one probe allowed when half-open) and routes whose
 * prepaid provider credit can't cover the worst case are refused BEFORE any user money is held.
 */
export class Router {
  readonly #db: Db;
  readonly #health: HealthStore;
  readonly #ttlMs: number;
  readonly #random: () => number;
  #cache: { at: number; byModel: Map<string, RouteRow[]> } | undefined;

  constructor(db: Db, health: HealthStore, opts: { ttlMs?: number; random?: () => number } = {}) {
    this.#db = db;
    this.#health = health;
    this.#ttlMs = opts.ttlMs ?? 15_000;
    this.#random = opts.random ?? Math.random;
  }

  get health(): HealthStore {
    return this.#health;
  }

  invalidate(): void {
    this.#cache = undefined;
  }

  async #routes(modelId: string): Promise<RouteRow[]> {
    if (!this.#cache || Date.now() - this.#cache.at > this.#ttlMs) {
      const rows = await this.#db
        .select({ r: providerRoutes, p: providers, credits: providerBalances.credits })
        .from(providerRoutes)
        .innerJoin(providers, eq(providers.id, providerRoutes.providerId))
        .leftJoin(providerBalances, eq(providerBalances.providerId, providers.id))
        .where(and(eq(providerRoutes.enabled, true), eq(providers.enabled, true)));
      const byModel = new Map<string, RouteRow[]>();
      for (const { r, p, credits } of rows) {
        const list = byModel.get(r.modelId) ?? [];
        list.push({
          key: `${r.modelId}|${p.id}`,
          modelId: r.modelId,
          providerId: p.id,
          kind: p.kind,
          baseUrl: p.baseUrl,
          upstreamModel: r.upstreamModel,
          priority: r.priority,
          weight: Math.max(0, r.weight),
          costInPer1m: r.costInPer1m,
          costOutPer1m: r.costOutPer1m,
          credits: credits ?? null,
        });
        byModel.set(r.modelId, list);
      }
      this.#cache = { at: Date.now(), byModel };
    }
    return this.#cache.byModel.get(modelId) ?? [];
  }

  /** Ordered attempt list for one call. Throws 503 if nothing can serve it (nothing has been held yet). */
  async plan(modelId: string, worstCase: { inputTokens: number; outputTokens: number }, now = Date.now()): Promise<RouteCandidate[]> {
    const routes = (await this.#routes(modelId)).filter((r) => r.weight > 0);
    if (!routes.length) throw new AppError({ status: 503, type: 'service_unavailable', message: 'No provider is configured for this model', code: 'no_route' });

    const affordable = routes.filter((r) => {
      if (r.credits === null) return true; // balance unknown/unmetered
      const providerCost = costMicro({ inPer1m: r.costInPer1m, outPer1m: r.costOutPer1m, unitPrice: 0n }, worstCase.inputTokens, worstCase.outputTokens);
      return r.credits >= providerCost;
    });
    if (!affordable.length) {
      throw new AppError({ status: 503, type: 'service_unavailable', message: 'Model temporarily unavailable (provider capacity)', code: 'provider_credit_exhausted' });
    }

    const scored: Array<{ r: RouteRow; score: number }> = [];
    for (const r of affordable) {
      const h = await this.#health.get(r.key, now);
      if (h.state === 'open') continue;
      if (h.state === 'half_open' && !(await this.#health.acquireProbe(r.key, now))) continue;
      const errRate = h.requests ? h.errors / h.requests : 0;
      const score = Math.max(0.01, (1 - errRate) ** 2 / (1 + h.avgLatencyMs / 5_000));
      scored.push({ r, score });
    }
    if (!scored.length) throw new AppError({ status: 503, type: 'service_unavailable', message: 'All providers for this model are temporarily unavailable', code: 'circuit_open' });

    const tiers = [...new Set(scored.map((s) => s.r.priority))].sort((a, b) => a - b);
    const out: RouteCandidate[] = [];
    for (const tier of tiers) {
      const pool = scored.filter((s) => s.r.priority === tier);
      while (pool.length) {
        const total = pool.reduce((s, x) => s + x.r.weight * x.score, 0);
        let pick = this.#random() * total;
        let idx = pool.findIndex((x) => (pick -= x.r.weight * x.score) <= 0);
        if (idx < 0) idx = pool.length - 1;
        const [chosen] = pool.splice(idx, 1);
        const { credits: _c, ...cand } = chosen!.r;
        out.push(cand);
      }
    }
    return out;
  }

  report(c: RouteCandidate, ok: boolean, latencyMs: number): Promise<void> {
    return this.#health.record(c.key, ok, latencyMs);
  }
}
