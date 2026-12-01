import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts, billingCommitments, calls, chains, jobs, modelCatalog, opsRuns, providerRoutes, providers, sessions, webhookDeliveries, webhooks } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { createRegistry, Readiness } from '@gw/observability';
import { MemoryObjectStore } from '@gw/queue';
import { beat, RetentionPurger, retentionMetrics, StatusService, volumeBucket } from '../src/index.ts';

let h: TestDb;
let acct: string;
const NOW = new Date('2026-11-30T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

const call = (createdAt: Date, over: Partial<typeof calls.$inferInsert> = {}) => ({
  id: randomUUID(),
  accountId: acct,
  modelId: 'm/chat',
  kind: 'chat' as const,
  providerId: 'p1',
  priceVersion: 1,
  status: 'ok' as const,
  source: 'key' as const,
  createdAt,
  ...over,
});
const job = (createdAt: Date, over: Partial<typeof jobs.$inferInsert> = {}) => ({
  id: randomUUID(),
  callId: randomUUID(),
  modelId: 'm/img',
  kind: 'image' as const,
  status: 'succeeded' as const,
  unitsRequested: 1,
  unitPrice: 1n,
  priceVersion: 1,
  timeoutMs: 1000,
  maxAttempts: 1,
  createdAt,
  finishedAt: createdAt,
  ...over,
});

beforeAll(async () => {
  h = await createTestDb();
  const [a] = await h.db.insert(accounts).values({ addrHmac: 'h', addrEnc: 'e' }).returning();
  acct = a!.id;
  await h.db.insert(modelCatalog).values([
    { id: 'm/chat', name: 'c', maker: 'x', kind: 'chat', context: 1 },
    { id: 'm/quiet', name: 'q', maker: 'x', kind: 'chat', context: 1, sealed: true },
  ]);
  await h.db.insert(providers).values([{ id: 'p1', kind: 'mock', baseUrl: 'http://p1' }, { id: 'p2', kind: 'mock', baseUrl: 'http://p2', enabled: false }]);
  await h.db.insert(providerRoutes).values({ modelId: 'm/chat', providerId: 'p1', upstreamModel: 'c' });
}, 120_000);
afterAll(async () => {
  await h?.close();
});

describe('retention purge', () => {
  it('deletes exactly what is past its window, records the run, and never purges uncommitted billing days', async () => {
    const store = new MemoryObjectStore();
    await store.put('media/old', Buffer.from('x'), 'application/octet-stream');
    await store.put('media/new', Buffer.from('y'), 'application/octet-stream');
    await h.db.insert(calls).values([call(ago(45)), call(ago(31)), call(ago(29)), call(ago(2))]);
    await h.db.insert(sessions).values([
      { accountId: acct, tokenHash: 't1', chainId: 1, deviceLabel: 'd', ipHmac: 'i', uaHmac: 'u', expiresAt: ago(10) }, // ended long ago
      { accountId: acct, tokenHash: 't2', chainId: 1, deviceLabel: 'd', ipHmac: 'i', uaHmac: 'u', expiresAt: ago(2) }, // ended recently: kept
      { accountId: acct, tokenHash: 't3', chainId: 1, deviceLabel: 'd', ipHmac: 'i', uaHmac: 'u', expiresAt: ago(-5) }, // live
    ]);
    await h.db.insert(jobs).values([
      job(ago(3), { trialHash: 'th' }), // trial job, 3 days old: purged (1 day)
      job(ago(0.1), { trialHash: 'th2' }), // fresh trial job: kept
      job(ago(40), { accountId: acct }), // account job past 30 days: purged
      job(ago(2), { accountId: acct, objectKey: 'media/old', encKey: 'k' }), // never downloaded: object purged
      job(ago(0.2), { accountId: acct, objectKey: 'media/new', encKey: 'k' }),
    ]);
    const [wh] = await h.db.insert(webhooks).values({ accountId: acct, url: 'https://x', secretEnc: 's', events: ['job.completed'] }).returning();
    await h.db.insert(webhookDeliveries).values([
      { webhookId: wh!.id, eventId: 'e1', event: 'job.completed', payload: {}, createdAt: ago(60) },
      { webhookId: wh!.id, eventId: 'e2', event: 'job.completed', payload: {}, createdAt: ago(3) },
    ]);
    // billing commitments exist but only up to 35 days ago: calls after that must survive until committed
    await h.db.insert(billingCommitments).values({ epoch: BigInt(Math.floor(ago(35).getTime() / 86_400_000)), chainId: 1, totalCalls: 0, totalUsdMicro: 0n, status: 'empty' });

    const registry = createRegistry('t', { defaultMetrics: false });
    const purger = new RetentionPurger(h.db, { store, metrics: retentionMetrics(registry), batch: 2 });
    const r1 = await purger.run(NOW);
    expect(r1).toMatchObject({ calls: 1, sessions: 1, trial_jobs: 1, jobs: 1, job_objects: 1, webhook_deliveries: 1 });
    expect((await h.db.select().from(calls)).length).toBe(3); // the 31-day-old call waits for its billing day
    expect(store.objects.has('media/old')).toBe(false);
    expect(store.objects.has('media/new')).toBe(true);

    await h.db.insert(billingCommitments).values({ epoch: BigInt(Math.floor(NOW.getTime() / 86_400_000)) - 1n, chainId: 1, totalCalls: 0, totalUsdMicro: 0n, status: 'empty' });
    const r2 = await purger.run(NOW);
    expect(r2.calls).toBe(1);
    expect((await h.db.select().from(calls)).map((c) => Math.round((NOW.getTime() - c.createdAt.getTime()) / 86_400_000)).sort()).toEqual([2, 29]);
    expect(await purger.run(NOW)).toMatchObject({ calls: 0, sessions: 0, jobs: 0 }); // idempotent

    const [run] = await h.db.select().from(opsRuns).where(eq(opsRuns.name, 'retention-purge'));
    expect(run).toMatchObject({ ok: true });
    const metrics = await registry.metrics();
    expect(metrics).toMatch(/retention_purge_runs_total\{[^}]*result="ok"[^}]*\} 3/);
    expect(metrics).toMatch(/retention_purged_rows_total\{[^}]*table="calls"[^}]*\} 2/);
  });
});

