import { z } from 'zod';
import { Queue, Worker } from 'bullmq';
import { ApiKeyService, apiKeyCloseHook } from '@gw/auth';
import { createKms, Hmacer } from '@gw/crypto';
import { createPgDb } from '@gw/db';
import { Ledger } from '@gw/ledger';
import { MediaService, registerMediaWorkers, WebhookService } from '@gw/media';
import { createRuntime } from '@gw/observability';
import { AdapterRegistry, KeyPool } from '@gw/providers';
import { BullQueue, S3ObjectStore } from '@gw/queue';
import { MemoryHealthStore, Router } from '@gw/router';
import { commonEnv, dbEnv, loadEnv, redisEnv, redisOptions, s3Env, secretsEnv } from '@gw/shared';
import { ledgerMetrics, runLedgerInvariants, runReleaseExpiredHolds } from './jobs/ledger-invariants.ts';
import { JOBS, QUEUES } from './queues.ts';
import { RetentionPurger, retentionMetrics, startHeartbeat } from '@gw/transparency';

const env = loadEnv(
  commonEnv.extend(dbEnv.shape).extend(redisEnv.shape).extend(secretsEnv.shape).extend(s3Env.shape).extend({
    PROVIDER_KEYS: z.string().optional(),
    MEDIA_CONCURRENCY: z.coerce.number().int().positive().default(4),
    RETENTION_CALLS_DAYS: z.coerce.number().int().min(1).max(30).default(30),
    RETENTION_SESSIONS_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  }),
);

const rt = await createRuntime({ service: 'worker', env });
const db = createPgDb(env.DATABASE_URL, { applicationName: 'gw-worker' });
// The close hook keeps api_keys.reserved/spent correct when the worker settles/releases key-scoped holds.
const ledger = new Ledger(db.db, {
  closeHooks: [apiKeyCloseHook],
  onEvent: (e) => rt.logger.warn({ holdId: e.holdId, overage: e.overage.toString() }, 'hold overage'),
});
const metrics = ledgerMetrics(rt.registry);
const kms = createKms(env);
const hmac = new Hmacer(env.HMAC_PEPPER);
const queue = new BullQueue(redisOptions(env.REDIS_URL));
const store = new S3ObjectStore({ endpoint: env.S3_ENDPOINT, region: env.S3_REGION, bucket: env.S3_BUCKET, accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY, sse: env.S3_SSE });
const media = new MediaService({
  db: db.db,
  ledger,
  keys: new ApiKeyService(db.db, hmac, { prefix: env.API_KEY_PREFIX }),
  kms,
  queue,
  store,
  // Media routing health is per-worker; chat routing health lives in the gateway's Redis store.
  router: new Router(db.db, new MemoryHealthStore()),
  adapters: new AdapterRegistry(),
  keyPool: new KeyPool(env.PROVIDER_KEYS),
  webhooks: new WebhookService({ db: db.db, kms, queue, brand: env.BRAND_NAME }),
  log: (msg, data) => rt.logger.warn(data, msg),
});
const runner = registerMediaWorkers(media, { concurrency: env.MEDIA_CONCURRENCY });
const purger = new RetentionPurger(db.db, {
  store,
  metrics: retentionMetrics(rt.registry),
  policy: { calls: env.RETENTION_CALLS_DAYS, sessions: env.RETENTION_SESSIONS_DAYS },
});

const maintenance = new Worker(
  QUEUES.maintenance,
  async (job) => {
    switch (job.name) {
      case JOBS.ledgerInvariants:
        return { ok: (await runLedgerInvariants({ db: db.db, logger: rt.logger, metrics })).ok };
      case JOBS.releaseExpiredHolds:
        return { released: await runReleaseExpiredHolds({ ledger, logger: rt.logger, metrics }) };
      case JOBS.retentionPurge: {
        const r = await purger.run();
        rt.logger.info({ purged: r }, 'retention purge');
        return r;
      }
      case JOBS.mediaReconcile: {
        const n = await runner.reconcile();
        if (n) rt.logger.warn({ failed: n }, 'reconciled lost media jobs');
        return { failed: n };
      }
      default:
        throw new Error(`unknown job ${job.name}`);
    }
  },
  { connection: { ...redisOptions(env.REDIS_URL), maxRetriesPerRequest: null }, concurrency: 1 },
);
maintenance.on('failed', (job, err) => rt.logger.error({ err, job: job?.name }, 'job failed'));

const probe = new Queue(QUEUES.maintenance, { connection: redisOptions(env.REDIS_URL) });
rt.readiness.add('postgres', db.ping).add('redis', async () => {
  await probe.getJobCounts('waiting');
});
rt.readiness.add('object-store', () => store.ping());
rt.onShutdown(() => db.close());
rt.onShutdown(() => probe.close());
rt.onShutdown(() => maintenance.close());
rt.onShutdown(() => queue.close());
rt.onShutdown(startHeartbeat(db.db, { service: 'worker', buildSha: env.BUILD_SHA, imageDigest: env.IMAGE_DIGEST, readiness: rt.readiness }));
await rt.start();
rt.logger.info('worker started');
