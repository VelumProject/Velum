import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { apiKeys, calls, holds } from '@gw/db';
import { checkInvariants } from '@gw/ledger';
import { usdToMicro } from '@gw/shared';
import { parseSseText, startHarness, type Harness } from './harness.ts';

/**
 * In-process load test: N concurrent streaming completions (default 500) across many accounts and keys, with a
 * slice of clients disconnecting mid-stream, then the money checks: ledger invariants hold, no hold is left
 * open, key counters are back to zero reserved, and every account was charged exactly the sum of its calls.
 * (The k6 script in load/ runs the same scenario against a deployed stack.)
 */
// 500 on Linux (CI). Windows client editions cap the TCP accept backlog (~200) whatever the app asks for, so a
// 500-connection burst gets ECONNREFUSED there; it runs 170 by default (override with LOAD_STREAMS).
const STREAMS = Number(process.env.LOAD_STREAMS ?? (process.platform === 'win32' ? 170 : 500));
const ACCOUNTS = 25;

let H: Harness;
beforeAll(async () => {
  H = await startHarness();
}, 120_000);
afterAll(async () => {
  await H?.close();
});

describe('load: concurrent streams', () => {
  it(`${STREAMS} concurrent streams (+10% aborting mid-stream) keep the ledger exact`, async () => {
    const accts = await Promise.all(Array.from({ length: ACCOUNTS }, () => H.newAccount('50')));
    const keys = await Promise.all(accts.map((a) => H.newKey(a, { cap: usdToMicro('40') })));
    const body = (model: string, i: number) => JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: `load test message ${i}` }], max_tokens: 64 });
    const aborting = Math.floor(STREAMS / 10);

    // ramp all starts over ~1 s (like a load generator); each stream lasts ~2.6 s (64 chunks x 40 ms), so
    // practically all of them are open at the same time
    let openNow = 0;
    let peak = 0;
    const ramp = (i: number, n: number) => new Promise((r) => setTimeout(r, Math.floor((i / n) * 1_000)));
    const t0 = performance.now();
    const results = await Promise.all([
      ...Array.from({ length: STREAMS }, async (_, i) => {
        await ramp(i, STREAMS);
        const r = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${keys[i % ACCOUNTS]}`, 'content-type': 'application/json' }, body: body('mock/slow', i) });
        peak = Math.max(peak, ++openNow);
        const sse = r.status === 200 ? parseSseText(await r.text()) : undefined;
        openNow--;
        return { kind: 'full' as const, status: r.status, sse };
      }),
      ...Array.from({ length: aborting }, async (_, i) => {
        await ramp(i, aborting);
        const ac = new AbortController();
        const r = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${keys[i % ACCOUNTS]}`, 'content-type': 'application/json' }, body: body('mock/slow', i), signal: ac.signal });
        const reader = r.body!.getReader();
        await reader.read(); // first chunk arrived ...
        ac.abort(); // ... then the client goes away
        return { kind: 'abort' as const, status: r.status, sse: undefined };
      }),
    ]);
    const secs = (performance.now() - t0) / 1000;

    const full = results.filter((r) => r.kind === 'full');
    expect(full.filter((r) => r.status === 200)).toHaveLength(STREAMS);
    expect(full.every((r) => r.sse?.done && r.sse.receipt)).toBe(true);

    // let the aborted streams finish settling
    for (let i = 0; i < 100; i++) {
      const [{ n }] = (await H.h.db.select({ n: sql<number>`count(*)::int` }).from(holds).where(eq(holds.status, 'open'))) as [{ n: number }];
      if (n === 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const [{ open }] = (await H.h.db.select({ open: sql<number>`count(*)::int` }).from(holds).where(eq(holds.status, 'open'))) as [{ open: number }];
    expect(open).toBe(0);
    const [{ reserved }] = (await H.h.db.select({ reserved: sql<string>`coalesce(sum(${apiKeys.reserved}), 0)::text` }).from(apiKeys)) as [{ reserved: string }];
    expect(reserved).toBe('0');

    for (const a of accts) {
      const [{ cost }] = (await H.h.db.select({ cost: sql<string>`coalesce(sum(${calls.cost}), 0)::text` }).from(calls).where(eq(calls.accountId, a))) as [{ cost: string }];
      const bal = await H.ledger.balance(a);
      expect(bal.held).toBe(0n);
      expect(bal.available).toBe(usdToMicro('50') - BigInt(cost));
    }
    const statuses = await H.h.db.select({ s: calls.status, n: sql<number>`count(*)::int` }).from(calls).groupBy(calls.status);
    expect(statuses.find((x) => x.s === 'ok')?.n).toBe(STREAMS);
    expect(statuses.find((x) => x.s === 'client_aborted')?.n).toBe(aborting);
    const inv = await checkInvariants(H.h.db);
    expect(inv).toMatchObject({ ok: true, globalSum: 0n });
    // it really was concurrent. `peak` counts streams whose headers arrived while others were still open, so it
    // depends on how fast the machine ramps them up: a 2-vCPU CI runner reached ~60% (295 of 500) with every money
    // check above still exact. Half the streams open at once is plenty to exercise the races this test is about.
    expect(peak).toBeGreaterThanOrEqual(Math.floor(STREAMS * 0.5));
    console.log(`load: ${STREAMS + aborting} streams in ${secs.toFixed(1)}s, peak ${peak} concurrent (PGlite single connection)`);
  }, 300_000);
});
