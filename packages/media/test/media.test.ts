import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { calls, jobs, webhookDeliveries, webhooks } from '@gw/db';
import { checkInvariants } from '@gw/ledger';
import { mockMediaBytes } from '@gw/mock-provider';
import { DLQ, MediaRunner, verifySignature, type JobOwner } from '../src/index.ts';
import { startMediaHarness, type MediaHarness } from './harness.ts';

let H: MediaHarness;
beforeAll(async () => {
  H = await startMediaHarness();
}, 120_000);
afterAll(async () => {
  await H?.close();
});

const model = async (id: string) => (await H.catalog.get(id))!;
const keyOwner = async (usd = '5') => {
  const o = await H.newOwner(usd);
  return { ...o, owner: { kind: 'key', key: o.key } as JobOwner };
};
const creates = (prompt: string) => H.mockRequests.filter((r) => r.path === '/v1/media/jobs' && r.body.prompt === prompt).length;

describe('media job lifecycle', () => {
  it('hold -> generate -> settle; encrypted at rest; downloadable exactly once; signed webhook', async () => {
    const { svc, queue, store, webhooks: wh } = H.service();
    const { accountId, owner } = await keyOwner('5');
    const { secret } = await wh.create(accountId, { url: H.webhookUrl, events: ['job.completed', 'job.failed'] });

    const prompt = 'a lighthouse at dusk';
    const created = await svc.create(owner, await model('m/img'), { model: 'm/img', prompt, n: 2 });
    expect(created).toMatchObject({ status: 'queued', held_usd: '0.080000', charged_usd: '0.000000', result: null });
    expect(await H.ledger.balance(accountId)).toEqual({ available: 5_000_000n - 80_000n, held: 80_000n });

    await queue.drain();
    const done = await svc.get(owner, created.id);
    expect(done).toMatchObject({ status: 'succeeded', progress: 100, units: 2, charged_usd: '0.080000', result: { mime: 'image/png', downloaded: false } });
    expect(await H.ledger.balance(accountId)).toEqual({ available: 5_000_000n - 80_000n, held: 0n });
    expect(queue.progress.get(created.id)!.length).toBeGreaterThan(0);

    // the stored object is ciphertext (no PNG signature, not equal to the output)
    const [stored] = [...store.objects.values()];
    const plain = mockMediaBytes(prompt);
    expect(stored!.data.includes(plain.subarray(0, 8))).toBe(false);
    // the prompt is not in Postgres
    const [row] = await H.h.db.select().from(jobs).where(eq(jobs.id, created.id));
    expect(JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(prompt);

    const first = await svc.download(owner, created.id);
    expect(first.data.equals(plain)).toBe(true);
    expect(store.objects.size).toBe(0);
    await expect(svc.download(owner, created.id)).rejects.toMatchObject({ status: 410, code: 'content_gone' });

    const [c] = await H.h.db.select().from(calls).where(eq(calls.id, created.id));
    expect(c).toMatchObject({ status: 'ok', units: 2, cost: 80_000n, kind: 'image' });

    await queue.drain();
    const hit = H.webhookHits.find((x) => x.body.includes(created.id))!;
    expect(hit).toBeDefined();
    const sig = hit.headers['x-gateway-signature'] as string;
    expect(verifySignature(secret, sig, hit.body)).toBe(true);
    expect(verifySignature('whsec_wrong', sig, hit.body)).toBe(false);
    expect(JSON.parse(hit.body)).toMatchObject({ type: 'job.completed', data: { job_id: created.id, status: 'succeeded', charged_usd: '0.080000' } });
    expect(hit.body).not.toContain(prompt);
  });

  it('retries a transient create failure and charges once', async () => {
    const { svc, queue } = H.service();
    const { accountId, owner } = await keyOwner();
    const prompt = 'flaky please';
    const j = await svc.create(owner, await model('m/img-flaky'), { model: 'm/img-flaky', prompt });
    await queue.drain();
    expect((await svc.get(owner, j.id)).status).toBe('succeeded');
    expect(creates(prompt)).toBe(2); // first answered 503, second created the job
    expect(await H.ledger.balance(accountId)).toEqual({ available: 5_000_000n - 40_000n, held: 0n });
  });

  it('worker crash after the upstream job was created resumes polling instead of paying twice', async () => {
    let crashed = false;
    const { svc, queue } = H.service({
      hooks: {
        afterCreate: (_id, attempt) => {
          if (attempt === 0 && !crashed) {
            crashed = true;
            throw new Error('SIGKILL (simulated)');
          }
        },
      },
    });
    const { owner } = await keyOwner();
    const prompt = 'resume me';
    const j = await svc.create(owner, await model('m/img-slow'), { model: 'm/img-slow', prompt });
    await queue.drain();
    expect(crashed).toBe(true);
    expect((await svc.get(owner, j.id)).status).toBe('succeeded');
    expect(creates(prompt)).toBe(1);
  });

  it('upstream that lost the job (404) is recreated on the next attempt', async () => {
    const { svc, queue } = H.service();
    const { owner } = await keyOwner();
    const j = await svc.create(owner, await model('m/img-lost'), { model: 'm/img-lost', prompt: 'lost once' });
    await queue.drain();
    expect((await svc.get(owner, j.id)).status).toBe('succeeded');
    expect(creates('lost once')).toBe(2);
  });

  it('permanent upstream failure: released, free call, dead-lettered, job.failed webhook', async () => {
    const { svc, queue, webhooks: wh } = H.service();
    const { accountId, owner } = await keyOwner();
    await wh.create(accountId, { url: H.webhookUrl, events: ['job.failed'] });
    const j = await svc.create(owner, await model('m/img-fail'), { model: 'm/img-fail', prompt: 'nope' });
    await queue.drain();
    expect(await svc.get(owner, j.id)).toMatchObject({ status: 'failed', error: 'Upstream failed: content policy', charged_usd: '0.000000' });
    expect(creates('nope')).toBe(1); // permanent: not retried
    expect(await H.ledger.balance(accountId)).toEqual({ available: 5_000_000n, held: 0n });
    expect((await H.h.db.select().from(calls).where(eq(calls.id, j.id)))[0]).toMatchObject({ status: 'failed_free', cost: 0n });
    expect(queue.state(DLQ, j.id)).toBeDefined();
    await queue.drain();
    expect(H.webhookHits.some((x) => x.body.includes(j.id) && x.body.includes('job.failed'))).toBe(true);
  });

  it('times out per attempt and finally releases the hold', async () => {
    const { svc, queue } = H.service({ kinds: { image: { timeoutMs: 80, attempts: 2, backoffMs: 10 } } });
    const { accountId, owner } = await keyOwner();
    const j = await svc.create(owner, await model('m/img-hang'), { model: 'm/img-hang', prompt: 'forever' });
    await queue.drain();
    expect(await svc.get(owner, j.id)).toMatchObject({ status: 'failed', error: 'timed out' });
    expect(creates('forever')).toBe(1); // second attempt resumed the same upstream job
    expect(await H.ledger.balance(accountId)).toEqual({ available: 5_000_000n, held: 0n });
  });

  it('cancel releases a queued job; running/finished jobs cannot be canceled', async () => {
    const { svc } = H.service({ workers: false });
    const { accountId, owner } = await keyOwner();
    const j = await svc.create(owner, await model('m/img'), { model: 'm/img', prompt: 'never mind' });
    expect((await svc.cancel(owner, j.id)).status).toBe('canceled');
    await expect(svc.cancel(owner, j.id)).rejects.toMatchObject({ status: 409 });
    expect(await H.ledger.balance(accountId)).toEqual({ available: 5_000_000n, held: 0n });
  });

  it('reconciler fails jobs whose queue entry was lost and releases their hold', async () => {
    const { svc } = H.service({ workers: false });
    const { accountId, owner } = await keyOwner();
    const j = await svc.create(owner, await model('m/video'), { model: 'm/video', prompt: 'lost in redis', duration_seconds: 3 });
    expect(j.held_usd).toBe('0.300000');
    const runner = new MediaRunner(svc);
    expect(await runner.reconcile()).toBe(0); // too recent
    await H.h.db.update(jobs).set({ updatedAt: new Date(Date.now() - 24 * 3_600_000) }).where(eq(jobs.id, j.id));
    expect(await runner.reconcile()).toBe(1);
    expect((await svc.get(owner, j.id)).status).toBe('failed');
    expect(await H.ledger.balance(accountId)).toEqual({ available: 5_000_000n, held: 0n });
  });

  it('insufficient balance -> 402 and no job row', async () => {
    const { svc } = H.service({ workers: false });
    const { owner } = await keyOwner('0.01');
    await expect(svc.create(owner, await model('m/img'), { model: 'm/img', prompt: 'x', n: 4 })).rejects.toMatchObject({ status: 402 });
  });

  it('jobs are bound to their owner (trial hash or account)', async () => {
    const { svc, queue } = H.service();
    const trial: JobOwner = { kind: 'trial', trialHash: 'trial-hash-a' };
    const other: JobOwner = { kind: 'trial', trialHash: 'trial-hash-b' };
    const promoBefore = (await H.ledger.systemBalances()).promo;
    const j = await svc.create(trial, await model('m/img'), { model: 'm/img', prompt: 'trial picture' });
    await queue.drain();
    await expect(svc.get(other, j.id)).rejects.toMatchObject({ status: 404 });
    await expect(svc.download(other, j.id)).rejects.toMatchObject({ status: 404 });
    const { owner } = await keyOwner();
    await expect(svc.get(owner, j.id)).rejects.toMatchObject({ status: 404 });
    expect((await svc.download(trial, j.id)).data.length).toBeGreaterThan(0);
    expect((await H.ledger.systemBalances()).promo).toBe(promoBefore - 40_000n); // platform paid for the trial
  });
});

describe('webhook delivery', () => {
  it('retries failing endpoints, records attempts, and test events reach only the chosen hook', async () => {
    const { webhooks: wh, queue } = H.service();
    const { accountId } = await keyOwner();
    const { view } = await wh.create(accountId, { url: H.webhookUrl, events: ['deposit.credited'] });
    H.setWebhookStatus(500);
    await wh.emit(accountId, 'deposit.credited', 'dep:1', { amount_usd: '10.000000' });
    await wh.emit(accountId, 'deposit.credited', 'dep:1', { amount_usd: '10.000000' }); // idempotent
    await queue.drain();
    H.setWebhookStatus(200);
    const [d] = await H.h.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, view.id));
    expect(d).toMatchObject({ status: 'failed', attempts: 8, lastStatusCode: 500 });
    expect((await H.h.db.select().from(webhooks).where(eq(webhooks.id, view.id)))[0]!.consecutiveFailures).toBe(1);

    await wh.test(accountId, view.id);
    await queue.drain();
    expect(H.webhookHits.some((x) => x.body.includes('webhook.test'))).toBe(true);
  });
});

describe('global', () => {
  it('ledger invariants hold after all media flows', async () => {
    expect(await checkInvariants(H.h.db)).toMatchObject({ ok: true, globalSum: 0n });
  });
});
