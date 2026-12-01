import { and, asc, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { adminSessions, anonKeys, anonNullifiers, billingCommitments, calls, jobs, opsRuns, sessions, webhookDeliveries, type Db } from '@gw/db';
import { Counter, Gauge, type Registry } from '@gw/observability';
import type { ObjectStore } from '@gw/queue';

/** Retention policy in days. These numbers are also what /api/status publishes and checks against. */
export interface RetentionPolicy {
  calls: number;
  /** Expired or revoked browser/admin sessions. */
  sessions: number;
  /** Trial-owned job rows (account jobs follow `jobs`). */
  trialJobs: number;
  jobs: number;
  /** Results nobody downloaded: the encrypted object is deleted (the S3 lifecycle rule is the backstop). */
  jobObjects: number;
  webhookDeliveries: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { calls: 30, sessions: 7, trialJobs: 1, jobs: 30, jobObjects: 1, webhookDeliveries: 30 };

export interface RetentionMetrics {
  runs: Counter<'result'>;
  purged: Counter<'table'>;
  lastRun: Gauge;
  lastOk: Gauge;
}

export function retentionMetrics(registry: Registry): RetentionMetrics {
  return {
    runs: new Counter({ name: 'retention_purge_runs_total', help: 'retention purge runs', labelNames: ['result'], registers: [registry] }),
    purged: new Counter({ name: 'retention_purged_rows_total', help: 'rows (or objects) deleted by the retention purge', labelNames: ['table'], registers: [registry] }),
    lastRun: new Gauge({ name: 'retention_purge_last_run_timestamp_seconds', help: 'unix time of the last purge run', registers: [registry] }),
    lastOk: new Gauge({ name: 'retention_purge_last_success_timestamp_seconds', help: 'unix time of the last successful purge', registers: [registry] }),
  };
}

export type PurgeReport = Record<'calls' | 'sessions' | 'admin_sessions' | 'trial_jobs' | 'jobs' | 'job_objects' | 'webhook_deliveries' | 'anon_nullifiers', number>;

const DAY_MS = 86_400_000;
export const RETENTION_JOB = 'retention-purge';

/**
 * Deletes data past its retention window, in bounded batches, and records the run in `ops_runs` + metrics.
 * Only operational data is purged: journal / audit tables are immutable by design and never touched.
 * `calls` are only purged once their day is in a billing commitment (receipts are copied there first), unless
 * billing commitments are not in use at all.
 */
export class RetentionPurger {
  readonly #db: Db;
  readonly #store: ObjectStore | undefined;
  readonly policy: RetentionPolicy;
  readonly #metrics: RetentionMetrics | undefined;
  readonly #batch: number;

  constructor(db: Db, opts: { store?: ObjectStore; policy?: Partial<RetentionPolicy>; metrics?: RetentionMetrics; batch?: number } = {}) {
    this.#db = db;
    this.#store = opts.store;
    this.policy = { ...DEFAULT_RETENTION, ...opts.policy };
    this.#metrics = opts.metrics;
    this.#batch = opts.batch ?? 5_000;
  }

  async run(now = new Date()): Promise<PurgeReport> {
    const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const p = this.policy;
    const report: PurgeReport = { calls: 0, sessions: 0, admin_sessions: 0, trial_jobs: 0, jobs: 0, job_objects: 0, webhook_deliveries: 0, anon_nullifiers: 0 };
    try {
      report.job_objects = await this.#purgeObjects(before(p.jobObjects));

      // calls: never before their day has been committed (unless billing commitments are not used at all)
      let callsCutoff = before(p.calls);
      const [b] = await this.#db.select({ last: sql<string | null>`max(${billingCommitments.epoch})::text`, any: sql<number>`count(*)::int` }).from(billingCommitments);
      if (b && b.any > 0 && b.last !== null) {
        const committedUntil = new Date((Number(b.last) + 1) * DAY_MS);
        if (committedUntil < callsCutoff) callsCutoff = committedUntil;
      }
      report.calls = await this.#batched(calls, calls.id, lt(calls.createdAt, callsCutoff));

      const s = before(p.sessions);
      report.sessions = await this.#batched(sessions, sessions.id, or(lt(sessions.expiresAt, s), and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, s)))!);
      report.admin_sessions = await this.#batched(adminSessions, adminSessions.id, or(lt(adminSessions.expiresAt, s), and(isNotNull(adminSessions.revokedAt), lt(adminSessions.revokedAt, s)))!);

      const finished = inArray(jobs.status, ['succeeded', 'failed', 'canceled']);
      report.trial_jobs = await this.#batched(jobs, jobs.id, and(isNotNull(jobs.trialHash), finished, lt(jobs.createdAt, before(p.trialJobs)), isNull(jobs.objectKey))!);
      report.jobs = await this.#batched(jobs, jobs.id, and(finished, lt(jobs.createdAt, before(p.jobs)), isNull(jobs.objectKey))!);
      report.webhook_deliveries = await this.#batched(webhookDeliveries, webhookDeliveries.id, lt(webhookDeliveries.createdAt, before(p.webhookDeliveries)));

      // nullifiers of expired anonymous-credit keys: their tokens are refused anyway
      const expired = this.#db.select({ id: anonKeys.id }).from(anonKeys).where(lt(anonKeys.expiresAt, now));
      report.anon_nullifiers = await this.#batched(anonNullifiers, anonNullifiers.nullifier, inArray(anonNullifiers.keyId, expired));

      await this.#record(now, true, report);
      return report;
    } catch (e) {
      await this.#record(now, false, { ...report, error: String(e).slice(0, 200) }).catch(() => {});
      this.#metrics?.runs.inc({ result: 'error' });
      throw e;
    }
  }

  async #purgeObjects(cutoff: Date): Promise<number> {
    if (!this.#store) return 0;
    let n = 0;
    for (;;) {
      const due = await this.#db
        .select({ id: jobs.id, key: jobs.objectKey })
        .from(jobs)
        .where(and(isNotNull(jobs.objectKey), isNull(jobs.downloadedAt), lt(jobs.finishedAt, cutoff)))
        .orderBy(asc(jobs.finishedAt))
        .limit(500);
      if (!due.length) return n;
      for (const j of due) {
        await this.#store.delete(j.key!);
        await this.#db.update(jobs).set({ objectKey: null, encKey: null, updatedAt: new Date() }).where(inArray(jobs.id, [j.id]));
        n++;
      }
      if (due.length < 500) return n;
    }
  }

  async #batched(table: PgTable, pk: PgColumn, where: SQL): Promise<number> {
    let total = 0;
    for (;;) {
      const ids = this.#db.select({ id: pk }).from(table).where(where).limit(this.#batch);
      const deleted = await this.#db.delete(table).where(inArray(pk, ids)).returning({ id: pk });
      total += deleted.length;
      if (deleted.length < this.#batch) return total;
    }
  }

  async #record(now: Date, ok: boolean, detail: Record<string, unknown>): Promise<void> {
    const m = this.#metrics;
    if (m && ok) {
      m.runs.inc({ result: 'ok' });
      for (const [k, v] of Object.entries(detail)) if (typeof v === 'number' && v > 0) m.purged.inc({ table: k }, v);
      m.lastOk.set(Math.floor(now.getTime() / 1000));
    }
    m?.lastRun.set(Math.floor(now.getTime() / 1000));
    await this.#db
      .insert(opsRuns)
      .values({ name: RETENTION_JOB, lastRunAt: now, lastOkAt: ok ? now : null, ok, detail })
      .onConflictDoUpdate({ target: opsRuns.name, set: { lastRunAt: now, ok, detail, ...(ok ? { lastOkAt: now } : {}) } });
  }
}
