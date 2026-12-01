import { PauseSwitches, startHeartbeat } from '@gw/transparency';
import { hostname } from 'node:os';
import { z } from 'zod';
import { apiKeyCloseHook } from '@gw/auth';
import { ChainRegistry } from '@gw/chain';
import { createKms, Hmacer } from '@gw/crypto';
import { createPgDb } from '@gw/db';
import { Ledger } from '@gw/ledger';
import { WebhookService } from '@gw/media';
import { Counter, createRuntime, Gauge } from '@gw/observability';
import { ChainIndexer, chainsWithContracts, PriceService } from '@gw/onchain';
import { BullQueue } from '@gw/queue';
import { commonEnv, dbEnv, loadEnv, redisEnv, redisOptions, secretsEnv } from '@gw/shared';

/**
 * Chain indexer service: one follow loop per enabled chain that has a deployment registry. A per-chain DB lease
 * guarantees a single writer even if several replicas run. Crediting is idempotent, so a crash mid-step is safe.
 */
const env = loadEnv(
  commonEnv.extend(dbEnv.shape).extend(redisEnv.shape).extend(secretsEnv.shape).extend({
    INDEXER_MIN_POLL_MS: z.coerce.number().int().min(200).default(1_000),
  }),
);
const rt = await createRuntime({ service: 'indexer', env });
const db = createPgDb(env.DATABASE_URL, { max: 6, applicationName: 'gw-indexer' });
const hmac = new Hmacer(env.HMAC_PEPPER);
const kms = createKms(env);
const queue = new BullQueue(redisOptions(env.REDIS_URL));
const registry = await ChainRegistry.fromDb(db.db);
// Non-stable assets need an on-chain TWAP + off-chain quote (wired per chain in Phase 7); until then they go to review.
const prices = new PriceService();
const holder = `${hostname()}-${process.pid}`;

const head = new Gauge({ name: 'indexer_head_block', help: 'chain head seen', labelNames: ['chain'], registers: [rt.registry] });
const cursor = new Gauge({ name: 'indexer_cursor_block', help: 'last indexed block', labelNames: ['chain'], registers: [rt.registry] });
const credited = new Counter({ name: 'indexer_deposits_credited_total', help: 'deposits credited', labelNames: ['chain'], registers: [rt.registry] });
const reviewed = new Counter({ name: 'indexer_deposits_review_total', help: 'deposits sent to manual review', labelNames: ['chain'], registers: [rt.registry] });
const reorgs = new Counter({ name: 'indexer_reorgs_total', help: 'reorgs handled', labelNames: ['chain'], registers: [rt.registry] });
const errors = new Counter({ name: 'indexer_errors_total', help: 'failed steps', labelNames: ['chain'], registers: [rt.registry] });

const pauses = new PauseSwitches(db.db);
let stopping = false;
const loops: Promise<void>[] = [];
for (const chainId of await chainsWithContracts(db.db)) {
  const indexer = new ChainIndexer(
    {
      db: db.db,
      ledger: new Ledger(db.db, { closeHooks: [apiKeyCloseHook] }),
      hmac,
      chains: registry,
      prices,
      webhooks: new WebhookService({ db: db.db, kms, queue, brand: env.BRAND_NAME }),
      holder,
      pauses,
      log: (level, msg, data) => rt.logger[level](data, msg),
    },
    chainId,
  );
  const label = { chain: String(chainId) };
  loops.push(
    (async () => {
      while (!stopping) {
        let wait = env.INDEXER_MIN_POLL_MS;
        try {
          const r = await indexer.step();
          if (r.head !== undefined) head.set(label, Number(r.head)); // lint-allow-number (metric)
          if (r.to !== undefined) cursor.set(label, Number(r.to)); // lint-allow-number (metric)
          credited.inc(label, r.credited);
          reviewed.inc(label, r.reviewed);
          if (r.reorgDepth !== undefined) reorgs.inc(label);
          // catching up: go again immediately; at the tip: wait about a block
          if (r.to === undefined || r.head === r.to) wait = Math.max(env.INDEXER_MIN_POLL_MS, 1_000);
          else wait = 0;
        } catch (err) {
          errors.inc(label);
          rt.logger.error({ err, chainId }, 'indexer step failed');
          wait = 5_000;
        }
        await new Promise((r) => setTimeout(r, wait));
      }
      await indexer.releaseLease().catch(() => {});
    })(),
  );
  rt.logger.info({ chainId }, 'indexing chain');
}

rt.readiness.add('postgres', db.ping);
rt.onShutdown(async () => {
  stopping = true;
  await Promise.allSettled(loops);
});
rt.onShutdown(() => queue.close());
rt.onShutdown(() => db.close());
rt.onShutdown(startHeartbeat(db.db, { service: 'indexer', buildSha: env.BUILD_SHA, imageDigest: env.IMAGE_DIGEST, readiness: rt.readiness }));
await rt.start();
