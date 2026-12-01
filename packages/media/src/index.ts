export * from './jobs.ts';
export * from './webhooks.ts';
import { DLQ, MediaRunner, mediaQueue, type MediaService } from './jobs.ts';
import { WEBHOOK_QUEUE } from './webhooks.ts';

/** Register every queue processor this package owns (used by the worker service). */
export function registerMediaWorkers(svc: MediaService, opts: { concurrency?: number } = {}): MediaRunner {
  const runner = new MediaRunner(svc);
  for (const kind of ['image', 'video', 'audio'] as const) {
    svc.d.queue.process<{ jobId: string; payload: string }>(mediaQueue(kind), (job) => runner.process(job), opts);
    // Belt and braces: if the queue gives up on a job for any reason we didn't handle, release it.
    svc.d.queue.onFailed(mediaQueue(kind), (job) => runner.finalizeFailed((job.data as { jobId: string }).jobId, 'failed'));
  }
  svc.d.queue.process<{ deliveryId: string }>(WEBHOOK_QUEUE, (job) => svc.d.webhooks.deliver(job.data.deliveryId, { made: job.attemptsMade, max: job.maxAttempts }));
  // DLQ entries are inspected by operators (metadata only); nothing consumes them automatically.
  void DLQ;
  return runner;
}
