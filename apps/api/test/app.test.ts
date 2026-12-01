import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { AccountService, AdminService, ApiKeyService, apiKeyCloseHook, hashAdminPassword, MemoryNonceStore, SessionService, SiweVerifier, totpAt } from '@gw/auth';
import { mockChainRegistry } from '@gw/auth/testing';
import { Hmacer, LocalKms } from '@gw/crypto';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { Ledger } from '@gw/ledger';
import { createLogger, Readiness } from '@gw/observability';
import { AnonCredits, blind, finalize, prepare, type AnonKey } from '@gw/anon';
import { buildApiApp } from '../src/app.ts';

const ORIGIN = 'http://localhost:3000';
const DOMAIN = 'localhost:3000';
let h: TestDb;
let app: ReturnType<typeof buildApiApp>;
let ledger: Ledger;
let admin: AdminService;
const logLines: string[] = [];
const OWN_CALL = '0b0e6f5e-1c1d-4f6e-9a39-6a3b2d1e0f00';
const proofCalls: Array<{ accountId: string; callId: string }> = [];
let anonKeyId = '';
let anonKey: AnonKey;

beforeAll(async () => {
  h = await createTestDb();
  const hmac = new Hmacer(randomBytes(32).toString('base64'));
  const kms = new LocalKms(randomBytes(32).toString('base64'));
  ledger = new Ledger(h.db, { closeHooks: [apiKeyCloseHook] });
  await ledger.ensureSystemAccounts();
  admin = new AdminService(h.db, kms, hmac);
  const anon = new AnonCredits({ db: h.db, ledger, kms });
  anonKeyId = await AnonCredits.createKey(h.db, kms, 100_000n);
  anonKey = (await anon.keys())[0]!;
  app = buildApiApp({
    logger: createLogger({ service: 'api', destination: new Writable({ write: (c, _e, cb) => (logLines.push(c.toString()), cb()) }) }),
    readiness: new Readiness(),
    buildSha: 'test',
    db: h.db,
    ledger,
    siwe: new SiweVerifier({ chains: mockChainRegistry(), nonces: new MemoryNonceStore(), config: { domain: DOMAIN, allowedOrigins: [ORIGIN] } }),
    accounts: new AccountService(h.db, kms, hmac),
    sessions: new SessionService(h.db, hmac),
    keys: new ApiKeyService(h.db, hmac, { prefix: 'gw' }),
    admin,
    status: { get: async () => ({ build: { git_sha: 'test' }, retention: { all_within_policy: true } }) },
    anon,
    receipts: {
      proof: async (accountId: string, callId: string) => {
        proofCalls.push({ accountId, callId });
        return callId === OWN_CALL ? ({ call_id: callId, epoch: '1', status: 'committed', proof: [] } as never) : undefined;
      },
    },
    http: { allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false },
  });
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await h?.close();
});

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15';
const post = (url: string, payload: unknown, cookie?: string) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers: { origin: ORIGIN, 'user-agent': UA, ...(cookie ? { cookie } : {}) } });
const get = (url: string, cookie?: string) => app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });

/** Browser-equivalent SIWE login; returns the cookie header value. */
async function signIn(acct: PrivateKeyAccount, base = '/api/auth') {
  const { nonce } = (await post(`${base}/nonce`, {})).json();
  const message = createSiweMessage({ address: acct.address, chainId: 31337, domain: DOMAIN, nonce, uri: ORIGIN, version: '1', issuedAt: new Date(), statement: 'Sign in' });
  const res = await post(`${base}/verify`, { message, signature: await acct.signMessage({ message }) });
  const set = res.headers['set-cookie'];
  const raw = (Array.isArray(set) ? set[0] : set) ?? '';
  return { res, raw, cookie: raw.split(';')[0]! };
}

