import { PauseSwitches, startHeartbeat } from '@gw/transparency';
import { z } from 'zod';
import { Worker } from 'bullmq';
import { ChainRegistry } from '@gw/chain';
import { createKms, Hmacer } from '@gw/crypto';
import { createPgDb } from '@gw/db';
import { BillingCommitter, BuybackKeeper, economyConfigFromEnv, economyEnv, HolderEpochs, keeperTick, RevenueSplitter } from '@gw/economy';
import { Ledger } from '@gw/ledger';
import { createRuntime } from '@gw/observability';
import { LocalKeySigner, PriceService } from '@gw/onchain';
import { commonEnv, dbEnv, loadEnv, redisEnv, redisOptions, secretsEnv } from '@gw/shared';

/**
 * Token-economy keeper. Holds the KEEPER signer, whose on-chain roles are POSTER (credit roots), COMMITTER
 * (billing roots), KEEPER (burner) and BUYBACK (capped treasury -> burner funding). None of them can move user
 * deposits (that is the separate sweeper's SWEEPER_ROLE, and even that only to the immutable treasury).
 * Work arrives as the `keeper-tick` repeatable job (scheduler), never from an in-process timer.
 */
const hex = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const env = loadEnv(
  commonEnv.extend(dbEnv.shape).extend(redisEnv.shape).extend(secretsEnv.shape).extend(economyEnv.shape).extend({
    KEEPER_SIGNER: z.enum(['local']).default('local'), // 'kms' / 'hsm' adapters implement TxSignerProvider
    KEEPER_PRIVATE_KEY: hex,
  }),
);
const rt = await createRuntime({ service: 'keeper', env });
const db = createPgDb(env.DATABASE_URL, { max: 4, applicationName: 'gw-keeper' });
const kms = createKms(env);
const hmac = new Hmacer(env.HMAC_PEPPER);
const chains = await ChainRegistry.fromDb(db.db);
const ledger = new Ledger(db.db);
const cfg = economyConfigFromEnv(env);
const signer = new LocalKeySigner(env.KEEPER_PRIVATE_KEY as `0x${string}`);
const log = (level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown>) => rt.logger[level](data, msg);
// No off-chain token feed is configured yet: the holder USD minimum then falls back to the token minimum.
const prices = new PriceService();

const parts = {
  db: db.db,
  splitter: new RevenueSplitter(db.db, ledger, cfg),
  holders: new HolderEpochs({ db: db.db, ledger, kms, chains, cfg, prices, signer, log }),
  billing: new BillingCommitter({ db: db.db, hmac, chains, cfg, signer, log }),
  buyback: new BuybackKeeper({ db: db.db, ledger, chains, cfg, signer, log }),
  homeChainId: cfg.homeChainId,
  pauses: new PauseSwitches(db.db),
  log,
};

const worker = new Worker(
  'keeper',
  async () => {
    const r = await keeperTick(parts);
    if (r.hourly.length || r.daily.length || r.runs.length || r.relayed) {
      rt.logger.info({ hourly: r.hourly, daily: r.daily, relayed: r.relayed, runs: r.runs.map((x) => ({ id: x.runId, kind: x.kind, status: x.status })) }, 'keeper tick');
    }
    return { hourly: r.hourly.length, daily: r.daily.length, runs: r.runs.length, relayed: r.relayed };
  },
  { connection: { ...redisOptions(env.REDIS_URL), maxRetriesPerRequest: null }, concurrency: 1 },
);
worker.on('failed', (job, err) => rt.logger.error({ err, job: job?.name }, 'keeper tick failed'));

rt.readiness.add('postgres', db.ping);
rt.onShutdown(() => worker.close());
rt.onShutdown(() => db.close());
rt.onShutdown(startHeartbeat(db.db, { service: 'keeper', buildSha: env.BUILD_SHA, imageDigest: env.IMAGE_DIGEST, readiness: rt.readiness }));
await rt.start();
rt.logger.info({ homeChainId: cfg.homeChainId, split: cfg.split, tokenPaymentRoute: cfg.tokenPaymentRoute }, 'keeper ready');
