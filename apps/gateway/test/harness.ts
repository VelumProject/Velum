import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { AccountService, ApiKeyService, apiKeyCloseHook, type KeySettings } from '@gw/auth';
import { Hmacer, LocalKms } from '@gw/crypto';
import { modelCatalog, modelPrices, providerBalances, providerRoutes, providers } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { Ledger } from '@gw/ledger';
import { createLogger, createRegistry, Readiness } from '@gw/observability';
import { Catalog, MarginTuner } from '@gw/pricing';
import { Redactor } from '@gw/privacy';
import { AdapterRegistry, AttestationService, Ed25519AttestationVerifier, ed25519FromSeed, KeyPool } from '@gw/providers';
import { AnonCredits, blind, encodeToken, finalize, prepare } from '@gw/anon';
import { MemoryHealthStore, MemoryRateLimiter, Router } from '@gw/router';
import { MediaService, registerMediaWorkers } from '@gw/media';
import { WebhookService } from '@gw/media';
import { MemoryObjectStore, MemoryQueue } from '@gw/queue';
import { usdToMicro } from '@gw/shared';
import { createMockProvider } from '@gw/mock-provider';
import { buildGatewayApp } from '../src/app.ts';
import { gatewayMetrics } from '../src/deps.ts';
import { TrialService } from '../src/trial.ts';

