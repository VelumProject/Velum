import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { loadDeploymentFile } from '@gw/chain';
import { accounts, assets, chains, modelCatalog } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { Hmacer, LocalKms, openString } from '@gw/crypto';
import { checkInvariants, Ledger } from '@gw/ledger';
import { DEMO_ADDRESS, seed } from '../src/seed.ts';

let h: TestDb;
beforeAll(async () => {
  h = await createTestDb();
}, 120_000);
afterAll(async () => {
  await h?.close();
});

it('wires deployment registries into chains and tracked assets', async () => {
  const kms = new LocalKms(randomBytes(32).toString('base64'));
  const hmac = new Hmacer(randomBytes(32).toString('base64'));
  const d = loadDeploymentFile(fileURLToPath(new URL('../../../contracts/deployments/31337.json', import.meta.url)));
  await seed(h.db, { kms, hmac, mockProviderUrl: 'http://mock:8090/v1', chainRpc: { a: 'http://a:8545', b: 'http://b:8545' }, demo: false, deployments: [d] });
  const [c] = await h.db.select().from(chains).where(eq(chains.chainId, 31337));
  expect((c!.contracts as { forwarderFactory: string }).forwarderFactory).toBe(d.forwarderFactory);
  const tracked = await h.db.select().from(assets).where(eq(assets.chainId, 31337));
  expect(tracked.map((a) => a.address).sort()).toEqual([d.stable.toLowerCase(), d.token.toLowerCase()].sort());
});

it('is idempotent and stores addresses encrypted + HMACed only', async () => {
  const kms = new LocalKms(randomBytes(32).toString('base64'));
  const hmac = new Hmacer(randomBytes(32).toString('base64'));
  const opts = { kms, hmac, mockProviderUrl: 'http://mock:8090/v1', chainRpc: { a: 'http://a:8545', b: 'http://b:8545' } };
  const a = await seed(h.db, opts);
  const b = await seed(h.db, opts);
  expect(b.demoAccountId).toBe(a.demoAccountId);

  const ledger = new Ledger(h.db);
  expect(await ledger.balance(a.demoAccountId!)).toEqual({ available: 25_000_000n, held: 0n });
  expect((await checkInvariants(h.db)).ok).toBe(true);
  const models = await h.db.select().from(modelCatalog);
  expect(models).toHaveLength(8);
  expect(models.filter((m) => m.enabled)).toHaveLength(5); // real upstreams stay disabled until keys are configured

  const [acc] = await h.db.select().from(accounts);
  expect(JSON.stringify(acc).toLowerCase()).not.toContain(DEMO_ADDRESS.toLowerCase().slice(2));
  expect(await openString(kms, acc!.addrEnc, 'accounts.addr_enc')).toBe(DEMO_ADDRESS.toLowerCase());
  expect(acc!.addrHmac).toBe(hmac.address(DEMO_ADDRESS));
});

it('production profile seeds no mock models, providers, local chains or demo account', async () => {
  const p = await createTestDb();
  try {
    const kms = new LocalKms(randomBytes(32).toString('base64'));
    const hmac = new Hmacer(randomBytes(32).toString('base64'));
    const opts = {
      kms,
      hmac,
      mockProviderUrl: 'http://mock:8090/v1',
      chainRpc: { a: 'http://a:8545', b: 'http://b:8545' },
      profile: 'production' as const,
      chains: [{ chainId: 4242, name: 'Real Chain', rpcUrls: ['https://rpc.example'], confirmations: 5, blockTimeMs: 250 }],
    };
    const r = await seed(p.db, opts);
    expect(r.demoAccountId).toBeUndefined();
    expect((await p.db.select().from(chains)).map((c) => c.chainId)).toEqual([4242]);
    let models = await p.db.select().from(modelCatalog);
    expect(models.some((m) => m.id.startsWith('mock'))).toBe(false);
    expect(models.filter((m) => m.enabled)).toHaveLength(0); // no keys yet
    expect(await p.db.select().from(accounts)).toHaveLength(0);

    await seed(p.db, { ...opts, keyedProviders: ['anthropic'] });
    models = await p.db.select().from(modelCatalog);
    expect(models.filter((m) => m.enabled).map((m) => m.maker)).toEqual(['anthropic', 'anthropic', 'anthropic']);
    expect((await checkInvariants(p.db)).ok).toBe(true);

    // self-hosted model: registered as the free-trial model, enabled once 'local' is keyed
    const localLlm = { baseUrl: 'http://127.0.0.1:11434/v1', upstreamModel: 'qwen2.5:1.5b', id: 'qwen/qwen2.5-1.5b-instruct', name: 'Qwen2.5 1.5B', maker: 'qwen', context: 4096, maxOutput: 1024 };
    await seed(p.db, { ...opts, localLlm });
    let [q] = await p.db.select().from(modelCatalog).where(eq(modelCatalog.id, localLlm.id));
    expect(q).toMatchObject({ enabled: false, freeTrial: true });
    await seed(p.db, { ...opts, localLlm, keyedProviders: ['local', 'anthropic'] });
    [q] = await p.db.select().from(modelCatalog).where(eq(modelCatalog.id, localLlm.id));
    expect(q).toMatchObject({ enabled: true, freeTrial: true });
  } finally {
    await p.close();
  }
}, 120_000);
