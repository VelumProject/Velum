import { randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountService, ApiKeyService, apiKeyCloseHook, type KeyContext } from '@gw/auth';
import { Hmacer, LocalKms } from '@gw/crypto';
import { modelCatalog, modelPrices, providerRoutes, providers } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { Ledger } from '@gw/ledger';
import { createMockProvider } from '@gw/mock-provider';
import { Catalog } from '@gw/pricing';
import { AdapterRegistry, KeyPool } from '@gw/providers';
import { MemoryObjectStore, MemoryQueue } from '@gw/queue';
import { MemoryHealthStore, Router } from '@gw/router';
import { usdToMicro } from '@gw/shared';
import { MediaService, registerMediaWorkers, WebhookService, type KindConfig, type MediaDeps } from '../src/index.ts';

export const MEDIA_MODELS: Array<[string, string, 'image' | 'video', string]> = [
  ['m/img', 'img', 'image', '0.04'],
  ['m/img-fail', 'img-fail', 'image', '0.04'],
  ['m/img-flaky', 'img-flaky', 'image', '0.04'],
  ['m/img-slow', 'img-slow', 'image', '0.04'],
  ['m/img-hang', 'img-hang', 'image', '0.04'],
  ['m/img-lost', 'img-lost', 'image', '0.04'],
  ['m/video', 'vid', 'video', '0.10'],
];

export interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

export interface MediaHarness {
  h: TestDb;
  ledger: Ledger;
  keys: ApiKeyService;
  catalog: Catalog;
  kms: LocalKms;
  mockRequests: Array<{ path: string; body: Record<string, unknown> }>;
  webhookHits: Received[];
  webhookUrl: string;
  setWebhookStatus(s: number): void;
  base: Omit<MediaDeps, 'queue' | 'webhooks' | 'store'>;
  /** Build a service with its own queue/store (workers registered unless `workers: false`). */
  service(opts?: { workers?: boolean; kinds?: Partial<Record<'image' | 'video' | 'audio', Partial<KindConfig>>>; hooks?: MediaDeps['hooks'] }): {
    svc: MediaService;
    queue: MemoryQueue;
    store: MemoryObjectStore;
    webhooks: WebhookService;
  };
  newOwner(depositUsd: string): Promise<{ accountId: string; key: KeyContext }>;
  close(): Promise<void>;
}

export async function startMediaHarness(): Promise<MediaHarness> {
  const mockRequests: MediaHarness['mockRequests'] = [];
  const mock = createMockProvider({ onRequest: (r) => mockRequests.push({ path: r.path, body: r.body }) });
  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', () => r()));
  const mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1`;

  const webhookHits: Received[] = [];
  let webhookStatus = 200;
  const receiver: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    webhookHits.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(webhookStatus).end();
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', () => r()));
  const webhookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

  const h = await createTestDb();
  const hmac = new Hmacer(randomBytes(32).toString('base64'));
  const kms = new LocalKms(randomBytes(32).toString('base64'));
  const ledger = new Ledger(h.db, { closeHooks: [apiKeyCloseHook] });
  await ledger.ensureSystemAccounts();
  await h.db.insert(providers).values({ id: 'mockA', kind: 'mock', baseUrl: mockUrl });
  for (const [id, upstream, kind, price] of MEDIA_MODELS) {
    await h.db.insert(modelCatalog).values({ id, name: id, maker: 'mock', kind, context: 0, freeTrial: id === 'm/img' });
    await h.db.insert(modelPrices).values({ modelId: id, version: 1, inPer1m: 0n, outPer1m: 0n, unitPrice: usdToMicro(price) });
    await h.db.insert(providerRoutes).values({ modelId: id, providerId: 'mockA', upstreamModel: upstream });
  }
  const keys = new ApiKeyService(h.db, hmac, { prefix: 'gw' });
  const accounts = new AccountService(h.db, kms, hmac);
  const base: MediaHarness['base'] = {
    db: h.db,
    ledger,
    keys,
    kms,
    router: new Router(h.db, new MemoryHealthStore()),
    adapters: new AdapterRegistry(),
    keyPool: new KeyPool(undefined),
  };
  const fast = { pollMs: 5, timeoutMs: 3_000, attempts: 3, backoffMs: 100 };

  return {
    h,
    ledger,
    keys,
    catalog: new Catalog(h.db),
    kms,
    mockRequests,
    webhookHits,
    webhookUrl,
    base,
    setWebhookStatus: (s) => (webhookStatus = s),
    service(opts = {}) {
      const queue = new MemoryQueue({ backoffScale: 0.001 });
      const store = new MemoryObjectStore();
      const webhooks = new WebhookService({ db: h.db, kms, queue, brand: 'Gateway', allowPrivate: true });
      const svc = new MediaService({
        ...base,
        queue,
        store,
        webhooks,
        kinds: { image: { ...fast, ...opts.kinds?.image }, video: { ...fast, ...opts.kinds?.video }, audio: fast },
        ...(opts.hooks ? { hooks: opts.hooks } : {}),
      });
      if (opts.workers !== false) registerMediaWorkers(svc);
      return { svc, queue, store, webhooks };
    },
    async newOwner(depositUsd) {
      const { id } = await accounts.findOrCreate(`0x${randomBytes(20).toString('hex')}`);
      if (depositUsd !== '0') await ledger.deposit({ accountId: id, amount: usdToMicro(depositUsd), idemKey: randomBytes(8).toString('hex') });
      const { key } = await keys.create(id, { name: 'media' });
      return { accountId: id, key: await keys.authenticate(key, { ip: '127.0.0.1' }) };
    },
    async close() {
      mock.close();
      receiver.close();
      await h.close();
    },
  };
}