export interface Captured {
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

/** Models: route upstream names select mock behaviours (see apps/mock-provider). */
const MODELS: Array<{ id: string; upstream: string | string[]; kind?: 'chat' | 'embedding' | 'image'; unitUsd?: string; free?: boolean; inUsd: string; outUsd: string; maxOutput?: number; provider?: string; sealed?: boolean }> = [
  { id: 'mock/sealed', upstream: 'chat', inUsd: '1', outUsd: '2', provider: 'mockTee', sealed: true },
  { id: 'mock/sealed-misrouted', upstream: 'chat', inUsd: '1', outUsd: '2', sealed: true }, // only a non-TEE route: must never be used
  { id: 'mock/chat', upstream: 'chat', free: true, inUsd: '1', outUsd: '2', maxOutput: 256 },
  { id: 'mock/pro', upstream: 'chat-large', inUsd: '10', outUsd: '30', maxOutput: 1000 },
  { id: 'mock/fallback', upstream: ['chat-fail-500', 'chat'], inUsd: '1', outUsd: '2' },
  { id: 'mock/broken', upstream: 'chat-fail-500', inUsd: '1', outUsd: '2' },
  { id: 'mock/bad', upstream: 'chat-fail-400', inUsd: '1', outUsd: '2' },
  { id: 'mock/over', upstream: 'chat-overbill', inUsd: '1', outUsd: '2' },
  { id: 'mock/slow', upstream: 'chat-slowstream', inUsd: '1', outUsd: '2', maxOutput: 64 },
  { id: 'mock/drop', upstream: 'chat-dropmid', inUsd: '1', outUsd: '2' },
  { id: 'mock/embed', upstream: 'embed', kind: 'embedding', inUsd: '0.1', outUsd: '0' },
  { id: 'mock/poor', upstream: 'chat', inUsd: '1', outUsd: '2', provider: 'mockPoor' },
  { id: 'mock/img', upstream: 'img', kind: 'image', free: true, inUsd: '0', outUsd: '0', unitUsd: '0.04' },
  { id: 'mock/img-fail', upstream: 'img-fail', kind: 'image', inUsd: '0', outUsd: '0', unitUsd: '0.04' },
];

export interface Harness {
  h: TestDb;
  base: string;
  ledger: Ledger;
  keys: ApiKeyService;
  captured: Captured[];
  logs: string[];
  newAccount(depositUsd: string): Promise<string>;
  newKey(accountId: string, s?: Partial<KeySettings>): Promise<string>;
  close(): Promise<void>;
  app: ReturnType<typeof buildGatewayApp>;
  health: MemoryHealthStore;
  queue: MemoryQueue;
  store: MemoryObjectStore;
  att: { mode: 'down' | 'bad_sig' | undefined };
  anon: AnonCredits;
  anonKeyId: string;
  anonTinyKeyId: string;
  paused: Set<string>;
  newAnonTokens(accountId: string, n: number, keyId?: string): Promise<string[]>;
}

export const MEASUREMENT = 'ab'.repeat(32);

export async function startHarness(opts: { trialPerDay?: number; attestMaxAgeMs?: number } = {}): Promise<Harness> {
  const captured: Captured[] = [];
  const root = ed25519FromSeed(randomBytes(32));
  const att: { mode: 'down' | 'bad_sig' | undefined } = { mode: undefined };
  const mock = createMockProvider({ onRequest: (r) => captured.push(r), attestation: { privateKey: root.privateKey, measurement: MEASUREMENT, mode: () => att.mode } });
  await new Promise<void>((r) => mock.listen({ port: 0, host: '127.0.0.1', backlog: 4096 }, () => r()));
  const mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1`;

  const h = await createTestDb();
  const hmac = new Hmacer(randomBytes(32).toString('base64'));
  const kms = new LocalKms(randomBytes(32).toString('base64'));
  const ledger = new Ledger(h.db, { closeHooks: [apiKeyCloseHook] });
  await ledger.ensureSystemAccounts();

  await h.db.insert(providers).values([
    { id: 'mockA', kind: 'mock', baseUrl: mockUrl },
    { id: 'mockB', kind: 'mock', baseUrl: mockUrl },
    { id: 'mockPoor', kind: 'mock', baseUrl: mockUrl },
    { id: 'mockTee', kind: 'tee', baseUrl: mockUrl },
  ]);
  await h.db.insert(providerBalances).values({ providerId: 'mockPoor', credits: 5n });
  for (const m of MODELS) {
    await h.db.insert(modelCatalog).values({ id: m.id, name: m.id, maker: 'mock', kind: m.kind ?? 'chat', context: 8192, maxOutput: m.maxOutput ?? 256, family: 'openai', vision: true, tools: true, freeTrial: m.free ?? false, sealed: m.sealed ?? false });
    await h.db.insert(modelPrices).values({ modelId: m.id, version: 1, inPer1m: usdToMicro(m.inUsd), outPer1m: usdToMicro(m.outUsd), unitPrice: usdToMicro(m.unitUsd ?? '0') });
    const ups = Array.isArray(m.upstream) ? m.upstream : [m.upstream];
    for (const [i, u] of ups.entries()) {
      await h.db.insert(providerRoutes).values({ modelId: m.id, providerId: m.provider ?? (i === 0 ? 'mockA' : 'mockB'), upstreamModel: u, priority: i, weight: 1, costInPer1m: usdToMicro('0.5'), costOutPer1m: usdToMicro('1') });
    }
  }

  const keys = new ApiKeyService(h.db, hmac, { prefix: 'gw' });
  const accounts = new AccountService(h.db, kms, hmac);
  const logs: string[] = [];
  const registry = createRegistry('gateway', { defaultMetrics: false });
  const limiter = new MemoryRateLimiter();
  const health = new MemoryHealthStore();
  const router = new Router(h.db, health);
  const adapters = new AdapterRegistry();
  const keyPool = new KeyPool(undefined);
  const queue = new MemoryQueue({ backoffScale: 0.001 });
  const store = new MemoryObjectStore();
  const fast = { pollMs: 5, timeoutMs: 3_000, attempts: 2, backoffMs: 50 };
  const media = new MediaService({ db: h.db, ledger, keys, kms, queue, store, router, adapters, keyPool, webhooks: new WebhookService({ db: h.db, kms, queue, brand: 'Gateway', allowPrivate: true }), kinds: { image: fast, video: fast, audio: fast } });
  registerMediaWorkers(media); // in-process ONLY in tests; production runs these in the worker service
  const attestation = new AttestationService({ verifier: new Ed25519AttestationVerifier({ roots: { 'mock-tee': root.publicKeyB64 }, measurements: [MEASUREMENT], maxAgeSec: 600 }), maxAgeMs: opts.attestMaxAgeMs ?? 60_000 });
  const anon = new AnonCredits({ db: h.db, ledger, kms });
  const paused = new Set<string>();
  const anonKeyId = await AnonCredits.createKey(h.db, kms, usdToMicro('0.10'));
  const anonTinyKeyId = await AnonCredits.createKey(h.db, kms, usdToMicro('0.001'));
  const app = buildGatewayApp({
    logger: createLogger({ service: 'gateway', level: 'info', destination: new Writable({ write: (c, _e, cb) => (logs.push(c.toString()), cb()) }) }),
    readiness: new Readiness(),
    metrics: gatewayMetrics(registry),
    brand: 'Gateway',
    db: h.db,
    ledger,
    keys,
    catalog: new Catalog(h.db),
    margins: new MarginTuner(h.db),
    router,
    adapters,
    keyPool,
    media,
    mediaSyncTimeoutMs: 5_000,
    limiter,
    redactor: new Redactor(),
    trial: new TrialService(hmac, limiter, { perTrialPerDay: opts.trialPerDay ?? 3 }),
    limits: { globalRpm: 100_000, accountRpm: 100_000 },
    attestation,
    anon,
    pauses: { isPaused: async (n: string) => paused.has(n) },
    http: { trustProxy: false, allowedOrigins: ['http://localhost:3000'], cookieSecure: false },
  });
  await app.listen({ port: 0, host: '127.0.0.1', backlog: 4096 });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  return {
    h,
    base,
    ledger,
    keys,
    captured,
    logs,
    app,
    health,
    queue,
    store,
    att,
    anon,
    anonKeyId,
    anonTinyKeyId,
    paused,
    async newAnonTokens(accountId, n, keyId = anonKeyId) {
      const k = (await anon.keys()).find((x) => x.id === keyId)!;
      const msgs = Array.from({ length: n }, () => prepare(randomBytes(32)));
      const bl = msgs.map((m) => blind(k.pub, m));
      const { signatures } = await anon.issue(accountId, keyId, bl.map((b) => b.blinded));
      return msgs.map((m, i) => encodeToken({ keyId, msg: m, sig: finalize(k.pub, m, signatures[i]!, bl[i]!.inv) }));
    },
    async newAccount(depositUsd) {
      const { id } = await accounts.findOrCreate(`0x${randomBytes(20).toString('hex')}`);
      if (depositUsd !== '0') await ledger.deposit({ accountId: id, amount: usdToMicro(depositUsd), idemKey: randomBytes(8).toString('hex') });
      return id;
    },
    async newKey(accountId, s = {}) {
      return (await keys.create(accountId, { name: 't', ...s })).key;
    },
    async close() {
      await app.close();
      mock.close();
      await h.close();
    },
  };
}

export interface SseResult {
  chunks: Array<Record<string, unknown>>;
  receipt: Record<string, unknown> | undefined;
  errors: Array<Record<string, unknown>>;
  done: boolean;
  raw: string;
}

export function parseSseText(raw: string): SseResult {
  const out: SseResult = { chunks: [], receipt: undefined, errors: [], done: false, raw };
  for (const ev of raw.split('\n\n')) {
    if (ev.startsWith(': receipt ')) out.receipt = JSON.parse(ev.slice(10));
    else if (ev === 'data: [DONE]') out.done = true;
    else if (ev.startsWith('data: ')) {
      const j = JSON.parse(ev.slice(6));
      if (j.error) out.errors.push(j.error);
      else out.chunks.push(j);
    }
  }
  return out;
}
