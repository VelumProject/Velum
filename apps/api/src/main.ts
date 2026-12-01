import { z } from 'zod';
import { AccountService, AdminService, ApiKeyService, apiKeyCloseHook, RedisNonceStore, SessionService, SiweVerifier } from '@gw/auth';
import { ChainRegistry } from '@gw/chain';
import { createKms, Hmacer } from '@gw/crypto';
import { createPgDb } from '@gw/db';
import { Ledger } from '@gw/ledger';
import { WebhookService } from '@gw/media';
import { AnonCredits } from '@gw/anon';
import { BillingCommitter, HolderEpochs } from '@gw/economy';
import { PauseSwitches, StatusService, startHeartbeat } from '@gw/transparency';
import { RedisRateLimiter } from '@gw/router';
import { Redis } from 'ioredis';
import { PromoService } from './services/promo.ts';
import { DepositAddressService, RpcWalletReputation } from '@gw/onchain';
import { BullQueue } from '@gw/queue';
import { createRuntime } from '@gw/observability';
import { trustProxyEnv, commonEnv, dbEnv, loadEnv, redisEnv, redisOptions, secretsEnv } from '@gw/shared';
import { buildApiApp } from './app.ts';

const env = loadEnv(
  commonEnv.extend(dbEnv.shape).extend(redisEnv.shape).extend(secretsEnv.shape).extend({
    API_PORT: z.coerce.number().int().default(8081),
    /** Expected SIWE `domain`, e.g. "app.example.com" or "localhost:3000". */
    SIWE_DOMAIN: z.string().min(1),
    /** Comma-separated origins allowed for SIWE `uri` and for state-changing requests. */
    APP_ORIGINS: z.string().transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean)).pipe(z.array(z.url()).min(1)),
    COOKIE_SECURE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    TRUST_PROXY: trustProxyEnv,
    /** Optional admin sign-in with username + password (TOTP still required). Hash from hashAdminPassword. */
    ADMIN_PASSWORD_USER: z.string().min(1).max(64).default('admin'),
    ADMIN_PASSWORD_HASH: z.string().startsWith('scrypt$').optional(),
    ADMIN_PASSWORD_ROLE: z.enum(['owner', 'operator', 'viewer']).default('owner'),
    /** 'false' lets the password alone sign in (no TOTP). Weaker; only when the operator asks for it. */
    ADMIN_PASSWORD_TOTP: z.enum(['true', 'false']).default('true'),
  }),
);

const rt = await createRuntime({ service: 'api', env });
const db = createPgDb(env.DATABASE_URL, { applicationName: 'gw-api' });
const kms = createKms(env);
const hmac = new Hmacer(env.HMAC_PEPPER);
const nonces = new RedisNonceStore(env.REDIS_URL);
const chains = await ChainRegistry.fromDb(db.db);
const ledger = new Ledger(db.db, { closeHooks: [apiKeyCloseHook] });
const queue = new BullQueue(redisOptions(env.REDIS_URL));
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });
const accounts = new AccountService(db.db, kms, hmac);
const admin = new AdminService(db.db, kms, hmac, { issuer: `${env.BRAND_NAME} Admin` });
if (env.ADMIN_PASSWORD_HASH) {
  await admin.configurePasswordLogin({
    username: env.ADMIN_PASSWORD_USER,
    passwordHash: env.ADMIN_PASSWORD_HASH,
    role: env.ADMIN_PASSWORD_ROLE,
    requireTotp: env.ADMIN_PASSWORD_TOTP === 'true',
  });
}

const app = buildApiApp({
  logger: rt.logger,
  readiness: rt.readiness,
  buildSha: env.BUILD_SHA,
  db: db.db,
  ledger,
  siwe: new SiweVerifier({ chains, nonces, config: { domain: env.SIWE_DOMAIN, allowedOrigins: env.APP_ORIGINS } }),
  accounts,
  sessions: new SessionService(db.db, hmac),
  keys: new ApiKeyService(db.db, hmac, { prefix: env.API_KEY_PREFIX }),
  admin,
  webhooks: new WebhookService({ db: db.db, kms, queue, brand: env.BRAND_NAME }),
  depositAddresses: new DepositAddressService(db.db, chains, hmac),
  // proofs only read the DB + registry; the keeper (the only holder of COMMITTER_ROLE) builds and commits roots
  receipts: new BillingCommitter({ db: db.db, hmac, chains, cfg: { homeChainId: 0, graceMs: 0 } }),
  status: new StatusService(db.db, { buildSha: env.BUILD_SHA, imageDigest: env.IMAGE_DIGEST }),
  anon: new AnonCredits({ db: db.db, ledger, kms }),
  promo: new PromoService({ db: db.db, ledger, hmac, accounts, reputation: new RpcWalletReputation(chains) }),
  rewards: new HolderEpochs({ db: db.db, ledger, kms, chains }),
  limiter: new RedisRateLimiter(redis),
  ipHash: (ip) => hmac.hex('ip', ip, new Date().toISOString().slice(0, 10)),
  pauses: new PauseSwitches(db.db),
  brand: env.BRAND_NAME,
  http: { allowedOrigins: env.APP_ORIGINS, cookieSecure: env.COOKIE_SECURE, trustProxy: env.TRUST_PROXY },
});

rt.readiness.add('postgres', db.ping).add('redis', () => nonces.ping());
rt.onShutdown(() => db.close());
rt.onShutdown(() => nonces.close());
rt.onShutdown(() => queue.close());
rt.onShutdown(async () => {
  await redis.quit();
});
rt.onShutdown(() => app.close());

rt.onShutdown(startHeartbeat(db.db, { service: 'api', buildSha: env.BUILD_SHA, imageDigest: env.IMAGE_DIGEST, readiness: rt.readiness }));
await rt.start();
await app.listen({ port: env.API_PORT, host: '0.0.0.0' });
