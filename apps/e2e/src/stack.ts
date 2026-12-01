import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { AdminService, ApiKeyService, apiKeyCloseHook, MemoryNonceStore, SessionService, SiweVerifier } from '@gw/auth';
import { BillingCommitter, HolderEpochs, RevenueSplitter, type EconomyConfig } from '@gw/economy';
import { Ledger } from '@gw/ledger';
import { MediaService, registerMediaWorkers, WebhookService } from '@gw/media';
import { createMockProvider } from '@gw/mock-provider';
import { createLogger, createRegistry, Readiness } from '@gw/observability';
import { ChainIndexer, DepositAddressService, LocalKeySigner, PriceService, RpcWalletReputation } from '@gw/onchain';
import { AnonCredits } from '@gw/anon';
import { KEY0, startStack, type Stack } from '@gw/onchain/testing';
import { Catalog, MarginTuner } from '@gw/pricing';
import { Redactor } from '@gw/privacy';
import { AdapterRegistry, AttestationService, Ed25519AttestationVerifier, ed25519FromSeed, KeyPool } from '@gw/providers';
import { MemoryObjectStore, MemoryQueue } from '@gw/queue';
import { MemoryHealthStore, MemoryRateLimiter, Router } from '@gw/router';
import { seed } from '@gw/seed';
import { usdToMicro } from '@gw/shared';
import { beat, PauseSwitches, startHeartbeat, StatusService } from '@gw/transparency';
import { buildApiApp } from '@gw/api/src/app.ts';
import { buildGatewayApp } from '@gw/gateway/src/app.ts';
import { gatewayMetrics } from '@gw/gateway/src/deps.ts';
import { TrialService } from '@gw/gateway/src/trial.ts';
import { PromoService } from '@gw/api/src/services/promo.ts';

/** Public DEV values (local chain only): Anvil account #1 is the bootstrap admin; a fixed mock-TEE root. */
export const DEV_ADMIN_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
export const DEV_ADMIN_ADDRESS = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const DEV_TEE_SEED = 'b68ddb65fdad847236eccf0382e8f7dfcd2a4c4625c4684b0dda604f5a439dcb';
const DEV_TEE_MEASUREMENT = 'fa4f107825f7322fa47d1375e09657bac083bb6e02e9242178e502b10cf23c6d';

export interface LocalStack {
  S: Stack;
  apiUrl: string;
  gatewayUrl: string;
  ledger: Ledger;
  indexer: ChainIndexer;
  queue: MemoryQueue;
  store: MemoryObjectStore;
  holders: HolderEpochs;
  billing: BillingCommitter;
  splitter: RevenueSplitter;
  close(): Promise<void>;
}

/**
 * Every service in one process on local infrastructure (Anvil + PGlite + mock provider + in-memory queue).
 * Used by the end-to-end test and by `pnpm dev:stack` (the backend for the web app in development).
 * NOT a production topology: there each service runs alone with Postgres / Redis / S3.
 */
