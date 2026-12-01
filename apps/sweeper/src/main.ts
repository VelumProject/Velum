import { PauseSwitches, startHeartbeat } from '@gw/transparency';
import { z } from 'zod';
import { Worker } from 'bullmq';
import { ChainRegistry } from '@gw/chain';
import { createPgDb } from '@gw/db';
import { createRuntime } from '@gw/observability';
import { chainsWithContracts, LocalKeySigner, Sweeper } from '@gw/onchain';
import { commonEnv, dbEnv, loadEnv, redisEnv, redisOptions } from '@gw/shared';

/**
 * The ONLY service holding a transaction signer. It can trigger `sweepMany` on the forwarder factory, whose
 * destination is the immutable treasury: compromise of this key cannot redirect user funds.
 * Runs on the `sweeper` queue (scheduled every 5 min by the scheduler), never as an in-process timer.
 */
const hex = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const env = loadEnv(
  commonEnv.extend(dbEnv.shape).extend(redisEnv.shape).extend({
    SWEEPER_SIGNER: z.enum(['local']).default('local'), // 'kms' / 'hsm' adapters implement TxSignerProvider
    SWEEPER_PRIVATE_KEY: hex,
    GAS_FUNDER_PRIVATE_KEY: hex.optional(),
    SWEEP_DRY_RUN: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
    SWEEP_MIN_USD: z.coerce.number().nonnegative().default(5),
    SWEEP_BATCH: z.coerce.number().int().min(1).max(200).default(50),
  }),
);
const rt = await createRuntime({ service: 'sweeper', env });
const db = createPgDb(env.DATABASE_URL, { max: 2, applicationName: 'gw-sweeper' });
const registry = await ChainRegistry.fromDb(db.db);
const minUsdMicro = BigInt(Math.round(env.SWEEP_MIN_USD * 1_000_000)); // lint-allow-number (config, not money math)
const sweeper = new Sweeper({
  pauses: new PauseSwitches(db.db),
  db: db.db,
  chains: registry,
  signer: new LocalKeySigner(env.SWEEPER_PRIVATE_KEY as `0x${string}`),
  ...(env.GAS_FUNDER_PRIVATE_KEY ? { gasFunder: new LocalKeySigner(env.GAS_FUNDER_PRIVATE_KEY as `0x${string}`) } : {}),
  dryRun: env.SWEEP_DRY_RUN,
  batchSize: env.SWEEP_BATCH,
  // only stablecoins have a cheap static threshold; other assets sweep when their deposit was credited
  minSweepRaw: (a) => (a.kind === 'stable' ? (minUsdMicro * 10n ** BigInt(a.decimals)) / 1_000_000n : 0n),
  log: (level, msg, data) => rt.logger[level](data, msg),
});

const worker = new Worker(
  'sweeper',
  async () => {
    const results: Record<number, number> = {};
    for (const chainId of await chainsWithContracts(db.db)) {
      const r = await sweeper.run(chainId);
      results[chainId] = r.length;
      if (r.length) rt.logger.info({ chainId, sweeps: r.map((x) => ({ id: x.sweepId, status: x.status, forwarders: x.forwarders.length })) }, 'sweep run');
    }
    return results;
  },
  { connection: { ...redisOptions(env.REDIS_URL), maxRetriesPerRequest: null }, concurrency: 1 },
);
worker.on('failed', (job, err) => rt.logger.error({ err, job: job?.name }, 'sweep job failed'));

rt.readiness.add('postgres', db.ping);
rt.onShutdown(() => worker.close());
rt.onShutdown(() => db.close());
rt.onShutdown(startHeartbeat(db.db, { service: 'sweeper', buildSha: env.BUILD_SHA, imageDigest: env.IMAGE_DIGEST, readiness: rt.readiness }));
await rt.start();
rt.logger.info({ dryRun: env.SWEEP_DRY_RUN }, 'sweeper ready');
