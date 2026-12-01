import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { blind, finalize, prepare } from '@gw/anon';
import { calls } from '@gw/db';
import { checkInvariants } from '@gw/ledger';
import { usdToMicro } from '@gw/shared';
import { MEASUREMENT, parseSseText, startHarness, type Harness } from './harness.ts';

let H: Harness;
beforeAll(async () => {
  H = await startHarness();
}, 120_000);
afterAll(async () => {
  await H?.close();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getJson = async (url: string): Promise<any> => (await fetch(url)).json();
const auth = (k: string) => ({ authorization: `Bearer ${k}`, 'content-type': 'application/json' });
const chat = (model: string, extra: Record<string, unknown> = {}) => JSON.stringify({ model, messages: [{ role: 'user', content: 'hello sealed world' }], max_tokens: 16, ...extra });

describe('sealed models (TEE attestation)', () => {
  it('routes only to an attested TEE host and publishes the evidence', async () => {
    const key = await H.newKey(await H.newAccount('5'));
    const r = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: auth(key), body: chat('mock/sealed') });
    expect(r.status).toBe(200);
    const att = await getJson(`${H.base}/v1/attestation/mock%2Fsealed`);
    expect(att).toMatchObject({ model: 'mock/sealed', sealed: true, routable: true, policy: { allowed_measurements: [MEASUREMENT] } });
    expect(att.routes[0]).toMatchObject({ provider: 'mockTee', status: 'valid', report: { platform: 'mock-tee', measurement: MEASUREMENT } });
    expect((await fetch(`${H.base}/v1/attestation/mock%2Fchat`)).status).toBe(404); // not sealed
  });

  it('a sealed model with no TEE route is refused before anything is held or sent', async () => {
    const acct = await H.newAccount('5');
    const key = await H.newKey(acct);
    const before = H.captured.length;
    const r = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: auth(key), body: chat('mock/sealed-misrouted') });
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).error.code).toBe('attestation_unavailable');
    expect(H.captured.length).toBe(before);
    expect(await H.ledger.balance(acct)).toEqual({ available: usdToMicro('5'), held: 0n });
  });

  it('invalid or unrefreshable attestation fails closed (bad measurement, then stale)', async () => {
    const H2 = await startHarness({ attestMaxAgeMs: 1 }); // re-attest on every call
    try {
      const acct = await H2.newAccount('5');
      const key = await H2.newKey(acct);
      H2.att.mode = 'bad_sig';
      const bad = await fetch(`${H2.base}/v1/chat/completions`, { method: 'POST', headers: auth(key), body: chat('mock/sealed') });
      expect(bad.status).toBe(503);
      const ev = await getJson(`${H2.base}/v1/attestation/mock%2Fsealed`);
      expect(ev.routes[0]).toMatchObject({ status: 'invalid' });
      expect(ev.routes[0].reason).toMatch(/signature|measurement/);

      H2.att.mode = undefined;
      expect((await fetch(`${H2.base}/v1/chat/completions`, { method: 'POST', headers: auth(key), body: chat('mock/sealed') })).status).toBe(200);
      H2.att.mode = 'down'; // the host can no longer prove what it runs
      await new Promise((r) => setTimeout(r, 5));
      const stale = await fetch(`${H2.base}/v1/chat/completions`, { method: 'POST', headers: auth(key), body: chat('mock/sealed') });
      expect(stale.status).toBe(503);
      expect((await getJson(`${H2.base}/v1/attestation/mock%2Fsealed`)).routes[0].status).toBe('stale');
      expect(H2.captured.filter((c) => c.path === '/v1/chat/completions')).toHaveLength(1); // only the attested call went out
    } finally {
      await H2.close();
    }
  });
});

describe('operator kill switches', () => {
  it('gateway / anon_credits pauses answer 503 paused before any hold; unpausing restores service', async () => {
    const acct = await H.newAccount('5');
    const key = await H.newKey(acct);
    H.paused.add('gateway');
    const r = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: auth(key), body: chat('mock/chat') });
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('paused');
    expect(await H.ledger.balance(acct)).toEqual({ available: usdToMicro('5'), held: 0n });
    H.paused.delete('gateway');
    H.paused.add('anon_credits');
    const [t] = await H.newAnonTokens(acct, 1);
    expect((await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-anon-tokens': t! }, body: chat('mock/chat') })).status).toBe(503);
    expect((await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: auth(key), body: chat('mock/chat') })).status).toBe(200); // keys unaffected
    H.paused.delete('anon_credits');
    expect((await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-anon-tokens': t! }, body: chat('mock/chat') })).status).toBe(200); // token was never spent
  });
});