describe('user flow', () => {
  const acct = privateKeyToAccount(generatePrivateKey());
  let cookie = '';

  it('rejects state-changing requests without an allowed Origin (CSRF)', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/auth/nonce', payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/auth/nonce', payload: {}, headers: { origin: 'https://evil.test' } })).json().error.code).toBe('bad_origin');
  });

  it('signs in with SIWE and sets a hardened cookie', async () => {
    const r = await signIn(acct);
    expect(r.res.statusCode).toBe(200);
    expect(r.res.json()).toMatchObject({ account: { address: acct.address, created: true }, chain_id: 31337 });
    expect(r.raw).toMatch(/^__Host-gw_session=/);
    expect(r.raw).toMatch(/HttpOnly/);
    expect(r.raw).toMatch(/Secure/);
    expect(r.raw).toMatch(/SameSite=Lax/);
    expect(r.raw).toMatch(/Path=\//);
    cookie = r.cookie;
  });

  it('GET /api/me returns the account and balance', async () => {
    expect((await get('/api/me')).statusCode).toBe(401);
    const me = await get('/api/me', cookie);
    expect(me.json()).toMatchObject({ address: acct.address.toLowerCase(), balance: { available_usd: '0.000000', held_usd: '0.000000' } });
    expect(me.headers['cache-control']).toBe('no-store');
  });

  it('manages API keys: create (shown once), list, update, rotate, revoke', async () => {
    const created = await post('/api/keys', { name: 'dev', cap_usd: '5.00', rpm_limit: 60, allowed_ips_cidr: ['10.0.0.0/8'] }, cookie);
    expect(created.statusCode).toBe(201);
    const k = created.json();
    expect(k.key).toMatch(/^gw_live_/);
    expect(k).toMatchObject({ cap_usd: '5.000000', spent_usd: '0.000000', rpm_limit: 60, allowed_ips_cidr: ['10.0.0.0/8'] });

    const list = (await get('/api/keys', cookie)).json();
    expect(list.data).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(k.key);

    const upd = await app.inject({ method: 'PATCH', url: `/api/keys/${k.id}`, payload: { cap_usd: null, name: 'dev2' }, headers: { origin: ORIGIN, cookie } });
    expect(upd.json()).toMatchObject({ name: 'dev2', cap_usd: null });

    expect((await post('/api/keys', { name: 'x', cap_usd: '1.0000001' }, cookie)).statusCode).toBe(400);
    expect((await post('/api/keys', { name: 'x', bogus: 1 }, cookie)).statusCode).toBe(400);

    const rot = await post(`/api/keys/${k.id}/rotate`, { grace_seconds: 0 }, cookie);
    expect(rot.statusCode).toBe(201);
    expect(rot.json().key).not.toBe(k.key);
    expect((await get(`/api/keys/${k.id}`, cookie)).json().revoked_at).not.toBeNull();

    const del = await app.inject({ method: 'DELETE', url: `/api/keys/${rot.json().id}`, headers: { origin: ORIGIN, cookie } });
    expect(del.statusCode).toBe(200);
    expect((await get('/api/keys/not-a-uuid', cookie)).statusCode).toBe(404);
  });

  it('lists devices and revokes others / all', async () => {
    const second = await signIn(acct);
    const list = (await get('/api/sessions', cookie)).json();
    expect(list.data).toHaveLength(2);
    expect(list.data.find((s: { current: boolean }) => s.current).device).toBe('Safari on macOS');
    expect((await post('/api/sessions/revoke-all', {}, cookie)).json()).toEqual({ revoked: 1 });
    expect((await get('/api/me', second.cookie)).statusCode).toBe(401);
    expect((await get('/api/me', cookie)).statusCode).toBe(200);
  });

  it('serves billing-receipt proofs only to the signed-in owner; everything else is 404', async () => {
    expect((await get(`/api/receipts/${OWN_CALL}/proof`)).statusCode).toBe(401);
    const ok = await get(`/api/receipts/${OWN_CALL}/proof`, cookie);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ call_id: OWN_CALL, status: 'committed' });
    expect(proofCalls.at(-1)!.accountId).toMatch(/^[0-9a-f-]{36}$/); // the session's account, never a client-supplied id
    expect((await get('/api/receipts/11111111-2222-4333-8444-555555555555/proof', cookie)).statusCode).toBe(404);
  });

  it('public status needs no session; anon issuance needs one, checks input and balance, returns blind signatures', async () => {
    const st = await get('/api/status');
    expect(st.statusCode).toBe(200);
    expect(st.headers['cache-control']).toBe('public, max-age=15'); // aggregate-only, safe to cache
    expect(st.json()).toMatchObject({ retention: { all_within_policy: true } });

    const msg = prepare(randomBytes(32));
    const b = blind(anonKey.pub, msg);
    const body = { key_id: anonKeyId, blinded: [b.blinded.toString('base64url')] };
    expect((await post('/api/anon/issue', body)).statusCode).toBe(401);
    expect((await post('/api/anon/issue', { ...body, extra: 1 }, cookie)).statusCode).toBe(400);
    expect((await post('/api/anon/issue', body, cookie)).statusCode).toBe(402); // no balance yet

    const me = (await get('/api/me', cookie)).json();
    await ledger.deposit({ accountId: me.id, amount: 1_000_000n, idemKey: 'anon-test' });
    const ok = await post('/api/anon/issue', body, cookie);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ key_id: anonKeyId, charged_usd: '0.100000' });
    expect(finalize(anonKey.pub, msg, Buffer.from(ok.json().signatures[0], 'base64url'), b.inv).length).toBe(256);
  });

  it('logout kills the session', async () => {
    const out = await post('/api/auth/logout', {}, cookie);
    expect(out.statusCode).toBe(200);
    expect((await get('/api/me', cookie)).statusCode).toBe(401);
  });

  it('never logs addresses, signatures, cookies or the user agent', () => {
    const logs = logLines.join('');
    expect(logs).not.toContain(acct.address.slice(2, 12));
    expect(logs).not.toContain('__Host-gw_session=');
    expect(logs).not.toContain('Safari/605');
  });
});