describe('public status', () => {
  it('reports build, contracts, service health, success rates, providers and retention evidence; never balances', async () => {
    await h.db.insert(chains).values({ chainId: 31337, name: 'Local', rpcUrls: ['http://secret-rpc:8545'], confirmations: 1, blockTimeMs: 1000, contracts: { chainId: 31337, token: '0xabc', treasury: '0xdef', deployedAt: 1, startBlock: 2 } });
    await h.db.insert(calls).values([
      ...Array.from({ length: 18 }, () => call(new Date(NOW.getTime() - 3_600_000 * 2))),
      call(new Date(NOW.getTime() - 60_000), { status: 'upstream_error' }),
      call(new Date(NOW.getTime() - 60_000), { status: 'client_aborted' }),
    ]);
    const ready = new Readiness().add('postgres', async () => {});
    await beat(h.db, { service: 'gateway', buildSha: 'abc123', imageDigest: `sha256:${'a'.repeat(64)}`, readiness: ready, instance: 'i1', startedAt: NOW }, new Date(NOW.getTime() - 5_000));
    await beat(h.db, { service: 'worker', buildSha: 'abc123', readiness: new Readiness().add('redis', async () => Promise.reject(new Error('down'))), instance: 'w1', startedAt: NOW }, new Date(NOW.getTime() - 5_000));
    await beat(h.db, { service: 'indexer', buildSha: 'old999', readiness: ready, instance: 'x1', startedAt: NOW }, new Date(NOW.getTime() - 5 * 60_000)); // stale

    const s = (await new StatusService(h.db, { buildSha: 'abc123', imageDigest: `sha256:${'a'.repeat(64)}` }).get(NOW)) as Record<string, any>;
    expect(s.build).toEqual({ git_sha: 'abc123', image_digest: `sha256:${'a'.repeat(64)}` });
    expect(s.contracts).toEqual([{ chain_id: 31337, name: 'Local', addresses: { token: '0xabc', treasury: '0xdef' } }]);
    const svc = Object.fromEntries(s.services.map((x: any) => [x.service, x]));
    expect(svc.gateway).toMatchObject({ healthy: true, matches_build: true, image_digests: [`sha256:${'a'.repeat(64)}`] });
    expect(svc.worker).toMatchObject({ healthy: false });
    expect(svc.indexer).toMatchObject({ healthy: false, matches_build: false });
    const chat = s.models.find((m: any) => m.id === 'm/chat');
    // last 24h: 18 ok, 1 upstream error (client aborts are not failures)
    expect(chat).toMatchObject({ calls_24h: '10-99', success_rate_24h: 0.9474 });
    expect(s.models.find((m: any) => m.id === 'm/quiet')).toMatchObject({ calls_24h: '0', success_rate_24h: null, sealed: true });
    expect(s.providers).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'p1', available: true }), expect.objectContaining({ id: 'p2', available: false })]));
    expect(s.retention.prompts_and_completions_stored).toBe(false);
    expect(s.retention.all_within_policy).toBe(true);
    expect(s.retention.last_purge).toMatchObject({ ok: true });
    const text = JSON.stringify(s);
    for (const forbidden of ['"credits"', 'balance', 'secret-rpc', acct]) expect(text).not.toContain(forbidden); // provider balances never leak
    expect(s.pause_switches.gateway).toEqual({ paused: false, reason: null, since: null });
  });

  it('flags data older than policy and buckets volumes', async () => {
    await h.db.insert(calls).values(call(ago(40)));
    const s = (await new StatusService(h.db, { buildSha: 'abc123', cacheMs: 0 }).get(NOW)) as Record<string, any>;
    expect(s.retention.all_within_policy).toBe(false);
    expect(s.retention.tables.find((t: any) => t.table === 'calls')).toMatchObject({ within_policy: false, retention_days: 30 });
    expect([0, 1, 9, 10, 99, 100, 5000].map(volumeBucket)).toEqual(['0', '1-9', '1-9', '10-99', '10-99', '100-999', '1000+']);
  });
});