describe('anonymous credits on /v1', () => {
  it('pays a call with blind tokens: no account on the call, change comes back as new blind signatures', async () => {
    const acct = await H.newAccount('5');
    const tokens = await H.newAnonTokens(acct, 5); // $0.50
    const keys = await getJson(`${H.base}/v1/anon/keys`);
    expect(keys.data.find((x: { id: string }) => x.id === H.anonKeyId)).toMatchObject({ id: H.anonKeyId, denomination_usd: '0.100000', modulus_bits: 2048 });

    const k = (await H.anon.keys()).find((x) => x.id === H.anonKeyId)!;
    const changeMsgs = [prepare(randomBytes(32)), prepare(randomBytes(32)), prepare(randomBytes(32)), prepare(randomBytes(32)), prepare(randomBytes(32))];
    const bl = changeMsgs.map((m) => blind(k.pub, m));
    const r = await fetch(`${H.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-anon-tokens': tokens.join(','), 'x-anon-change': `${H.anonKeyId}:${bl.map((b) => b.blinded.toString('base64url')).join(',')}` },
      body: chat('mock/chat'),
    });
    expect(r.status).toBe(200);
    const charged = usdToMicro(r.headers.get('x-gateway-charged')!);
    expect(charged > 0n).toBe(true);
    const sigs = r.headers.get('x-anon-change-signatures')!.split(',');
    expect(BigInt(sigs.length)).toBe((usdToMicro('0.5') - charged) / usdToMicro('0.1'));
    // the change unblinds into valid tokens, which are spendable
    const change = sigs.map((s, i) => finalize(k.pub, changeMsgs[i]!, Buffer.from(s, 'base64url'), bl[i]!.inv));
    expect(change).toHaveLength(sigs.length);

    const callId = r.headers.get('x-gateway-call-id')!;
    const [row] = await H.h.db.select().from(calls).where(eq(calls.id, callId));
    expect(row).toMatchObject({ accountId: null, keyId: null, source: 'anon', cost: charged });

    // spending the same tokens again is refused
    const again = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-anon-tokens': tokens[0]! }, body: chat('mock/chat') });
    expect(again.status).toBe(409);
    expect((await checkInvariants(H.h.db)).ok).toBe(true);
  });

  it('streams too: change signatures ride in the final receipt', async () => {
    const tokens = await H.newAnonTokens(await H.newAccount('5'), 3);
    const k = (await H.anon.keys()).find((x) => x.id === H.anonKeyId)!;
    const m = prepare(randomBytes(32));
    const b = blind(k.pub, m);
    const r = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-anon-tokens': tokens.join(','), 'x-anon-change': `${H.anonKeyId}:${b.blinded.toString('base64url')}` }, body: chat('mock/chat', { stream: true }) });
    const sse = parseSseText(await r.text());
    expect(sse.done).toBe(true);
    const change = (sse.receipt as { anon_change?: string[] }).anon_change!;
    expect(change).toHaveLength(1);
    expect(finalize(k.pub, m, Buffer.from(change[0]!, 'base64url'), b.inv).length).toBe(256);
  });

  it('tokens worth less than the worst case are refused (402) and stay spendable; so do failed calls', async () => {
    const acct = await H.newAccount('5');
    const tiny = await H.newAnonTokens(acct, 2, H.anonTinyKeyId); // $0.002 total
    const big = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-anon-tokens': tiny.join(',') }, body: chat('mock/pro', { max_tokens: 1000 }) });
    expect(big.status).toBe(402);
    const [t] = await H.newAnonTokens(acct, 1); // $0.10
    const broken = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-anon-tokens': t! }, body: chat('mock/broken') });
    expect(broken.status).toBe(502);
    const invalid = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-anon-tokens': t! }, body: JSON.stringify({ model: 'mock/chat' }) });
    expect(invalid.status).toBe(400);
    const ok = await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-anon-tokens': t! }, body: chat('mock/chat') });
    expect(ok.status).toBe(200); // still unspent after all of the above
    // the 402 released the tiny tokens: they are refused for value again (402), not as spent (409)
    expect((await fetch(`${H.base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-anon-tokens': tiny.join(',') }, body: chat('mock/pro', { max_tokens: 1000 }) })).status).toBe(402);
    expect((await fetch(`${H.base}/v1/models`, { headers: { 'x-anon-tokens': t! } })).status).toBe(400); // only billable POSTs take tokens
  });
});
