import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { BullQueue, MemoryObjectStore, MemoryQueue, PermanentError, S3ObjectStore, type JobQueue, type ObjectStore } from '../src/index.ts';

/**
 * Production drivers against real services (Testcontainers / CI): BullMQ on Redis, S3 on an S3-compatible
 * server. Each driver must satisfy the same contract the in-memory test drivers implement.
 */
const redisUrl = process.env.TEST_REDIS_URL;
const s3 = process.env.TEST_S3_ENDPOINT;
const toClose: Array<{ close(): Promise<void> }> = [];
afterAll(async () => {
  for (const q of toClose) await q.close();
});

const queues: Array<[string, () => JobQueue & { drain?: () => Promise<void> }]> = [['memory', () => new MemoryQueue({ backoffScale: 0.01 })]];
if (redisUrl) {
  const u = new URL(redisUrl);
  queues.push([
    'bullmq',
    () => {
      const q = new BullQueue({ host: u.hostname, port: Number(u.port || 6379) });
      toClose.push(q);
      return q;
    },
  ]);
}

const until = async (cond: () => boolean, ms = 15_000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe.each(queues)('JobQueue contract (%s)', (_name, make) => {
  it('dedupes by jobId, retries, reports the final failure once; PermanentError skips retries', async () => {
    const q = make();
    const qn = `q${randomBytes(4).toString('hex')}`;
    const runs: Record<string, number> = {};
    const failed: string[] = [];
    q.process<{ mode: string }>(qn, async (j) => {
      runs[j.id] = (runs[j.id] ?? 0) + 1;
      if (j.data.mode === 'fail') throw new Error('boom');
      if (j.data.mode === 'perm') throw new PermanentError('nope');
    }, { concurrency: 2 });
    q.onFailed(qn, (j) => {
      failed.push(j.id);
    });
    await q.add(qn, 'n', { mode: 'ok' }, { jobId: 'ok1', attempts: 1, backoffMs: 10 });
    await q.add(qn, 'n', { mode: 'ok' }, { jobId: 'ok1', attempts: 1, backoffMs: 10 });
    await q.add(qn, 'n', { mode: 'fail' }, { jobId: 'f1', attempts: 3, backoffMs: 10 });
    await q.add(qn, 'n', { mode: 'perm' }, { jobId: 'p1', attempts: 5, backoffMs: 10 });
    if (q.drain) await q.drain();
    await until(() => failed.length >= 2);
    expect(runs.ok1).toBe(1);
    expect(runs.f1).toBe(3);
    expect(runs.p1).toBe(1);
    expect(failed.sort()).toEqual(['f1', 'p1']);
  });
});

const stores: Array<[string, () => ObjectStore]> = [['memory', () => new MemoryObjectStore()]];
if (s3) {
  stores.push(['s3', () => new S3ObjectStore({ endpoint: s3, region: 'us-east-1', bucket: process.env.TEST_S3_BUCKET ?? 'media', accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? 'gwdev', secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? 'gwdev-s3-secret', sse: 'none' })]);
}

describe.each(stores)('ObjectStore contract (%s)', (_name, make) => {
  it('put / get / delete; missing keys read as undefined', async () => {
    const st = make();
    const key = `media/${randomBytes(6).toString('hex')}`;
    const data = randomBytes(1024);
    await st.put(key, data, 'application/octet-stream');
    expect((await st.get(key))!.equals(data)).toBe(true);
    await st.delete(key);
    expect(await st.get(key)).toBeUndefined();
    // a fresh S3 server (SeaweedFS in CI) allocates its first volume on the first write, which can take several seconds
  }, 60_000);
});
