import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ApiKeyService, KeyContext } from '@gw/auth';
import { openBytes, openString, seal, sealBytes, type Kms } from '@gw/crypto';
import { calls, jobs, providerRoutes, providers, type Db } from '@gw/db';
import { InsufficientFundsError, type Ledger } from '@gw/ledger';
import { costMicro, type ModelInfo } from '@gw/pricing';
import { ProviderError, type AdapterRegistry, type KeyPool, type MediaKind, type MediaRequest, type UpstreamTarget } from '@gw/providers';
import { PermanentError, type JobQueue, type ObjectStore, type QueueJob } from '@gw/queue';
import type { Router } from '@gw/router';
import { AppError, Errors, microToUsd } from '@gw/shared';
import type { WebhookService } from './webhooks.ts';

// ---------------------------------------------------------------- request / config

export const jobRequest = z.object({
  model: z.string().min(1).max(128),
  prompt: z.string().min(1).max(32_000),
  n: z.number().int().min(1).max(4).optional(),
  size: z.enum(['256x256', '512x512', '1024x1024', '1024x1792', '1792x1024']).optional(),
  duration_seconds: z.number().int().min(1).max(60).optional(),
  voice: z.string().max(64).optional(),
  format: z.enum(['png', 'jpeg', 'webp', 'mp4', 'webm', 'mp3', 'wav', 'ogg']).optional(),
});
export type JobRequest = z.infer<typeof jobRequest>;

export interface KindConfig {
  timeoutMs: number;
  attempts: number;
  backoffMs: number;
  pollMs: number;
}
export const DEFAULT_KINDS: Record<MediaKind, KindConfig> = {
  image: { timeoutMs: 120_000, attempts: 3, backoffMs: 5_000, pollMs: 1_000 },
  video: { timeoutMs: 900_000, attempts: 2, backoffMs: 15_000, pollMs: 3_000 },
  audio: { timeoutMs: 300_000, attempts: 3, backoffMs: 5_000, pollMs: 1_000 },
};
export const mediaQueue = (kind: MediaKind) => `media-${kind}`;
export const DLQ = 'media-dlq';
const OBJ_AAD = (id: string) => `job-object:${id}`;
const PAYLOAD_AAD = (id: string) => `job-payload:${id}`;

export type JobOwner = { kind: 'key'; key: KeyContext } | { kind: 'trial'; trialHash: string };

export interface JobView {
  id: string;
  object: 'job';
  model: string;
  kind: MediaKind;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';
  progress: number;
  created_at: number;
  finished_at: number | null;
  error: string | null;
  units: number;
  held_usd: string;
  charged_usd: string;
  result: { mime: string | null; bytes: number | null; content_url: string; downloaded: boolean } | null;
}

export interface MediaDeps {
  db: Db;
  ledger: Ledger;
  keys: ApiKeyService;
  kms: Kms;
  queue: JobQueue;
  store: ObjectStore;
  router: Router;
  adapters: AdapterRegistry;
  keyPool: KeyPool;
  webhooks: WebhookService;
  kinds?: Partial<Record<MediaKind, Partial<KindConfig>>>;
  /** Test hooks (simulate crashes). */
  hooks?: { afterCreate?: (jobId: string, attempt: number) => void };
  log?: (msg: string, data: Record<string, unknown>) => void;
}

type JobRow = typeof jobs.$inferSelect;

function view(r: JobRow): JobView {
  return {
    id: r.id,
    object: 'job',
    model: r.modelId,
    kind: r.kind as MediaKind,
    status: r.status,
    progress: r.progress,
    created_at: Math.floor(r.createdAt.getTime() / 1000),
    finished_at: r.finishedAt ? Math.floor(r.finishedAt.getTime() / 1000) : null,
    error: r.error,
    units: r.units,
    held_usd: microToUsd(r.held),
    charged_usd: microToUsd(r.cost),
    result: r.status === 'succeeded' ? { mime: r.mime, bytes: r.bytes, content_url: `/v1/jobs/${r.id}/content`, downloaded: r.downloadedAt !== null } : null,
  };
}

const TERMINAL = ['succeeded', 'failed', 'canceled'] as const;

