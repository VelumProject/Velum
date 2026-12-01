import { and, eq, gte, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { anonKeys, calls, chains, jobs, modelCatalog, opsRuns, providerRoutes, providers, serviceHeartbeats, sessions, webhookDeliveries, type Db } from '@gw/db';
import { microToUsd } from '@gw/shared';
import { DEFAULT_RETENTION, RETENTION_JOB, type RetentionPolicy } from './retention.ts';
import { PauseSwitches } from './pauses.ts';

export interface StatusOptions {
  buildSha: string;
  imageDigest?: string | undefined;
  policy?: Partial<RetentionPolicy>;
  /** A heartbeat older than this counts as down. */
  staleMs?: number;
  /** Slack on top of the retention window (the purge runs periodically, not continuously). */
  purgeSlackDays?: number;
  cacheMs?: number;
}

const DAY_MS = 86_400_000;

/** Coarse volume so the public page can't be used to watch an individual low-traffic model's usage. */
export function volumeBucket(n: number): string {
  if (n === 0) return '0';
  if (n < 10) return '1-9';
  if (n < 100) return '10-99';
  if (n < 1_000) return '100-999';
  return '1000+';
}

/**
 * Public, unauthenticated transparency status: build identity, contract addresses, service health, per-model
 * success rates, provider availability (never balances), retention evidence and anonymous-credit keys.
 * Aggregates only: no account, key, address or per-request data.
 */
export class StatusService {
  readonly #db: Db;
  readonly #o: Required<Omit<StatusOptions, 'imageDigest' | 'policy'>> & { imageDigest: string | null; policy: RetentionPolicy };
  #cache: { at: number; body: unknown } | undefined;

  constructor(db: Db, o: StatusOptions) {
    this.#db = db;
    this.#o = { staleMs: 60_000, purgeSlackDays: 1, cacheMs: 15_000, ...o, imageDigest: o.imageDigest ?? null, policy: { ...DEFAULT_RETENTION, ...o.policy } };
  }

  async get(now = new Date()): Promise<unknown> {
    if (this.#cache && now.getTime() - this.#cache.at < this.#o.cacheMs) return this.#cache.body;
    const body = await this.#build(now);
    this.#cache = { at: now.getTime(), body };
    return body;
  }

  async #build(now: Date) {
    const db = this.#db;
    const o = this.#o;

    const chainRows = await db.select({ chainId: chains.chainId, name: chains.name, contracts: chains.contracts }).from(chains).where(and(eq(chains.enabled, true), isNotNull(chains.contracts)));
    const contracts = chainRows.map((c) => {
      const { deployedAt: _a, startBlock: _b, chainId: _c, ...addresses } = c.contracts as Record<string, unknown>;
      return { chain_id: c.chainId, name: c.name, addresses };
    });

    const beats = await db.select().from(serviceHeartbeats);
    const services = new Map<string, { total: number; healthy: number; shas: Set<string>; digests: Set<string>; lastSeen: number }>();
    for (const b of beats) {
      const s = services.get(b.service) ?? { total: 0, healthy: 0, shas: new Set(), digests: new Set(), lastSeen: 0 };
      const fresh = now.getTime() - b.updatedAt.getTime() <= o.staleMs;
      if (!fresh && now.getTime() - b.updatedAt.getTime() > 10 * o.staleMs) continue; // long gone instance
      s.total++;
      if (fresh && b.ready) s.healthy++;
      s.shas.add(b.buildSha);
      if (b.imageDigest) s.digests.add(b.imageDigest);
      s.lastSeen = Math.max(s.lastSeen, b.updatedAt.getTime());
      services.set(b.service, s);
    }

    const since24h = new Date(now.getTime() - DAY_MS);
    const byModel = await db
      .select({ model: calls.modelId, status: calls.status, n: sql<number>`count(*)::int` })
      .from(calls)
      .where(gte(calls.createdAt, since24h))
      .groupBy(calls.modelId, calls.status);
    const models = (await db.select({ id: modelCatalog.id, kind: modelCatalog.kind, sealed: modelCatalog.sealed }).from(modelCatalog).where(eq(modelCatalog.enabled, true))).map((m) => {
      const rows = byModel.filter((r) => r.model === m.id);
      const count = (s: string) => rows.filter((r) => r.status === s).reduce((a, r) => a + r.n, 0);
      const ok = count('ok');
      const failed = count('upstream_error') + count('failed_free');
      return {
        id: m.id,
        kind: m.kind,
        sealed: m.sealed,
        calls_24h: volumeBucket(rows.reduce((a, r) => a + r.n, 0)),
        // client aborts are the client's choice, not a failure of the service
        success_rate_24h: ok + failed === 0 ? null : Math.round((ok / (ok + failed)) * 10_000) / 10_000,
      };
    });

    const since1h = new Date(now.getTime() - 3_600_000);
    const byProvider = await db
      .select({ p: calls.providerId, status: calls.status, n: sql<number>`count(*)::int` })
      .from(calls)
      .where(and(gte(calls.createdAt, since1h), isNotNull(calls.providerId)))
      .groupBy(calls.providerId, calls.status);
    const routed = await db.select({ p: providerRoutes.providerId, n: sql<number>`count(*)::int` }).from(providerRoutes).where(eq(providerRoutes.enabled, true)).groupBy(providerRoutes.providerId);
    const providerList = (await db.select({ id: providers.id, kind: providers.kind, enabled: providers.enabled }).from(providers)).map((p) => {
      const rows = byProvider.filter((r) => r.p === p.id);
      const ok = rows.filter((r) => r.status === 'ok').reduce((a, r) => a + r.n, 0);
      const bad = rows.filter((r) => r.status === 'upstream_error').reduce((a, r) => a + r.n, 0);
      const routes = routed.find((r) => r.p === p.id)?.n ?? 0;
      return { id: p.id, kind: p.kind, available: p.enabled && routes > 0, models_routed: routes, success_rate_1h: ok + bad === 0 ? null : Math.round((ok / (ok + bad)) * 10_000) / 10_000 };
    });

    const pol = o.policy;
    const tables = [
      await this.#oldest('calls', pol.calls, calls, calls.createdAt, undefined, now),
      await this.#oldest('trial_jobs', pol.trialJobs, jobs, jobs.createdAt, and(isNotNull(jobs.trialHash), isNull(jobs.objectKey)), now),
      await this.#oldest('jobs', pol.jobs, jobs, jobs.createdAt, isNull(jobs.objectKey), now),
      await this.#oldest('undownloaded_job_objects', pol.jobObjects, jobs, jobs.finishedAt, and(isNotNull(jobs.objectKey), isNull(jobs.downloadedAt)), now),
      await this.#oldest('ended_sessions', pol.sessions, sessions, sql`coalesce(${sessions.revokedAt}, ${sessions.expiresAt})` as unknown as PgColumn, or(lt(sessions.expiresAt, now), isNotNull(sessions.revokedAt)), now),
      await this.#oldest('webhook_deliveries', pol.webhookDeliveries, webhookDeliveries, webhookDeliveries.createdAt, undefined, now),
    ];
    const [purge] = await db.select().from(opsRuns).where(eq(opsRuns.name, RETENTION_JOB));

    const keys = await db.select().from(anonKeys).where(and(eq(anonKeys.active, true), gte(anonKeys.expiresAt, now)));
    const switches = await new PauseSwitches(db, { ttlMs: 0 }).all(now.getTime());

    return {
      generated_at: now.toISOString(),
      build: { git_sha: o.buildSha, image_digest: o.imageDigest },
      contracts,
      services: [...services.entries()].map(([name, s]) => ({
        service: name,
        healthy: s.healthy > 0,
        instances: s.total,
        instances_healthy: s.healthy,
        build_shas: [...s.shas],
        image_digests: [...s.digests],
        last_seen_seconds_ago: Math.round((now.getTime() - s.lastSeen) / 1000),
        // every instance should run the build this page reports
        matches_build: s.shas.size === 1 && s.shas.has(o.buildSha),
      })),
      models,
      providers: providerList,
      retention: {
        prompts_and_completions_stored: false,
        tables: tables.map((t) => ({ ...t, within_policy: t.oldest_age_days === null || t.oldest_age_days <= t.retention_days + o.purgeSlackDays })),
        all_within_policy: tables.every((t) => t.oldest_age_days === null || t.oldest_age_days <= t.retention_days + o.purgeSlackDays),
        last_purge: purge ? { at: purge.lastRunAt.toISOString(), ok: purge.ok, last_success_at: purge.lastOkAt?.toISOString() ?? null } : null,
      },
      // operator kill switches are public: users can see when (and why) something is paused
      pause_switches: Object.fromEntries(Object.entries(switches).map(([k, v]) => [k, { paused: v.paused, reason: v.paused ? v.reason : null, since: v.updated_at }])),
      anonymous_credit_keys: keys.map((k) => ({ id: k.id, denomination_usd: microToUsd(k.denomination), public_key_spki_b64: k.publicSpki, expires_at: k.expiresAt.toISOString() })),
    };
  }

  async #oldest(name: string, days: number, table: PgTable, col: PgColumn, where: SQL | undefined, now: Date) {
    const [r] = await this.#db
      .select({ n: sql<number>`count(*)::int`, oldest: sql<string | null>`min(${col})::text` })
      .from(table)
      .where(where);
    const oldest = r?.oldest ? new Date(r.oldest) : null;
    return {
      table: name,
      retention_days: days,
      rows: r?.n ?? 0,
      oldest_age_days: oldest ? Math.floor(((now.getTime() - oldest.getTime()) / DAY_MS) * 100) / 100 : null,
    };
  }
}
