import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { calls, estimatorMargins } from '@gw/db';
import { checkInvariants } from '@gw/ledger';
import { chatInputTokens, estimateChat } from '@gw/pricing';
import { mockPromptTokens } from '@gw/mock-provider';
import { usdToMicro, type ChatRequest } from '@gw/shared';
import { parseSseText, startHarness, type Harness } from './harness.ts';

let H: Harness;
beforeAll(async () => {
  H = await startHarness({ trialPerDay: 3 });
}, 120_000);
afterAll(async () => {
  await H?.close();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  fetch(`${H.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
const auth = (k: string) => ({ authorization: `Bearer ${k}` });
const callRow = async (id: string) => (await H.h.db.select().from(calls).where(eq(calls.id, id)))[0];
const micro = (usd: string | null) => usdToMicro(usd ?? '0');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const J = (r: Response): Promise<any> => r.json();

describe('auth & catalog', () => {
  it('rejects missing/invalid keys with OpenAI-shaped 401s', async () => {
    const r = await post('/v1/chat/completions', { model: 'mock/chat', messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(401);
    expect((await J(r)).error.type).toBe('authentication_error');
    expect((await post('/v1/chat/completions', {}, auth('gw_live_nope'))).status).toBe(401);
  });

  it('GET /v1/models lists models with pricing', async () => {
    const acc = await H.newAccount('1');
    const key = await H.newKey(acc);
    const r = await fetch(`${H.base}/v1/models`, { headers: auth(key) });
    const j = await J(r);
    const chat = j.data.find((m: { id: string }) => m.id === 'mock/chat');
    expect(chat).toMatchObject({ object: 'model', owned_by: 'mock', pricing: { input_per_1m_usd: '1.000000', output_per_1m_usd: '2.000000' } });
  });

  it('GET /v1/models is public without a key; everything else still needs one', async () => {
    const r = await fetch(`${H.base}/v1/models`);
    expect(r.status).toBe(200);
    expect((await J(r)).data.some((m: { id: string }) => m.id === 'mock/chat')).toBe(true);
    expect((await post('/v1/chat/completions', { model: 'mock/chat', messages: [{ role: 'user', content: 'hi' }] }, {})).status).toBe(401);
  });

  it('unknown model -> 404 model_not_found, nothing held', async () => {
    const acc = await H.newAccount('1');
    const r = await post('/v1/chat/completions', { model: 'nope/x', messages: [{ role: 'user', content: 'hi' }] }, auth(await H.newKey(acc)));
    expect(r.status).toBe(404);
    expect((await J(r)).error.code).toBe('model_not_found');
    expect(await H.ledger.balance(acc)).toEqual({ available: 1_000_000n, held: 0n });
  });
});

describe('chat completions (non-stream)', () => {
  it('holds, calls upstream with an allow-listed body and no client identity, settles the exact cost', async () => {
    const acc = await H.newAccount('5');
    const key = await H.newKey(acc);
    H.captured.length = 0;
    const messages = [{ role: 'user', content: 'Hello there, how are you?' }];
    const r = await post(
      '/v1/chat/completions',
      { model: 'mock/chat', messages, max_tokens: 10, user: 'alice@example.com', store: true, metadata: { tag: 'x' }, service_tier: 'priority' },
      { ...auth(key), 'user-agent': 'SecretAgent/1.0', 'x-forwarded-for': '203.0.113.9', cookie: 'session=abc', 'x-request-id': 'track-me' },
    );
    expect(r.status).toBe(200);
    const callId = r.headers.get('x-gateway-call-id')!;
    const body = await J(r);
    expect(body.id).toBe(`chatcmpl-${callId}`);
    expect(body.model).toBe('mock/chat');
    expect(body).not.toHaveProperty('system_fingerprint');
    expect(body).not.toHaveProperty('service_tier');
    expect(body.choices[0].message).not.toHaveProperty('annotations');
    expect(body.usage).toEqual({ prompt_tokens: mockPromptTokens(messages), completion_tokens: 10, total_tokens: mockPromptTokens(messages) + 10 });

    // exactly the provider-reported usage at list price: 1 $/1M in, 2 $/1M out
    const expected = BigInt(body.usage.prompt_tokens) + 2n * BigInt(body.usage.completion_tokens);
    expect(micro(r.headers.get('x-gateway-charged'))).toBe(expected);
    expect(micro(r.headers.get('x-gateway-held'))).toBeGreaterThanOrEqual(expected);
    expect(await H.ledger.balance(acc)).toEqual({ available: 5_000_000n - expected, held: 0n });
    expect(await callRow(callId)).toMatchObject({ status: 'ok', cost: expected, tokIn: body.usage.prompt_tokens, tokOut: 10, providerId: 'mockA', source: 'key' });

    // privacy: what actually reached the provider
    const up = H.captured.at(-1)!;
    expect(up.body).not.toHaveProperty('user');
    expect(up.body).not.toHaveProperty('store');
    expect(up.body).not.toHaveProperty('metadata');
    expect(up.body).not.toHaveProperty('service_tier');
    expect(up.body).toMatchObject({ model: 'chat', max_tokens: 10 });
    const sent = JSON.stringify(up.headers);
    for (const leak of ['SecretAgent', '203.0.113.9', 'session=abc', 'track-me', key]) expect(sent).not.toContain(leak);
    expect(up.headers['x-forwarded-for']).toBeUndefined();
    expect(up.headers.cookie).toBeUndefined();
  });

  it('falls back to the next route on 5xx before the first byte and charges once', async () => {
    const acc = await H.newAccount('5');
    const r = await post('/v1/chat/completions', { model: 'mock/fallback', messages: [{ role: 'user', content: 'x' }], max_tokens: 5 }, auth(await H.newKey(acc)));
    expect(r.status).toBe(200);
    const row = await callRow(r.headers.get('x-gateway-call-id')!);
    expect(row).toMatchObject({ status: 'ok', providerId: 'mockB' });
    expect((await H.ledger.balance(acc)).available).toBe(5_000_000n - row!.cost);
  });

  it('all routes failing -> 502 and the user is not charged', async () => {
    const acc = await H.newAccount('5');
    const r = await post('/v1/chat/completions', { model: 'mock/broken', messages: [{ role: 'user', content: 'x' }] }, auth(await H.newKey(acc)));
    expect(r.status).toBe(502);
    expect((await J(r)).error.code).toBe('upstream_unavailable');
    expect(await H.ledger.balance(acc)).toEqual({ available: 5_000_000n, held: 0n });
  });

  it('upstream 4xx is returned as a client error and is free', async () => {
    const acc = await H.newAccount('5');
    const r = await post('/v1/chat/completions', { model: 'mock/bad', messages: [{ role: 'user', content: 'x' }] }, auth(await H.newKey(acc)));
    expect(r.status).toBe(400);
    expect((await J(r)).error).toMatchObject({ code: 'upstream_rejected', message: 'bad thing in request' });
    expect(await H.ledger.balance(acc)).toEqual({ available: 5_000_000n, held: 0n });
  });

  it('insufficient balance -> 402 before anything is sent upstream', async () => {
    const acc = await H.newAccount('0.000010');
    H.captured.length = 0;
    const r = await post('/v1/chat/completions', { model: 'mock/pro', messages: [{ role: 'user', content: 'x' }] }, auth(await H.newKey(acc)));
    expect(r.status).toBe(402);
    expect((await J(r)).error.code).toBe('insufficient_balance');
    expect(H.captured).toHaveLength(0);
  });

  it('key spend cap -> 402 key_spend_cap_reached', async () => {
    const acc = await H.newAccount('5');
    const r = await post('/v1/chat/completions', { model: 'mock/chat', messages: [{ role: 'user', content: 'x' }] }, auth(await H.newKey(acc, { cap: 10n })));
    expect(r.status).toBe(402);
    expect((await J(r)).error.code).toBe('key_spend_cap_reached');
    expect(await H.ledger.balance(acc)).toEqual({ available: 5_000_000n, held: 0n });
  });

  it('overage: charge the hold only, book the excess as platform loss, raise the margin', async () => {
    const acc = await H.newAccount('5');
    const before = await H.ledger.systemBalances();
    const r = await post('/v1/chat/completions', { model: 'mock/over', messages: [{ role: 'user', content: 'a fairly long prompt to make the overbilled input dominate the cost' }], max_tokens: 1 }, auth(await H.newKey(acc)));
    expect(r.status).toBe(200);
    expect(micro(r.headers.get('x-gateway-charged'))).toBe(micro(r.headers.get('x-gateway-held')));
    const after = await H.ledger.systemBalances();
    expect(after.provider_cost).toBeGreaterThan(before.provider_cost);
    const [m] = await H.h.db.select().from(estimatorMargins).where(eq(estimatorMargins.modelId, 'mock/over'));
    expect(m!.marginBps).toBeGreaterThan(1000);
  });

  it('rejects n>1 and images on unsupported requests with 400', async () => {
    const key = await H.newKey(await H.newAccount('1'));
    expect((await post('/v1/chat/completions', { model: 'mock/chat', n: 2, messages: [{ role: 'user', content: 'x' }] }, auth(key))).status).toBe(400);
    expect((await post('/v1/chat/completions', { model: 'mock/chat', messages: [] }, auth(key))).status).toBe(400);
  });
});

describe('chat completions (stream)', () => {
  it('rewrites chunks, appends usage + receipt, and settles exactly', async () => {
    const acc = await H.newAccount('5');
    const r = await post('/v1/chat/completions', { model: 'mock/chat', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'stream please' }], max_tokens: 8 }, auth(await H.newKey(acc)));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/text\/event-stream/);
    const callId = r.headers.get('x-gateway-call-id')!;
    const s = parseSseText(await r.text());
    expect(s.done).toBe(true);
    for (const c of s.chunks) {
      expect(c).toMatchObject({ id: `chatcmpl-${callId}`, model: 'mock/chat', object: 'chat.completion.chunk' });
      expect(c).not.toHaveProperty('system_fingerprint');
    }
    const text = s.chunks.flatMap((c) => (c.choices as Array<{ delta: { content?: string } }>).map((x) => x.delta.content ?? '')).join('');
    expect(text.trim().split(' ')).toHaveLength(8);
    const usageChunk = s.chunks.at(-1)!;
    expect(usageChunk.choices).toEqual([]);
    expect(s.receipt).toMatchObject({ call_id: callId, status: 'ok', output_tokens: 8 });
    const charged = micro(s.receipt!.charged_usd as string);
    expect(await H.ledger.balance(acc)).toEqual({ available: 5_000_000n - charged, held: 0n });
  });

  it('client disconnect mid-stream: charges input + only the delivered output', async () => {
    const acc = await H.newAccount('5');
    const ac = new AbortController();
    const r = await post('/v1/chat/completions', { model: 'mock/slow', stream: true, messages: [{ role: 'user', content: 'go slow' }] }, auth(await H.newKey(acc)), ac.signal);
    const callId = r.headers.get('x-gateway-call-id')!;
    const held = micro(r.headers.get('x-gateway-held'));
    const reader = r.body!.getReader();
    let got = '';
    while ((got.match(/data: /g) ?? []).length < 5) got += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    let row;
    for (let i = 0; i < 50 && !row; i++) {
      await new Promise((res) => setTimeout(res, 100));
      row = await callRow(callId);
    }
    expect(row).toMatchObject({ status: 'client_aborted' });
    // full stream would be 64 words; we delivered only a handful
    expect(row!.tokOut).toBeGreaterThan(0);
    expect(row!.tokOut).toBeLessThan(64);
    expect(row!.cost).toBeLessThan(held);
    expect(await H.ledger.balance(acc)).toEqual({ available: 5_000_000n - row!.cost, held: 0n });
  });

  it('upstream dies mid-stream: error event, delivered-only charge, receipt', async () => {
    const acc = await H.newAccount('5');
    const r = await post('/v1/chat/completions', { model: 'mock/drop', stream: true, messages: [{ role: 'user', content: 'x' }] }, auth(await H.newKey(acc)));
    const s = parseSseText(await r.text());
    expect(s.errors[0]).toMatchObject({ code: 'upstream_interrupted' });
    expect(s.receipt).toMatchObject({ status: 'upstream_error' });
    expect(s.done).toBe(true);
    expect((await H.ledger.balance(acc)).held).toBe(0n);
  });

  it('stream upstream failure before first byte falls back silently', async () => {
    const acc = await H.newAccount('5');
    const r = await post('/v1/chat/completions', { model: 'mock/fallback', stream: true, messages: [{ role: 'user', content: 'x' }], max_tokens: 3 }, auth(await H.newKey(acc)));
    const s = parseSseText(await r.text());
    expect(s.receipt).toMatchObject({ status: 'ok' });
  });
});

describe('limits, privacy tools, trial', () => {
  it('per-key RPM -> 429 with Retry-After and rate-limit headers', async () => {
    const key = await H.newKey(await H.newAccount('5'), { rpmLimit: 2 });
    const body = { model: 'mock/chat', messages: [{ role: 'user', content: 'x' }], max_tokens: 1 };
    const a = await post('/v1/chat/completions', body, auth(key));
    expect(a.headers.get('x-ratelimit-limit-requests')).toBe('2');
    await post('/v1/chat/completions', body, auth(key));
    const c = await post('/v1/chat/completions', body, auth(key));
    expect(c.status).toBe(429);
    expect(Number(c.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('per-key TPM counts the worst case at admission', async () => {
    const key = await H.newKey(await H.newAccount('5'), { tpmLimit: 50 });
    const r = await post('/v1/chat/completions', { model: 'mock/chat', messages: [{ role: 'user', content: 'x' }], max_tokens: 200 }, auth(key));
    expect(r.status).toBe(429);
  });

  it('provider credit guard refuses before holding', async () => {
    const acc = await H.newAccount('5');
    const r = await post('/v1/chat/completions', { model: 'mock/poor', messages: [{ role: 'user', content: 'x' }] }, auth(await H.newKey(acc)));
    expect(r.status).toBe(503);
    expect((await J(r)).error.code).toBe('provider_credit_exhausted');
    expect(await H.ledger.balance(acc)).toEqual({ available: 5_000_000n, held: 0n });
  });

  it('circuit breaker opens after repeated failures', async () => {
    const key = await H.newKey(await H.newAccount('5'));
    let last = 0;
    for (let i = 0; i < 8; i++) last = (await post('/v1/chat/completions', { model: 'mock/broken', messages: [{ role: 'user', content: 'x' }] }, auth(key))).status;
    expect(last).toBe(503);
    expect((await H.health.get('mock/broken|mockA')).state).toBe('open');
  });

  it('POST /v1/outgoing previews the exact upstream request without sending or charging', async () => {
    const acc = await H.newAccount('1');
    const key = await H.newKey(acc, { piiRedaction: true });
    H.captured.length = 0;
    const r = await post('/v1/outgoing', { model: 'mock/chat', user: 'u-123', messages: [{ role: 'user', content: 'Mail me at jane@example.com or +1 415 555 0100' }] }, auth(key));
    const j = await J(r);
    expect(r.status).toBe(200);
    expect(H.captured).toHaveLength(0);
    expect(j).toMatchObject({ provider: 'mockA', charged_usd: '0.000000', pii_redaction: true, dropped_fields: ['user'] });
    expect(j.body.messages[0].content).toBe('Mail me at [EMAIL_1] or [PHONE_1]');
    expect(j.body).not.toHaveProperty('user');
    expect(await H.ledger.balance(acc)).toEqual({ available: 1_000_000n, held: 0n });
  });

  it('PII redaction mode applies to real calls', async () => {
    const key = await H.newKey(await H.newAccount('1'), { piiRedaction: true });
    H.captured.length = 0;
    await post('/v1/chat/completions', { model: 'mock/chat', max_tokens: 2, messages: [{ role: 'user', content: 'card 4111 1111 1111 1111' }] }, auth(key));
    expect(JSON.stringify(H.captured.at(-1)!.body)).toContain('[CARD_1]');
    expect(JSON.stringify(H.captured.at(-1)!.body)).not.toContain('4111');
  });

  it('embeddings are held, routed, settled', async () => {
    const acc = await H.newAccount('1');
    const r = await post('/v1/embeddings', { model: 'mock/embed', input: ['alpha', 'beta'] }, auth(await H.newKey(acc)));
    const j = await J(r);
    expect(r.status).toBe(200);
    expect(j.data).toHaveLength(2);
    expect(j.model).toBe('mock/embed');
    const charged = micro(r.headers.get('x-gateway-charged'));
    expect(charged).toBeGreaterThan(0n);
    expect(await H.ledger.balance(acc)).toEqual({ available: 1_000_000n - charged, held: 0n });
  });

  it('free trial: signed cookie, free models only, daily limit, cost booked as promo', async () => {
    const s = await post('/v1/trial/session', {});
    const cookie = s.headers.get('set-cookie')!.split(';')[0]!;
    expect(cookie).toMatch(/^gw_trial=/);
    const before = await H.ledger.systemBalances();
    const ok = await post('/v1/chat/completions', { model: 'mock/chat', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }, { cookie });
    expect(ok.status).toBe(200);
    expect((await H.ledger.systemBalances()).promo).toBeLessThan(before.promo);
    expect((await post('/v1/chat/completions', { model: 'mock/pro', messages: [{ role: 'user', content: 'hi' }] }, { cookie })).status).toBe(403);
    await post('/v1/chat/completions', { model: 'mock/chat', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }, { cookie });
    const limited = await post('/v1/chat/completions', { model: 'mock/chat', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }, { cookie });
    expect(limited.status).toBe(429);
    expect((await J(limited)).error.code).toBe('trial_limit_reached');
    // forged cookie
    expect((await post('/v1/chat/completions', { model: 'mock/chat', messages: [{ role: 'user', content: 'hi' }] }, { cookie: `${cookie}x` })).status).toBe(401);
  });

});

describe('media jobs over HTTP', () => {
  it('POST /v1/jobs -> 202, poll, one-time content download, receipt in job', async () => {
    const acc = await H.newAccount('1');
    const key = await H.newKey(acc);
    const r = await post('/v1/jobs', { model: 'mock/img', prompt: 'a red bicycle', n: 1, user: 'tracking-id' }, auth(key));
    expect(r.status).toBe(202);
    const job = await J(r);
    expect(r.headers.get('location')).toBe(`/v1/jobs/${job.id}`);
    expect(job).toMatchObject({ object: 'job', status: 'queued', held_usd: '0.040000' });
    await H.queue.drain();
    const g = await J(await fetch(`${H.base}/v1/jobs/${job.id}`, { headers: auth(key) }));
    expect(g).toMatchObject({ status: 'succeeded', progress: 100, charged_usd: '0.040000', result: { content_url: `/v1/jobs/${job.id}/content`, downloaded: false } });
    const c1 = await fetch(`${H.base}/v1/jobs/${job.id}/content`, { headers: auth(key) });
    expect(c1.status).toBe(200);
    expect(c1.headers.get('content-type')).toBe('image/png');
    expect(c1.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await c1.arrayBuffer()).subarray(1, 4).toString()).toBe('PNG');
    expect((await fetch(`${H.base}/v1/jobs/${job.id}/content`, { headers: auth(key) })).status).toBe(410);
    expect(H.store.objects.size).toBe(0);
    expect(await H.ledger.balance(acc)).toEqual({ available: 1_000_000n - 40_000n, held: 0n });
    // other keys of other accounts can't see it
    const stranger = await H.newKey(await H.newAccount('1'));
    expect((await fetch(`${H.base}/v1/jobs/${job.id}`, { headers: auth(stranger) })).status).toBe(404);
  });

  it('POST /v1/images/generations waits for the job and returns b64_json (consumed once)', async () => {
    const acc = await H.newAccount('1');
    const key = await H.newKey(acc);
    const r = await post('/v1/images/generations', { model: 'mock/img', prompt: 'a cat', response_format: 'b64_json' }, auth(key));
    expect(r.status).toBe(200);
    const j = await J(r);
    expect(Buffer.from(j.data[0].b64_json, 'base64').subarray(1, 4).toString()).toBe('PNG');
    const jobId = r.headers.get('x-job-id')!;
    expect((await fetch(`${H.base}/v1/jobs/${jobId}/content`, { headers: auth(key) })).status).toBe(410);
  });

  it('failed generation via images endpoint -> 502 and not charged', async () => {
    const acc = await H.newAccount('1');
    const r = await post('/v1/images/generations', { model: 'mock/img-fail', prompt: 'x' }, auth(await H.newKey(acc)));
    expect(r.status).toBe(502);
    expect((await J(r)).error.code).toBe('job_failed');
    expect(await H.ledger.balance(acc)).toEqual({ available: 1_000_000n, held: 0n });
  });

  it('trial media: separate daily pool, results bound to the trial cookie', async () => {
    const s1 = (await post('/v1/trial/session', {})).headers.get('set-cookie')!.split(';')[0]!;
    const s2 = (await post('/v1/trial/session', {})).headers.get('set-cookie')!.split(';')[0]!;
    const r = await post('/v1/jobs', { model: 'mock/img', prompt: 'trial art' }, { cookie: s1 });
    expect(r.status).toBe(202);
    const job = await J(r);
    await H.queue.drain();
    expect((await fetch(`${H.base}/v1/jobs/${job.id}`, { headers: { cookie: s2 } })).status).toBe(404);
    expect((await fetch(`${H.base}/v1/jobs/${job.id}/content`, { headers: { cookie: s1 } })).status).toBe(200);
    await post('/v1/jobs', { model: 'mock/img', prompt: 'two' }, { cookie: s1 });
    const third = await post('/v1/jobs', { model: 'mock/img', prompt: 'three' }, { cookie: s1 });
    expect(third.status).toBe(429); // 2 media per trial per day
    await H.queue.drain();
  });

  it('DELETE /v1/jobs/:id on a finished job -> 409', async () => {
    const key = await H.newKey(await H.newAccount('1'));
    const job = await J(await post('/v1/jobs', { model: 'mock/img', prompt: 'quick' }, auth(key)));
    await H.queue.drain();
    expect((await fetch(`${H.base}/v1/jobs/${job.id}`, { method: 'DELETE', headers: auth(key) })).status).toBe(409);
  });
});

describe('estimator vs. provider', () => {
  it('property: the margined input estimate always covers the provider-reported prompt tokens', () => {
    const model = { family: 'openai' as const, imageTokens: 1600 };
    fc.assert(
      fc.property(fc.array(fc.record({ role: fc.constantFrom('user', 'system', 'assistant'), content: fc.string({ maxLength: 400 }) }), { minLength: 1, maxLength: 12 }), (msgs) => {
        const req = { model: 'm', messages: msgs } as ChatRequest;
        expect(chatInputTokens(req, model).tokens).toBeGreaterThanOrEqual(mockPromptTokens(msgs));
      }),
    );
    expect(() =>
      estimateChat({ model: 'm', messages: [{ role: 'user', content: 'x' }], max_tokens: 9000 } as ChatRequest, { ...model, id: 'm', name: 'm', maker: 'm', kind: 'chat', context: 8192, maxOutput: 9000, vision: false, tools: false, freeTrial: false, sealed: false, createdAt: new Date(), price: { version: 1, inPer1m: 1n, outPer1m: 1n, unitPrice: 0n } }, 1000),
    ).toThrow(/context/);
  });
});

describe('global invariants', () => {
  it('ledger is balanced, no drift, no stuck holds, and logs carry no PII', async () => {
    const inv = await checkInvariants(H.h.db);
    expect(inv).toMatchObject({ ok: true, globalSum: 0n });
    const logs = H.logs.join('');
    for (const leak of ['SecretAgent', '203.0.113.9', 'jane@example.com', 'Hello there', '4111 1111']) expect(logs).not.toContain(leak);
  });
});