/**
 * Media jobs: hold on create, settle on success, release on failure/timeout/cancel.
 * The prompt never touches Postgres: it travels envelope-encrypted inside the queue payload.
 */
export class MediaService {
  readonly d: MediaDeps;
  readonly kinds: Record<MediaKind, KindConfig>;

  constructor(d: MediaDeps) {
    this.d = d;
    this.kinds = {
      image: { ...DEFAULT_KINDS.image, ...d.kinds?.image },
      video: { ...DEFAULT_KINDS.video, ...d.kinds?.video },
      audio: { ...DEFAULT_KINDS.audio, ...d.kinds?.audio },
    };
  }

  unitsFor(kind: MediaKind, req: JobRequest): number {
    return kind === 'image' ? (req.n ?? 1) : (req.duration_seconds ?? 5);
  }

  #ownerWhere(owner: JobOwner) {
    return owner.kind === 'key' ? eq(jobs.accountId, owner.key.accountId) : eq(jobs.trialHash, owner.trialHash);
  }

  async create(owner: JobOwner, model: ModelInfo, req: JobRequest): Promise<JobView> {
    const kind = model.kind as MediaKind;
    if (kind !== 'image' && kind !== 'video' && kind !== 'audio') throw Errors.badRequest('model is not a media model', 'model');
    const cfg = this.kinds[kind];
    const units = this.unitsFor(kind, req);
    const hold = costMicro(model.price, 0, 0, units);
    // Refuse early if no provider can serve it (nothing held yet).
    await this.d.router.plan(model.id, { inputTokens: 0, outputTokens: 0 });

    const id = randomUUID();
    let holdId: string | undefined;
    if (owner.kind === 'key' && hold > 0n) {
      try {
        // Hold outlives every attempt; if everything else is lost the ledger's expiry sweep still releases it.
        const ttlMs = cfg.timeoutMs * cfg.attempts + cfg.backoffMs * 2 ** cfg.attempts + 30 * 60_000;
        holdId = (await this.d.keys.holdForKey(this.d.ledger, { key: owner.key, amount: hold, idemKey: `job:${id}`, meta: { jobId: id, model: model.id }, ttlMs })).holdId;
      } catch (e) {
        if (e instanceof InsufficientFundsError) throw Errors.insufficientFunds(`Insufficient balance: this job needs up to $${microToUsd(hold)} reserved.`);
        throw e;
      }
    }
    const [row] = await this.d.db
      .insert(jobs)
      .values({
        id,
        accountId: owner.kind === 'key' ? owner.key.accountId : null,
        trialHash: owner.kind === 'trial' ? owner.trialHash : null,
        keyId: owner.kind === 'key' ? owner.key.keyId : null,
        callId: id,
        modelId: model.id,
        kind,
        unitsRequested: units,
        unitPrice: model.price.unitPrice,
        priceVersion: model.price.version,
        held: holdId ? hold : 0n,
        holdId: holdId ?? null,
        timeoutMs: cfg.timeoutMs,
        maxAttempts: cfg.attempts,
      })
      .returning();
    const payload: MediaRequest = { kind, prompt: req.prompt, params: { n: req.n, size: req.size, duration_seconds: req.duration_seconds, voice: req.voice, format: req.format } };
    try {
      await this.d.queue.add(mediaQueue(kind), 'generate', { jobId: id, payload: await seal(this.d.kms, JSON.stringify(payload), PAYLOAD_AAD(id)) }, { jobId: id, attempts: cfg.attempts, backoffMs: cfg.backoffMs });
    } catch (e) {
      await new MediaRunner(this).finalizeFailed(id, 'could not enqueue job');
      throw new AppError({ status: 503, type: 'service_unavailable', message: 'Job queue unavailable. You were not charged.', code: 'queue_unavailable' });
    }
    return view(row!);
  }

  async get(owner: JobOwner, id: string): Promise<JobView> {
    const [r] = await this.d.db.select().from(jobs).where(and(eq(jobs.id, id), this.#ownerWhere(owner)));
    if (!r) throw Errors.notFound('job not found');
    return view(r);
  }

  /** Wait (polling the DB) until the job is terminal or `timeoutMs` passes. Used by the sync images endpoint. */
  async waitFor(owner: JobOwner, id: string, timeoutMs: number, pollMs = 250): Promise<JobView> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await this.get(owner, id);
      if ((TERMINAL as readonly string[]).includes(v.status) || Date.now() >= end) return v;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * One-time download: the first caller atomically claims the object; it is decrypted, returned, and deleted.
   * Any later request gets 410 Gone.
   */
  async download(owner: JobOwner, id: string): Promise<{ data: Buffer; mime: string }> {
    const [claimed] = await this.d.db
      .update(jobs)
      .set({ downloadedAt: new Date() })
      .where(and(eq(jobs.id, id), this.#ownerWhere(owner), eq(jobs.status, 'succeeded'), isNull(jobs.downloadedAt)))
      .returning();
    if (!claimed) {
      const [r] = await this.d.db.select().from(jobs).where(and(eq(jobs.id, id), this.#ownerWhere(owner)));
      if (!r) throw Errors.notFound('job not found');
      if (r.status !== 'succeeded') throw new AppError({ status: 409, type: 'invalid_request_error', message: `job is ${r.status}`, code: 'job_not_ready' });
      throw new AppError({ status: 410, type: 'invalid_request_error', message: 'The result was already downloaded and has been deleted.', code: 'content_gone' });
    }
    try {
      const blob = claimed.objectKey ? await this.d.store.get(claimed.objectKey) : undefined;
      if (!blob || !claimed.encKey) throw new AppError({ status: 410, type: 'invalid_request_error', message: 'The result has expired.', code: 'content_gone' });
      const data = await openBytes(this.d.kms, claimed.encKey, blob, OBJ_AAD(id));
      return { data, mime: claimed.mime ?? 'application/octet-stream' };
    } finally {
      if (claimed.objectKey) await this.d.store.delete(claimed.objectKey).catch(() => {});
      await this.d.db.update(jobs).set({ objectKey: null, encKey: null }).where(eq(jobs.id, id));
    }
  }

  /** Cancel a job that has not started; its hold is released. */
  async cancel(owner: JobOwner, id: string): Promise<JobView> {
    const [r] = await this.d.db.select().from(jobs).where(and(eq(jobs.id, id), this.#ownerWhere(owner)));
    if (!r) throw Errors.notFound('job not found');
    if (r.status !== 'queued') throw new AppError({ status: 409, type: 'invalid_request_error', message: `cannot cancel a ${r.status} job`, code: 'job_not_cancelable' });
    await new MediaRunner(this).finalizeFailed(id, 'canceled', 'canceled');
    return this.get(owner, id);
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

/**
 * Queue-side processing. Every step is persisted so a crashed worker's job can be resumed:
 * the provider job id is committed right after creation, and a retry polls it instead of paying twice.
 */
export class MediaRunner {
  readonly #s: MediaService;
  constructor(s: MediaService) {
    this.#s = s;
  }

  async #target(row: JobRow): Promise<{ target: UpstreamTarget; costIn: bigint } | undefined> {
    const d = this.#s.d;
    const make = (providerId: string, kind: UpstreamTarget['kind'], baseUrl: string, upstreamModel: string): UpstreamTarget | undefined => {
      const apiKey = d.keyPool.get(providerId);
      if (!apiKey && kind !== 'mock') return undefined;
      return { providerId, kind, baseUrl, apiKey, upstreamModel };
    };
    if (row.providerId) {
      const [r] = await d.db
        .select({ p: providers, r: providerRoutes })
        .from(providerRoutes)
        .innerJoin(providers, eq(providers.id, providerRoutes.providerId))
        .where(and(eq(providerRoutes.modelId, row.modelId), eq(providerRoutes.providerId, row.providerId)));
      const t = r ? make(r.p.id, r.p.kind, r.p.baseUrl, r.r.upstreamModel) : undefined;
      return t ? { target: t, costIn: 0n } : undefined;
    }
    for (const c of await d.router.plan(row.modelId, { inputTokens: 0, outputTokens: 0 })) {
      if (!d.adapters.media(c.kind)) continue;
      const t = make(c.providerId, c.kind, c.baseUrl, c.upstreamModel);
      if (t) return { target: t, costIn: c.costInPer1m };
    }
    return undefined;
  }

  async process(job: QueueJob<{ jobId: string; payload: string }>): Promise<void> {
    const d = this.#s.d;
    const id = job.data.jobId;
    const [row0] = await d.db
      .update(jobs)
      .set({ status: 'running', attempts: sql`${jobs.attempts} + 1`, updatedAt: new Date() })
      .where(and(eq(jobs.id, id), inArray(jobs.status, ['queued', 'running'])))
      .returning();
    if (!row0) return; // already terminal (canceled, reconciled, duplicate delivery)
    const isLast = job.attemptsMade + 1 >= job.maxAttempts;
    const signal = AbortSignal.timeout(row0.timeoutMs);
    let row = row0;
    try {
      const req = JSON.parse(await openString(d.kms, job.data.payload, PAYLOAD_AAD(id))) as MediaRequest;
      const t = await this.#target(row);
      if (!t) throw new ProviderError(503, 'No media provider available for this model');
      const adapter = d.adapters.media(t.target.kind)!;
      if (!row.upstreamRef) {
        const { ref } = await adapter.create(req, t.target, signal);
        [row] = await d.db.update(jobs).set({ providerId: t.target.providerId, upstreamRef: ref, updatedAt: new Date() }).where(eq(jobs.id, id)).returning() as [JobRow];
        d.hooks?.afterCreate?.(id, job.attemptsMade);
      }
      const kindCfg = this.#s.kinds[row.kind as MediaKind];
      let last = -1;
      for (;;) {
        let st;
        try {
          st = await adapter.poll(row.upstreamRef!, t.target, signal);
        } catch (e) {
          if (e instanceof ProviderError && e.status === 404) {
            // Upstream lost the job: forget the ref so the next attempt starts a fresh generation.
            await d.db.update(jobs).set({ upstreamRef: null, providerId: null }).where(eq(jobs.id, id));
            throw new ProviderError(502, 'Upstream lost the job');
          }
          throw e;
        }
        if (st.progress !== last) {
          last = st.progress;
          await d.db.update(jobs).set({ progress: Math.min(99, st.progress), updatedAt: new Date() }).where(eq(jobs.id, id));
          await job.updateProgress(st.progress);
        }
        if (st.state === 'failed') throw new PermanentError(st.error ? `Upstream failed: ${st.error}` : 'Upstream failed');
        if (st.state === 'succeeded') {
          const out = await adapter.fetchOutput(row.upstreamRef!, t.target, signal);
          await this.#finalizeSuccess(row, out.data, st.mime ?? out.mime, Math.max(0, Math.floor(st.units ?? row.unitsRequested)));
          return;
        }
        await sleep(kindCfg.pollMs, signal);
      }
    } catch (e) {
      const permanent = e instanceof PermanentError || (e instanceof ProviderError && !e.retryable);
      const reason = e instanceof Error ? (e.name === 'TimeoutError' ? 'timed out' : e.message) : 'failed';
      d.log?.('media attempt failed', { jobId: id, attempt: job.attemptsMade + 1, reason, final: permanent || isLast });
      if (permanent || isLast) {
        await this.finalizeFailed(id, reason);
        throw new PermanentError(reason);
      }
      await d.db.update(jobs).set({ status: 'queued', error: reason, updatedAt: new Date() }).where(and(eq(jobs.id, id), eq(jobs.status, 'running')));
      throw e;
    }
  }

  async #finalizeSuccess(row: JobRow, data: Buffer, mime: string, units: number): Promise<void> {
    const d = this.#s.d;
    const model = row.modelId;
    const { key, blob } = await sealBytes(d.kms, data, OBJ_AAD(row.id));
    const objectKey = `media/${row.id}`;
    await d.store.put(objectKey, blob, 'application/octet-stream');
    // Price locked at creation. Producing more units than requested is capped by the hold (ledger overage path).
    const cost = row.unitPrice * BigInt(units);
    let charged = 0n;
    try {
      await d.db.transaction(async (tx) => {
        const [won] = await tx
          .update(jobs)
          .set({ status: 'succeeded', progress: 100, units, objectKey, encKey: key, mime, bytes: data.length, error: null, finishedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(jobs.id, row.id), eq(jobs.status, 'running')))
          .returning({ id: jobs.id });
        if (!won) throw new Error('job no longer running');
        if (row.holdId) charged = (await d.ledger.settle({ holdId: row.holdId, cost, meta: { jobId: row.id } }, tx)).charged;
        else if (row.trialHash && cost > 0n) {
          // Free trial: the platform pays; book it as a promo expense so it is visible in the ledger.
          await d.ledger.transfer({ type: 'promo', idemKey: `trial-job:${row.id}`, from: { system: 'promo' }, to: { system: 'provider_cost' }, amount: cost, meta: { jobId: row.id, model } }, tx);
        }
        await tx.update(jobs).set({ cost: charged }).where(eq(jobs.id, row.id));
        await tx.insert(calls).values({
          id: row.callId,
          accountId: row.accountId,
          keyId: row.keyId,
          modelId: model,
          kind: row.kind,
          providerId: row.providerId,
          units,
          held: row.held,
          cost: charged,
          providerCost: 0n,
          priceVersion: row.priceVersion,
          status: 'ok',
          source: row.accountId ? 'key' : 'trial',
        });
      });
    } catch (e) {
      await d.store.delete(objectKey).catch(() => {});
      if ((e as Error).message === 'job no longer running') return; // reconciler/cancel won the race
      throw e;
    }
    if (row.accountId) await d.webhooks.emit(row.accountId, 'job.completed', `job.completed:${row.id}`, { job_id: row.id, status: 'succeeded', model, units, charged_usd: microToUsd(charged) });
  }

  /** Terminal failure (or cancel): release the hold, record a free call, notify, dead-letter. Idempotent. */
  async finalizeFailed(id: string, reason: string, status: 'failed' | 'canceled' = 'failed'): Promise<void> {
    const d = this.#s.d;
    let row: JobRow | undefined;
    await d.db.transaction(async (tx) => {
      [row] = await tx
        .update(jobs)
        .set({ status, error: reason.slice(0, 300), finishedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(jobs.id, id), inArray(jobs.status, ['queued', 'running'])))
        .returning();
      if (!row) return;
      if (row.holdId) await d.ledger.release({ holdId: row.holdId, meta: { jobId: id, reason } }, tx);
      await tx
        .insert(calls)
        .values({ id: row.callId, accountId: row.accountId, keyId: row.keyId, modelId: row.modelId, kind: row.kind, providerId: row.providerId, held: row.held, priceVersion: row.priceVersion, status: 'failed_free', source: row.accountId ? 'key' : 'trial' })
        .onConflictDoNothing();
    });
    if (!row) return;
    if (status === 'failed') {
      await d.queue.add(DLQ, 'dead', { jobId: id, reason: reason.slice(0, 300) }, { jobId: id, attempts: 1, backoffMs: 0 }).catch(() => {});
      if (row.accountId) await d.webhooks.emit(row.accountId, 'job.failed', `job.failed:${id}`, { job_id: id, status: 'failed', model: row.modelId, error: reason.slice(0, 300), charged_usd: '0.000000' });
    }
  }

  /**
   * Safety net for jobs whose queue entry vanished (Redis flush, worker killed past the stall limit...):
   * anything queued/running far beyond its worst-case runtime is failed and its hold released.
   */
  async reconcile(now = new Date()): Promise<number> {
    const d = this.#s.d;
    const stale = await d.db
      .select({ id: jobs.id, timeoutMs: jobs.timeoutMs, maxAttempts: jobs.maxAttempts, updatedAt: jobs.updatedAt })
      .from(jobs)
      .where(and(inArray(jobs.status, ['queued', 'running']), lt(jobs.updatedAt, new Date(now.getTime() - 60_000))))
      .limit(500);
    let n = 0;
    for (const j of stale) {
      const budget = j.timeoutMs * j.maxAttempts + 15 * 60_000;
      if (now.getTime() - j.updatedAt.getTime() < budget) continue;
      await this.finalizeFailed(j.id, 'job lost or timed out');
      n++;
    }
    return n;
  }
}