describe('admin flow', () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const viewer = privateKeyToAccount(generatePrivateKey());

  it('wallet + TOTP login, RBAC, audit log', async () => {
    await admin.bootstrap([{ address: owner.address, role: 'owner' }, { address: viewer.address, role: 'viewer' }]);

    // a regular user wallet is not an admin
    const stranger = await signIn(privateKeyToAccount(generatePrivateKey()), '/api/admin/auth');
    expect(stranger.res.statusCode).toBe(403);

    const o = await signIn(owner, '/api/admin/auth');
    expect(o.raw).toMatch(/^__Host-gw_admin=/);
    const { enrollment } = o.res.json();
    expect(enrollment.otpauth_uri).toMatch(/^otpauth:/);
    expect((await get('/api/admin/me', o.cookie)).statusCode).toBe(401); // TOTP pending
    expect((await post('/api/admin/auth/totp', { code: '000000' }, o.cookie)).statusCode).toBe(401);
    expect((await post('/api/admin/auth/totp', { code: totpAt(enrollment.secret, new Date()) }, o.cookie)).json().role).toBe('owner');
    expect((await get('/api/admin/me', o.cookie)).json().role).toBe('owner');

    const v = await signIn(viewer, '/api/admin/auth');
    await post('/api/admin/auth/totp', { code: totpAt(v.res.json().enrollment.secret, new Date()) }, v.cookie);
    expect((await get('/api/admin/admins', v.cookie)).json().data).toHaveLength(2);
    const forbidden = await post('/api/admin/admins', { address: `0x${'1'.repeat(40)}`, role: 'viewer' }, v.cookie);
    expect(forbidden.statusCode).toBe(403);
    expect((await post('/api/admin/admins', { address: `0x${'1'.repeat(40)}`, role: 'viewer' }, o.cookie)).statusCode).toBe(201);

    const audit = (await get('/api/admin/audit?limit=50', v.cookie)).json();
    const acts = audit.data.map((a: { action: string }) => a.action);
    expect(acts).toEqual(expect.arrayContaining(['admin.add', 'admin.totp_enrolled', 'admin.login_denied', 'admin.bootstrap']));

    // user session cookies don't grant admin access and vice versa
    const user = await signIn(owner);
    expect((await get('/api/admin/me', user.cookie)).statusCode).toBe(401);
    expect((await get('/api/me', o.cookie)).statusCode).toBe(401);
  });

  it('password + TOTP login when configured; wrong credentials are refused and rate-limited', async () => {
    expect((await get('/api/admin/auth/methods')).json()).toEqual({ wallet: true, password: false });
    expect((await post('/api/admin/auth/password', { username: 'admin', password: 'x' })).statusCode).toBe(403);

    const password = randomBytes(18).toString('base64url');
    await admin.configurePasswordLogin({ username: 'Admin', passwordHash: await hashAdminPassword(password), role: 'owner' });
    expect((await get('/api/admin/auth/methods')).json().password).toBe(true);

    expect((await post('/api/admin/auth/password', { username: 'admin', password: 'wrong' })).statusCode).toBe(401);
    expect((await post('/api/admin/auth/password', { username: 'someone', password })).statusCode).toBe(401);

    const res = await post('/api/admin/auth/password', { username: ' ADMIN ', password });
    expect(res.statusCode).toBe(200);
    const set = res.headers['set-cookie'];
    const cookie = ((Array.isArray(set) ? set[0] : set) ?? '').split(';')[0]!;
    const { enrollment } = res.json();
    expect(enrollment.otpauth_uri).toMatch(/^otpauth:/);
    expect((await get('/api/admin/me', cookie)).statusCode).toBe(401); // the password alone is not enough
    expect((await post('/api/admin/auth/totp', { code: totpAt(enrollment.secret, new Date()) }, cookie)).json().role).toBe('owner');
    expect((await get('/api/admin/me', cookie)).json().role).toBe('owner');

    // the hash, not the password, is what the service holds; repeated failures lock the form
    for (let i = 0; i < 10; i++) await post('/api/admin/auth/password', { username: 'admin', password: `nope${i}` });
    expect((await post('/api/admin/auth/password', { username: 'admin', password })).statusCode).toBe(429);
  });

  it('password-only sign-in (TOTP off) and the owner-only token CA setting', async () => {
    const password = randomBytes(18).toString('base64url');
    await admin.configurePasswordLogin({ username: 'admin', passwordHash: await hashAdminPassword(password), role: 'owner', requireTotp: false });
    const res = await post('/api/admin/auth/password', { username: 'admin', password });
    expect(res.json()).toEqual({ totp_required: false });
    const set = res.headers['set-cookie'];
    const cookie = ((Array.isArray(set) ? set[0] : set) ?? '').split(';')[0]!;
    expect((await get('/api/admin/me', cookie)).json().role).toBe('owner');

    expect((await get('/api/token')).json()).toEqual({ token: null });
    const ca = { address: `0x${'ab'.repeat(20)}`, chain_id: 4663, chain_name: 'Robinhood Chain', explorer_url: 'https://explorer.example' };
    expect((await app.inject({ method: 'PUT', url: '/api/admin/token', payload: ca, headers: { origin: ORIGIN } })).statusCode).toBe(401); // not signed in
    const bad = await app.inject({ method: 'PUT', url: '/api/admin/token', payload: { ...ca, address: '0x123' }, headers: { origin: ORIGIN, cookie } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'PUT', url: '/api/admin/token', payload: ca, headers: { origin: ORIGIN, cookie } });
    expect(ok.statusCode).toBe(200);
    expect((await get('/api/token')).json().token).toEqual(ca);

    // a viewer can read but not change it
    const viewer = privateKeyToAccount(generatePrivateKey());
    await admin.bootstrap([{ address: viewer.address, role: 'viewer' }]);
    const v = await signIn(viewer, '/api/admin/auth');
    await post('/api/admin/auth/totp', { code: totpAt(v.res.json().enrollment.secret, new Date()) }, v.cookie);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/token', payload: ca, headers: { origin: ORIGIN, cookie: v.cookie } })).statusCode).toBe(403);

    const audit = (await get('/api/admin/audit?limit=50', cookie)).json();
    expect(audit.data.map((a: { action: string }) => a.action)).toContain('token.update');
  });
});
