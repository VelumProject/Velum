import { z } from 'zod';
import { Queue } from 'bullmq';
import { createRuntime } from '@gw/observability';
import { commonEnv, loadEnv, redisEnv, redisOptions } from '@gw/shared';
import { JOBS, QUEUES } from '@gw/worker/queues';

/**
 * The scheduler only ENQUEUES; all work (and anything touching money) runs in the worker via BullMQ.
 * Job schedulers are upserted, so running several scheduler replicas is safe (no duplicate schedules).
 */
const env = loadEnv(
  commonEnv.extend(redisEnv.shape).extend({
    LEDGER_INVARIANT_EVERY_MS: z.coerce.number().int().min(10_000).default(300_000),
    EXPIRED_HOLDS_EVERY_MS: z.coerce.number().int().min(5_000).default(60_000),
    SWEEP_EVERY_MS: z.coerce.number().int().min(30_000).default(300_000),
    RETENTION_EVERY_MS: z.coerce.number().int().min(60_000).default(3_600_000),
    KEEPER_EVERY_MS: z.coerce.number().int().min(10_000).default(60_000),
  }),
);

const rt = await createRuntime({ service: 'scheduler', env });
const maintenance = new Queue(QUEUES.maintenance, {
  connection: redisOptions(env.REDIS_URL),
  defaultJobOptions: { removeOnComplete: 100, removeOnFail: 1000, attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
});

await maintenance.upsertJobScheduler(JOBS.ledgerInvariants, { every: env.LEDGER_INVARIANT_EVERY_MS }, { name: JOBS.ledgerInvariants });
await maintenance.upsertJobScheduler(JOBS.releaseExpiredHolds, { every: env.EXPIRED_HOLDS_EVERY_MS }, { name: JOBS.releaseExpiredHolds });
await maintenance.upsertJobScheduler(JOBS.mediaReconcile, { every: 5 * 60_000 }, { name: JOBS.mediaReconcile });
await maintenance.upsertJobScheduler(JOBS.retentionPurge, { every: env.RETENTION_EVERY_MS }, { name: JOBS.retentionPurge });
// Sweeps run in the isolated sweeper service (the only holder of a signer).
const sweeperQueue = new Queue('sweeper', { connection: redisOptions(env.REDIS_URL), defaultJobOptions: { removeOnComplete: 100, removeOnFail: 1000 } });
await sweeperQueue.upsertJobScheduler('sweep-all', { every: env.SWEEP_EVERY_MS }, { name: 'sweep-all' });
rt.onShutdown(() => sweeperQueue.close());
// Token economy (revenue split, holder epochs, billing commitments, buyback/burn) runs in the keeper service.
// Every step is keyed by epoch/run, so the tick can be frequent: it only does work when an epoch has closed.
const keeperQueue = new Queue('keeper', { connection: redisOptions(env.REDIS_URL), defaultJobOptions: { removeOnComplete: 100, removeOnFail: 1000 } });
await keeperQueue.upsertJobScheduler('keeper-tick', { every: env.KEEPER_EVERY_MS }, { name: 'keeper-tick' });
rt.onShutdown(() => keeperQueue.close());

rt.readiness.add('redis', async () => {
  await maintenance.getJobCounts('waiting');
});
rt.onShutdown(() => maintenance.close());
await rt.start();
rt.logger.info({ invariantsEveryMs: env.LEDGER_INVARIANT_EVERY_MS }, 'schedules registered');
