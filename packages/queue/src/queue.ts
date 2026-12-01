import { Queue, UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';

/** One run of a job. `attemptsMade` counts previous runs (0 on the first). */
export interface QueueJob<T = unknown> {
  id: string;
  name: string;
  data: T;
  attemptsMade: number;
  maxAttempts: number;
  updateProgress(p: number): Promise<void>;
}

export type Handler<T = unknown> = (job: QueueJob<T>) => Promise<unknown>;

export interface AddOptions {
  /** Natural id: adding the same id twice is a no-op while the first is pending (idempotent enqueue). */
  jobId: string;
  attempts: number;
  /** Base delay for exponential backoff between attempts. */
  backoffMs: number;
  delayMs?: number;
}

/** Throw this to fail a job immediately without further retries. */
export class PermanentError extends Error {
  override name = 'PermanentError';
}

export interface JobQueue {
  add<T>(queue: string, name: string, data: T, opts: AddOptions): Promise<void>;
  process<T>(queue: string, handler: Handler<T>, opts?: { concurrency?: number }): void;
  /** Called once per job that exhausted its attempts (or threw PermanentError). */
  onFailed(queue: string, fn: (job: QueueJob, err: Error) => Promise<void> | void): void;
  close(): Promise<void>;
}

/**
 * Production driver. Jobs survive process crashes in Redis; a worker that dies mid-job loses its lock and
 * BullMQ's stalled-job checker hands the job to another worker (processors must be idempotent/resumable).
 */
export class BullQueue implements JobQueue {
  readonly #conn: ConnectionOptions;
  readonly #queues = new Map<string, Queue>();
  readonly #workers: Worker[] = [];
  readonly #failed = new Map<string, Array<(job: QueueJob, err: Error) => Promise<void> | void>>();

  constructor(connection: ConnectionOptions) {
    this.#conn = connection;
  }

  #queue(name: string): Queue {
    let q = this.#queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.#conn });
      this.#queues.set(name, q);
    }
    return q;
  }

  async add<T>(queue: string, name: string, data: T, opts: AddOptions): Promise<void> {
    await this.#queue(queue).add(name, data, {
      jobId: opts.jobId,
      attempts: opts.attempts,
      backoff: { type: 'exponential', delay: opts.backoffMs },
      ...(opts.delayMs ? { delay: opts.delayMs } : {}),
      // Payloads may hold (encrypted) prompts: never keep them around after the job ends.
      removeOnComplete: true,
      removeOnFail: true,
    });
  }

  process<T>(queue: string, handler: Handler<T>, opts: { concurrency?: number } = {}): void {
    const w = new Worker(
      queue,
      async (job) => {
        const qj: QueueJob<T> = {
          id: String(job.id),
          name: job.name,
          data: job.data as T,
          attemptsMade: job.attemptsMade,
          maxAttempts: job.opts.attempts ?? 1,
          updateProgress: (p) => job.updateProgress(p),
        };
        try {
          return await handler(qj);
        } catch (e) {
          if (e instanceof PermanentError) throw new UnrecoverableError(e.message);
          throw e;
        }
      },
      { connection: { ...this.#conn, maxRetriesPerRequest: null } as ConnectionOptions, concurrency: opts.concurrency ?? 4, lockDuration: 60_000, maxStalledCount: 2 },
    );
    w.on('failed', (job, err) => {
      if (!job) return;
      const final = err instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
      if (!final) return;
      const qj: QueueJob = { id: String(job.id), name: job.name, data: job.data, attemptsMade: job.attemptsMade, maxAttempts: job.opts.attempts ?? 1, updateProgress: async () => {} };
      for (const fn of this.#failed.get(queue) ?? []) void fn(qj, err);
    });
    this.#workers.push(w);
  }

  onFailed(queue: string, fn: (job: QueueJob, err: Error) => Promise<void> | void): void {
    const list = this.#failed.get(queue) ?? [];
    list.push(fn);
    this.#failed.set(queue, list);
  }

  async ping(): Promise<void> {
    await this.#queue('maintenance').getJobCounts('waiting');
  }

  async close(): Promise<void> {
    await Promise.all(this.#workers.map((w) => w.close()));
    await Promise.all([...this.#queues.values()].map((q) => q.close()));
  }
}

interface Entry {
  queue: string;
  name: string;
  data: unknown;
  opts: AddOptions;
  attemptsMade: number;
  state: 'waiting' | 'active' | 'done' | 'failed';
}

/**
 * In-process driver with the same semantics (idempotent ids, attempts, exponential backoff, PermanentError,
 * final-failure hooks). FOR TESTS AND LOCAL TOOLS ONLY: production must use BullQueue so money-holding work
 * never lives only in process memory.
 */
export class MemoryQueue implements JobQueue {
  readonly #jobs = new Map<string, Entry>();
  readonly #handlers = new Map<string, Handler>();
  readonly #failed = new Map<string, Array<(job: QueueJob, err: Error) => Promise<void> | void>>();
  readonly #pending = new Set<Promise<void>>();
  readonly #timers = new Set<NodeJS.Timeout>();
  readonly progress = new Map<string, number[]>();
  #closed = false;
  /** Scale backoff in tests. */
  backoffScale: number;

  constructor(opts: { backoffScale?: number } = {}) {
    this.backoffScale = opts.backoffScale ?? 0.01;
  }

  async add<T>(queue: string, name: string, data: T, opts: AddOptions): Promise<void> {
    const k = `${queue}:${opts.jobId}`;
    const ex = this.#jobs.get(k);
    if (ex && (ex.state === 'waiting' || ex.state === 'active')) return;
    const e: Entry = { queue, name, data, opts, attemptsMade: 0, state: 'waiting' };
    this.#jobs.set(k, e);
    this.#schedule(e, opts.delayMs ?? 0);
  }

  process<T>(queue: string, handler: Handler<T>): void {
    this.#handlers.set(queue, handler as Handler);
    for (const e of this.#jobs.values()) if (e.queue === queue && e.state === 'waiting') this.#schedule(e, 0);
  }

  onFailed(queue: string, fn: (job: QueueJob, err: Error) => Promise<void> | void): void {
    const list = this.#failed.get(queue) ?? [];
    list.push(fn);
    this.#failed.set(queue, list);
  }

  #schedule(e: Entry, delay: number) {
    if (this.#closed) return;
    const t = setTimeout(() => {
      this.#timers.delete(t);
      const p = this.#run(e).finally(() => this.#pending.delete(p));
      this.#pending.add(p);
    }, delay);
    this.#timers.add(t);
  }

  async #run(e: Entry): Promise<void> {
    const h = this.#handlers.get(e.queue);
    if (!h || e.state !== 'waiting' || this.#closed) return;
    e.state = 'active';
    const qj: QueueJob = {
      id: e.opts.jobId,
      name: e.name,
      data: e.data,
      attemptsMade: e.attemptsMade,
      maxAttempts: e.opts.attempts,
      updateProgress: async (p) => {
        const l = this.progress.get(e.opts.jobId) ?? [];
        l.push(p);
        this.progress.set(e.opts.jobId, l);
      },
    };
    try {
      await h(qj);
      e.state = 'done';
    } catch (err) {
      e.attemptsMade++;
      const permanent = err instanceof PermanentError;
      if (!permanent && e.attemptsMade < e.opts.attempts) {
        e.state = 'waiting';
        this.#schedule(e, Math.round(e.opts.backoffMs * 2 ** (e.attemptsMade - 1) * this.backoffScale));
        return;
      }
      e.state = 'failed';
      for (const fn of this.#failed.get(e.queue) ?? []) await fn({ ...qj, attemptsMade: e.attemptsMade }, err as Error);
    }
  }

  /** Test helper: resolves once no job is running or scheduled. */
  async drain(timeoutMs = 20_000): Promise<void> {
    const t0 = Date.now();
    while (this.#pending.size || this.#timers.size) {
      if (Date.now() - t0 > timeoutMs) throw new Error('MemoryQueue.drain timeout');
      await Promise.race([...this.#pending, new Promise((r) => setTimeout(r, 5))]);
    }
  }

  state(queue: string, jobId: string): Entry['state'] | undefined {
    return this.#jobs.get(`${queue}:${jobId}`)?.state;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    await Promise.allSettled([...this.#pending]);
  }
}
