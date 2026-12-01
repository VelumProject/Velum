import { z } from 'zod';
import { Redis } from 'ioredis';
import { ApiKeyService, apiKeyCloseHook } from '@gw/auth';
import { createKms, Hmacer } from '@gw/crypto';
import { createPgDb } from '@gw/db';
import { Ledger } from '@gw/ledger';
import { MediaService, WebhookService } from '@gw/media';
import { createRuntime } from '@gw/observability';
import { Catalog, MarginTuner } from '@gw/pricing';
import { Redactor } from '@gw/privacy';
import { AdapterRegistry, AttestationService, Ed25519AttestationVerifier, KeyPool } from '@gw/providers';
import { AnonCredits, RedisNullifierCache } from '@gw/anon';
import { PauseSwitches, startHeartbeat } from '@gw/transparency';
import { BullQueue, S3ObjectStore } from '@gw/queue';
import { RedisHealthStore, RedisRateLimiter, Router } from '@gw/router';
import { commonEnv, dbEnv, loadEnv, redisEnv, redisOptions, s3Env, secretsEnv, trustProxyEnv } from '@gw/shared';
import { buildGatewayApp } from './app.ts';
import { gatewayMetrics } from './deps.ts';
import { TrialService } from './trial.ts';

const int = (d: number) => z.coerce.number().int().positive().default(d);
const env = loadEnv(
  commonEnv.extend(dbEnv.shape).extend(redisEnv.shape).extend(secretsEnv.shape).extend(s3Env.shape).extend({
    MEDIA_SYNC_TIMEOUT_MS: int(60_000),
    GATEWAY_PORT: z.coerce.number().int().default(8080),
    TRUST_PROXY: trustProxyEnv,
    APP_ORIGINS: z.string().default('').transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean)),
    COOKIE_SECURE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    /** JSON map providerId -> [keys]. Secret; never logged. */
    PROVIDER_KEYS: z.string().optional(),
    GLOBAL_RPM: int(6_000),
    ACCOUNT_RPM: int(600),
    TRIAL_PER_DAY: int(20),
    TRIAL_PER_IP_DAY: int(40),
    TRIAL_PER_SUBNET_DAY: int(150),
    TRIAL_GLOBAL_DAY: int(5_000),
    TRIAL_MAX_OUTPUT: int(512),
    /** JSON {platform: base64 SPKI of its attestation root}. Without it sealed models are refused. */
    ATTESTATION_ROOTS: z.string().optional(),
    /** Comma-separated allow-list of enclave measurements (hex). */
    SEALED_MEASUREMENTS: z.string().default(''),
    ATTESTATION_MAX_AGE_S: int(300),
    ANON_CREDITS: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  }),
);

const rt = await createRuntime({ service: 'gateway', env });
const db = createPgDb(env.DATABASE_URL, { applicationName: 'gw-gateway' });
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });
const hmac = new Hmacer(env.HMAC_PEPPER);
const limiter = new RedisRateLimiter(redis);
const metrics = gatewayMetrics(rt.registry);

const ledger = new Ledger(db.db, { closeHooks: [apiKeyCloseHook] });
const keys = new ApiKeyService(db.db, hmac, { prefix: env.API_KEY_PREFIX });
const router = new Router(db.db, new RedisHealthStore(redis));
const adapters = new AdapterRegistry();
const keyPool = new KeyPool(env.PROVIDER_KEYS);
const kms = createKms(env);
// Producer side only: the gateway enqueues media jobs, the worker service processes them.
const queue = new BullQueue(redisOptions(env.REDIS_URL));
const store = new S3ObjectStore({ endpoint: env.S3_ENDPOINT, region: env.S3_REGION, bucket: env.S3_BUCKET, accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY, sse: env.S3_SSE });
const media = new MediaService({
  db: db.db,
  ledger,
  keys,
  kms,
  queue,
  store,
  router,
  adapters,
  keyPool,
  webhooks: new WebhookService({ db: db.db, kms, queue, brand: env.BRAND_NAME }),
});

const app = buildGatewayApp({
  logger: rt.logger,
  readiness: rt.readiness,
  metrics,
  brand: env.BRAND_NAME,
  db: db.db,
  ledger,
  keys,
  catalog: new Catalog(db.db),
  margins: new MarginTuner(db.db),
  router,
  adapters,
  keyPool,
  media,
  mediaSyncTimeoutMs: env.MEDIA_SYNC_TIMEOUT_MS,
  limiter,
  redactor: new Redactor(),
  trial: new TrialService(hmac, limiter, {
    perTrialPerDay: env.TRIAL_PER_DAY,
    perIpPerDay: env.TRIAL_PER_IP_DAY,
    perSubnetPerDay: env.TRIAL_PER_SUBNET_DAY,
    globalPerDay: env.TRIAL_GLOBAL_DAY,
    maxOutputTokens: env.TRIAL_MAX_OUTPUT,
  }),
  limits: { globalRpm: env.GLOBAL_RPM, accountRpm: env.ACCOUNT_RPM },
  pauses: new PauseSwitches(db.db),
  ...(env.ATTESTATION_ROOTS
    ? {
        attestation: new AttestationService({
          verifier: new Ed25519AttestationVerifier({ roots: JSON.parse(env.ATTESTATION_ROOTS) as Record<string, string>, measurements: env.SEALED_MEASUREMENTS.split(',').map((s) => s.trim()).filter(Boolean), maxAgeSec: env.ATTESTATION_MAX_AGE_S }),
          maxAgeMs: env.ATTESTATION_MAX_AGE_S * 1000,
        }),
      }
    : {}),
  ...(env.ANON_CREDITS ? { anon: new AnonCredits({ db: db.db, ledger, kms, nullifiers: new RedisNullifierCache(redis) }) } : {}),
  http: { trustProxy: env.TRUST_PROXY, allowedOrigins: env.APP_ORIGINS, cookieSecure: env.COOKIE_SECURE },
});

rt.readiness.add('postgres', db.ping).add('redis', async () => {
  await redis.ping();
});
rt.readiness.add('object-store', () => store.ping());
rt.onShutdown(() => app.close());
rt.onShutdown(() => queue.close());
rt.onShutdown(() => db.close());
rt.onShutdown(async () => {
  await redis.quit();
});

rt.onShutdown(startHeartbeat(db.db, { service: 'gateway', buildSha: env.BUILD_SHA, imageDigest: env.IMAGE_DIGEST, readiness: rt.readiness }));
await rt.start();
// streams are long-lived: accept connection bursts (the kernel caps this at somaxconn)
await app.listen({ port: env.GATEWAY_PORT, host: '0.0.0.0', backlog: 4096 });
