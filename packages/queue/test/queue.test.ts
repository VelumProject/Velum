import { describe, expect, it } from 'vitest';
import { MemoryObjectStore, MemoryQueue, PermanentError } from '../src/index.ts';

describe('MemoryQueue (test driver mirrors BullMQ semantics)', () => {
  it('dedupes by jobId while pending', async () => {
    const q = new MemoryQueue();
    let runs = 0;
    q.process('q', async () => {
      runs++;
    });
    await q.add('q', 'n', {}, { jobId: 'a', attempts: 1, backoffMs: 0 });
    await q.add('q', 'n', {}, { jobId: 'a', attempts: 1, backoffMs: 0 });
    await q.drain();
    expect(runs).toBe(1);
  });

  it('retries with exponential backoff, then reports the final failure once', async () => {
    const q = new MemoryQueue({ backoffScale: 0.01 });
    const seen: number[] = [];
    const failed: Array<[string, number]> = [];
    q.process('q', async (j) => {
      seen.push(j.attemptsMade);
      throw new Error('nope');
    });
    q.onFailed('q', (j, e) => {
      failed.push([e.message, j.attemptsMade]);
    });
    await q.add('q', 'n', {}, { jobId: 'b', attempts: 3, backoffMs: 100 });
    await q.drain();
    expect(seen).toEqual([0, 1, 2]);
    expect(failed).toEqual([['nope', 3]]);
    expect(q.state('q', 'b')).toBe('failed');
  });

  it('PermanentError stops retries immediately', async () => {
    const q = new MemoryQueue();
    let runs = 0;
    q.process('q', async () => {
      runs++;
      throw new PermanentError('bad input');
    });
    await q.add('q', 'n', {}, { jobId: 'c', attempts: 5, backoffMs: 1 });
    await q.drain();
    expect(runs).toBe(1);
  });

  it('holds jobs until a processor is registered (like a queue with no live worker)', async () => {
    const q = new MemoryQueue();
    await q.add('q', 'n', { x: 1 }, { jobId: 'd', attempts: 1, backoffMs: 0 });
    await q.drain();
    expect(q.state('q', 'd')).toBe('waiting');
    let got: unknown;
    q.process('q', async (j) => {
      got = j.data;
    });
    await q.drain();
    expect(got).toEqual({ x: 1 });
  });

  it('object store round-trip', async () => {
    const s = new MemoryObjectStore();
    await s.put('k', Buffer.from('v'), 'text/plain');
    expect((await s.get('k'))?.toString()).toBe('v');
    await s.delete('k');
    expect(await s.get('k')).toBeUndefined();
  });
});