export async function startLocalStack(o: { apiPort?: number; gatewayPort?: number; origin?: string; domain?: string; brand?: string; logLevel?: string } = {}): Promise<LocalStack> {
  const origin = o.origin ?? 'http://localhost:3000';
  const domain = o.domain ?? 'localhost:3000';
  const brand = o.brand ?? 'Gateway';
  const S = await startStack();
  // the mock provider doubles as a mock TEE host so sealed models are routable (dev attestation root)
  const tee = ed25519FromSeed(Buffer.from(DEV_TEE_SEED, 'hex'));
  const mock = createMockProvider({ attestation: { privateKey: tee.privateKey, measurement: DEV_TEE_MEASUREMENT } });
  await new Promise<void>((r) => mock.listen({ port: 0, host: '127.0.0.1', backlog: 4096 }, () => r()));
  const mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1`;
  const logger = createLogger({ service: 'dev', level: o.logLevel ?? 'silent', destination: new Writable({ write: (_c, _e, cb) => cb() }) });
  const closers: Array<() => Promise<unknown> | unknown> = [() => S.close(), () => mock.close()];

  const db = S.h.db;
  await seed(db, { kms: S.kms, hmac: S.hmac, mockProviderUrl: mockUrl, chainRpc: { a: S.url, b: 'http://127.0.0.1:9' }, demo: false, deployments: [S.d], admins: [{ address: DEV_ADMIN_ADDRESS, role: 'owner' }] });
  const ledger = new Ledger(db, { closeHooks: [apiKeyCloseHook] });
  const keys = new ApiKeyService(db, S.hmac, { prefix: 'gw' });
  const cfg: EconomyConfig = {
    homeChainId: 31337,
    split: { provider: 5000, treasury: 2500, buyback: 1250, holder: 1250 },
    graceMs: 0,
    holder: { maxPoolUsdMicro: usdToMicro('1000'), minWeightRaw: 1n, minWeightUsdMicro: 0n, autoClaimMaxUsdMicro: 0n, relayBatch: 50 },
    buyback: { thresholdUsdMicro: usdToMicro('1000'), maxPerRunUsdMicro: usdToMicro('1'), slippageBps: 100 },
    tokenPaymentRoute: 'treasury',
  };
  const signer = new LocalKeySigner(KEY0);
  const holders = new HolderEpochs({ db, ledger, kms: S.kms, chains: S.registry, cfg, signer });
  const billing = new BillingCommitter({ db, hmac: S.hmac, chains: S.registry, cfg, signer });
  const splitter = new RevenueSplitter(db, ledger, cfg);
  const indexer = new ChainIndexer({ db, ledger, hmac: S.hmac, chains: S.registry, prices: new PriceService(), holder: 'local' }, 31337);

  const queue = new MemoryQueue({ backoffScale: 0.001 });
  const store = new MemoryObjectStore();
  const router = new Router(db, new MemoryHealthStore());
  const adapters = new AdapterRegistry();
  const keyPool = new KeyPool(undefined);
  const webhooks = new WebhookService({ db, kms: S.kms, queue, brand });
  const media = new MediaService({ db, ledger, keys, kms: S.kms, queue, store, router, adapters, keyPool, webhooks, kinds: { image: { pollMs: 5, timeoutMs: 5_000, attempts: 2, backoffMs: 20 } } });
  registerMediaWorkers(media);
  const limiter = new MemoryRateLimiter();
  const pauses = new PauseSwitches(db);
  const anon = new AnonCredits({ db, ledger, kms: S.kms });
  const gateway = buildGatewayApp({
    logger,
    readiness: new Readiness(),
    metrics: gatewayMetrics(createRegistry('gateway', { defaultMetrics: false })),
    brand,
    db,
    ledger,
    keys,
    catalog: new Catalog(db),
    margins: new MarginTuner(db),
    router,
    adapters,
    keyPool,
    media,
    mediaSyncTimeoutMs: 10_000,
    limiter,
    redactor: new Redactor(),
    trial: new TrialService(S.hmac, limiter),
    limits: { globalRpm: 100_000, accountRpm: 100_000 },
    pauses,
    anon,
    attestation: new AttestationService({ verifier: new Ed25519AttestationVerifier({ roots: { 'mock-tee': tee.publicKeyB64 }, measurements: [DEV_TEE_MEASUREMENT], maxAgeSec: 600 }), maxAgeMs: 120_000 }),
    http: { trustProxy: false, allowedOrigins: [origin], cookieSecure: false },
  });
  const apiReady = new Readiness().add('postgres', async () => {});
  const api = buildApiApp({
    logger,
    readiness: apiReady,
    buildSha: 'local-dev',
    db,
    ledger,
    siwe: new SiweVerifier({ chains: S.registry, nonces: new MemoryNonceStore(), config: { domain, allowedOrigins: [origin] } }),
    accounts: S.accounts,
    sessions: new SessionService(db, S.hmac),
    keys,
    admin: new AdminService(db, S.kms, S.hmac),
    webhooks,
    depositAddresses: new DepositAddressService(db, S.registry, S.hmac),
    receipts: billing,
    rewards: holders,
    status: new StatusService(db, { buildSha: 'local-dev', cacheMs: 2_000 }),
    pauses,
    anon,
    promo: new PromoService({ db, ledger, hmac: S.hmac, accounts: S.accounts, reputation: new RpcWalletReputation(S.registry) }),
    limiter,
    ipHash: (ip) => S.hmac.hex('ip', ip, new Date().toISOString().slice(0, 10)),
    brand,
    http: { allowedOrigins: [origin], cookieSecure: false, trustProxy: false },
  });
  await gateway.listen({ port: o.gatewayPort ?? 0, host: '127.0.0.1', backlog: 4096 });
  await api.listen({ port: o.apiPort ?? 0, host: '127.0.0.1' });
  closers.unshift(() => gateway.close(), () => api.close());
  // the services share this process; each still reports its own heartbeat like in production
  for (const service of ['api', 'gateway', 'indexer', 'worker']) {
    await beat(db, { service, buildSha: 'local-dev', readiness: apiReady, instance: 'local', startedAt: new Date() });
    closers.unshift(startHeartbeat(db, { service, buildSha: 'local-dev', readiness: apiReady, instance: 'local' }, 10_000));
  }

  return {
    S,
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    gatewayUrl: `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`,
    ledger,
    indexer,
    queue,
    store,
    holders,
    billing,
    splitter,
    close: async () => {
      for (const c of closers) await Promise.resolve(c()).catch(() => {});
    },
  };
}
