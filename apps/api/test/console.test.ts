import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { decodeFunctionData, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { AccountService, AdminService, ApiKeyService, apiKeyCloseHook, MemoryNonceStore, SessionService, SiweVerifier, totpAt } from '@gw/auth';
import { mockChainRegistry } from '@gw/auth/testing';
import { MerkleCreditDistributorAbi } from '@gw/chain';
import { Hmacer, LocalKms } from '@gw/crypto';
import { accounts, assets, calls, chains, deposits, holderEpochs, holderRewards, modelPrices, stakes } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { checkInvariants, Ledger } from '@gw/ledger';
import { createLogger, Readiness } from '@gw/observability';
import { MemoryRateLimiter } from '@gw/router';
import { usdToMicro } from '@gw/shared';
import { PauseSwitches } from '@gw/transparency';
import { buildApiApp } from '../src/app.ts';
import { toCsv } from '../src/routes/console.ts';
import { PromoService } from '../src/services/promo.ts';

const ORIGIN = 'http://localhost:3000';
const DOMAIN = 'localhost:3000';
const rep = { tx: 0, first: undefined as Date | undefined };
let h: TestDb;
let app: ReturnType<typeof buildApiApp>;
let ledger: Ledger;
let admin: AdminService;
let acctSvc: AccountService;

beforeAll(async () => {
  h = await createTestDb();
  const hmac = new Hmacer(randomBytes(32).toString('base64'));
  const kms = new LocalKms(randomBytes(32).toString('base64'));
  ledger = new Ledger(h.db, { closeHooks: [apiKeyCloseHook] });
  await ledger.ensureSystemAccounts();
  admin = new AdminService(h.db, kms, hmac);
  acctSvc = new AccountService(h.db, kms, hmac);
  app = buildApiApp({
    logger: createLogger({ service: 'api', destination: new Writable({ write: (_c, _e, cb) => cb() }) }),
    readiness: new Readiness(),
    buildSha: 'test',
    db: h.db,
    ledger,
    siwe: new SiweVerifier({ chains: mockChainRegistry(), nonces: new MemoryNonceStore(), config: { domain: DOMAIN, allowedOrigins: [ORIGIN] } }),
    accounts: acctSvc,
    sessions: new SessionService(h.db, hmac),
    keys: new ApiKeyService(h.db, hmac, { prefix: 'gw' }),
    admin,
    promo: new PromoService({ db: h.db, ledger, hmac, accounts: acctSvc, reputation: { txCount: async () => rep.tx, firstActivity: async () => rep.first } }),
    rewards: {
      claimData: async (_a: string, epoch: bigint) =>
        epoch === 7n ? { chainId: 31337, distributor: `0x${'d'.repeat(40)}` as Hex, account: `0x${'a'.repeat(40)}` as Hex, epoch, amountMicroUsd: 1234n, proof: [`0x${'1'.repeat(64)}` as Hex] } : undefined,
    },
    limiter: new MemoryRateLimiter(),
    ipHash: (ip) => hmac.hex('ip', ip, 'test'),
    pauses: new PauseSwitches(h.db, { ttlMs: 0 }),
    http: { allowedOrigins: [ORIGIN], cookieSecure: true, trustProxy: false },
  });
  await app.ready();
}, 120_000);
afterAll(async () => {
  await app?.close();
  await h?.close();
});

const UA = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0';
const req = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, cookie?: string, payload?: unknown) =>
  app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}), headers: { origin: ORIGIN, 'user-agent': UA, ...(cookie ? { cookie } : {}) } });

async function signIn(acct: PrivateKeyAccount, base = '/api/auth') {
  const { nonce } = (await req('POST', `${base}/nonce`, undefined, {})).json();
  const message = createSiweMessage({ address: acct.address, chainId: 31337, domain: DOMAIN, nonce, uri: ORIGIN, version: '1', issuedAt: new Date() });
  const res = await req('POST', `${base}/verify`, undefined, { message, signature: await acct.signMessage({ message }) });
  const set = res.headers['set-cookie'];
  return { res, cookie: ((Array.isArray(set) ? set[0] : set) ?? '').split(';')[0]! };
}
async function newUser() {
  const s = await signIn(privateKeyToAccount(generatePrivateKey()));
  const me = (await req('GET', '/api/me', s.cookie)).json();
  return { cookie: s.cookie, id: me.id as string };
}
let adminCookie = '';
async function ensureAdmin() {
  if (adminCookie) return adminCookie;
  const owner = privateKeyToAccount(generatePrivateKey());
  await admin.bootstrap([{ address: owner.address, role: 'owner' }]);
  const o = await signIn(owner, '/api/admin/auth');
  await req('POST', '/api/admin/auth/totp', o.cookie, { code: totpAt(o.res.json().enrollment.secret, new Date()) });
  adminCookie = o.cookie;
  return adminCookie;
}

describe('OpenAPI 3.1', () => {
  it('documents every /api route from the same zod schemas the handlers use', async () => {
    expect(app.openapi.undocumented()).toEqual([]);
    const r = await req('GET', '/api/openapi.json');
    expect(r.statusCode).toBe(200);
    const spec = r.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/api/usage', '/api/activity', '/api/staking', '/api/rewards/{epoch}/claim', '/api/promo/redeem', '/api/keys/{id}/rotate', '/api/admin/models/{id}/prices', '/api/admin/pauses/{name}', '/api/receipts/{callId}/proof', '/api/status']));
    expect(spec.paths['/api/keys'].post.requestBody.content['application/json'].schema.properties).toHaveProperty('cap_usd');
    expect(spec.paths['/api/usage'].get.parameters.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(['from', 'to', 'group_by', 'format']));
    expect(spec.paths['/api/usage'].get.responses['200'].content).toHaveProperty('text/csv');
    expect(spec.paths['/api/admin/routes'].put['x-min-admin-role']).toBe('operator');
    for (const ops of Object.values(spec.paths) as Array<Record<string, { responses: object; security: unknown[]; operationId: string }>>) {
      for (const op of Object.values(ops)) {
        expect(op.responses).toHaveProperty('default');
        expect(Array.isArray(op.security)).toBe(true);
      }
    }
    const ids = (Object.values(spec.paths) as Array<Record<string, { operationId: string }>>).flatMap((o) => Object.values(o).map((x) => x.operationId));
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('usage & activity', () => {
  it('aggregates usage by day/model/key and exports CSV safely', async () => {
    const u = await newUser();
    const k1 = randomUUID();
    const day = (n: number) => new Date(Date.now() - n * 86_400_000);
    const mk = (createdAt: Date, model: string, keyId: string, cost: string, status: 'ok' | 'failed_free' = 'ok') => ({ id: randomUUID(), accountId: u.id, keyId, modelId: model, kind: 'chat' as const, tokIn: 10, tokOut: 5, cost: usdToMicro(cost), priceVersion: 1, status, source: 'key' as const, createdAt });
    await h.db.insert(calls).values([mk(day(1), 'm/a', k1, '0.10'), mk(day(1), 'm/a', k1, '0.20'), mk(day(1), '=HYPERLINK("x")', k1, '0.05'), mk(day(2), 'm/b', k1, '1'), mk(day(2), 'm/b', k1, '9', 'failed_free'), mk(day(40), 'm/old', k1, '5')]);
    const r = (await req('GET', '/api/usage?group_by=model', u.cookie)).json();
    expect(r.total_usd).toBe('1.350000');
    expect(r.data.find((x: { model: string }) => x.model === 'm/a')).toMatchObject({ calls: 2, input_tokens: 20, cost_usd: '0.300000' });
    expect(r.data.find((x: { model: string }) => x.model === 'm/b')).toMatchObject({ calls: 1 }); // failed-free isn't billed usage
    const byDay = (await req('GET', `/api/usage?group_by=day,model&key_id=${k1}`, u.cookie)).json();
    expect(byDay.data).toHaveLength(3);
    expect((await req('GET', '/api/usage?from=2020-01-01T00:00:00Z', u.cookie)).statusCode).toBe(400); // > 31 days

    const csv = await req('GET', '/api/usage?group_by=model&format=csv', u.cookie);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="usage-/);
    expect(csv.body.split('\r\n')[0]).toBe('model,calls,input_tokens,output_tokens,units,cost_usd');
    expect(csv.body).toContain(`"'=HYPERLINK(""x"")"`); // formula neutralised AND quoted
    expect(toCsv(['a'], [['-1.5'], ['+cmd'], ['plain']])).toBe("a\r\n-1.5\r\n'+cmd\r\nplain\r\n");

    const other = await newUser();
    expect((await req('GET', '/api/usage', other.cookie)).json().data).toEqual([]); // strictly per account
  });

  it('activity shows net balance changes (no internal hold moves), newest first, with a stable cursor', async () => {
    const u = await newUser();
    await ledger.deposit({ accountId: u.id, amount: usdToMicro('10'), idemKey: `act-${u.id}` });
    for (let i = 0; i < 3; i++) {
      const hld = await ledger.hold({ accountId: u.id, amount: usdToMicro('1'), idemKey: `act-h-${u.id}-${i}`, meta: { callId: `c${i}`, model: 'm/a', secretUpstream: 'x' } });
      await ledger.settle({ holdId: hld.holdId, cost: usdToMicro('0.25'), meta: { callId: `c${i}` } });
    }
    const p1 = (await req('GET', '/api/activity?limit=2', u.cookie)).json();
    expect(p1.data.map((x: { type: string }) => x.type)).toEqual(['settle', 'settle']);
    expect(p1.data[0].amount_usd).toBe('-0.250000');
    expect(JSON.stringify(p1)).not.toContain('secretUpstream');
    const p2 = (await req('GET', `/api/activity?limit=2&before=${p1.next_before}`, u.cookie)).json();
    expect(p2.data.map((x: { type: string; amount_usd: string }) => [x.type, x.amount_usd])).toEqual([['settle', '-0.250000'], ['deposit', '10.000000']]);
    expect(p2.next_before).not.toBeNull();
    const p3 = (await req('GET', `/api/activity?limit=2&before=${p2.next_before}`, u.cookie)).json();
    expect(p3.data).toEqual([]);
  });
});

describe('staking & rewards', () => {
  it('positions, recent TWAB share, projection, reward list and claim calldata', async () => {
    const u = await newUser();
    const peer = await newUser();
    await h.db.insert(stakes).values([
      { chainId: 31337, positionId: 1n, ownerHmac: 'x', accountId: u.id, amountRaw: 100n * 10n ** 18n, tier: 0, weight: 100n * 10n ** 18n, sinceBlock: 5n, state: 'active' },
      { chainId: 31337, positionId: 2n, ownerHmac: 'y', accountId: peer.id, amountRaw: 150n * 10n ** 18n, tier: 2, weight: 300n * 10n ** 18n, sinceBlock: 6n, state: 'active' },
    ]);
    await h.db.insert(holderEpochs).values({ epoch: 7n, chainId: 31337, startTs: 0n, endTs: 3600n, poolUsdMicro: 4_000_000n, allocated: 4_000_000n, totalWeight: 400n * 10n ** 18n * 3600n, eligible: 2, merkleRoot: '0xroot', status: 'posted' });
    await h.db.insert(holderRewards).values({ epoch: 7n, accountId: u.id, weight: 100n * 10n ** 18n * 3600n, amount: 1_000_000n });
    const s = (await req('GET', '/api/staking', u.cookie)).json();
    expect(s).toMatchObject({ active_weight_raw: (100n * 10n ** 18n).toString(), share_of_active_weight_bps: 2500, projected_hourly_credit_usd: '1.000000' });
    expect(s.recent_epochs[0]).toMatchObject({ epoch: '7', twab_weight_raw: (100n * 10n ** 18n).toString(), share_bps: 2500, credit_usd: '1.000000' });

    const rw = (await req('GET', '/api/rewards', u.cookie)).json();
    expect(rw.data[0]).toMatchObject({ epoch: '7', amount_usd: '1.000000', claimed: false, epoch_status: 'posted' });
    const c = (await req('GET', '/api/rewards/7/claim', u.cookie)).json();
    const decoded = decodeFunctionData({ abi: MerkleCreditDistributorAbi, data: c.calldata });
    expect(decoded.functionName).toBe('claim');
    expect(decoded.args?.[2]).toBe(1234n);
    expect((await req('GET', '/api/rewards/8/claim', u.cookie)).statusCode).toBe(404);
  });
});

describe('promo codes', () => {
  it('one per wallet, capped, sybil rules, uniform "invalid" answers, brute-force limited, pausable', async () => {
    const ac = await ensureAdmin();
    const early = await newUser();
    const create = async (body: Record<string, unknown>) => req('POST', '/api/admin/promo', ac, body);
    const basic = await create({ label: 'launch', amount_usd: '2.50', max_redemptions: 2 });
    expect(basic.statusCode).toBe(201);
    const { code } = basic.json();
    expect(code).toMatch(/^[A-Z0-9-]{6,40}$/);
    expect(JSON.stringify((await req('GET', '/api/admin/promo', ac)).json())).not.toContain(code); // only the HMAC is stored

    const a = await newUser();
    expect((await req('POST', '/api/promo/redeem', a.cookie, { code: code.toLowerCase() })).json()).toEqual({ credited_usd: '2.500000' });
    expect((await req('POST', '/api/promo/redeem', a.cookie, { code })).json().error.code).toBe('promo_already_redeemed');
    expect((await req('POST', '/api/promo/redeem', early.cookie, { code })).statusCode).toBe(200);
    expect((await req('POST', '/api/promo/redeem', (await newUser()).cookie, { code })).json().error.code).toBe('promo_exhausted');
    expect((await ledger.balance(a.id)).available).toBe(usdToMicro('2.5'));

    const bogus = await req('POST', '/api/promo/redeem', a.cookie, { code: 'NOPE-NOPE' });
    expect(bogus.statusCode).toBe(404);
    expect(bogus.json().error.code).toBe('invalid_promo');

    const sybil = (await create({ label: 'og', amount_usd: '1', max_redemptions: 100, sybil_rules: { min_tx_count: 5, min_wallet_age_days: 30, chain_id: 31337, account_created_before_code: true } })).json().code;
    expect((await create({ label: 'bad', amount_usd: '1', max_redemptions: 1, sybil_rules: { min_tx_count: 5 } })).statusCode).toBe(400); // wallet rules need chain_id
    const fresh = await newUser(); // created after the code
    expect((await req('POST', '/api/promo/redeem', fresh.cookie, { code: sybil })).json().error.code).toBe('promo_not_eligible');
    rep.tx = 2;
    expect((await req('POST', '/api/promo/redeem', early.cookie, { code: sybil })).json().error.message).toMatch(/at least 5 transactions/);
    rep.tx = 9;
    rep.first = new Date(Date.now() - 3 * 86_400_000);
    expect((await req('POST', '/api/promo/redeem', early.cookie, { code: sybil })).json().error.message).toMatch(/30 days/);
    rep.first = new Date(Date.now() - 90 * 86_400_000);
    expect((await req('POST', '/api/promo/redeem', early.cookie, { code: sybil })).statusCode).toBe(200);

    expect((await req('PUT', '/api/admin/pauses/promo', ac, { paused: true, reason: 'abuse wave' })).statusCode).toBe(200);
    expect((await req('POST', '/api/promo/redeem', a.cookie, { code: sybil })).json().error.code).toBe('paused');
    await req('PUT', '/api/admin/pauses/promo', ac, { paused: false, reason: 'resolved' });

    const spam = await newUser();
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await req('POST', '/api/promo/redeem', spam.cookie, { code: `GUESS-${i}XX` })).statusCode;
    expect(last).toBe(429);
    expect((await checkInvariants(h.db)).ok).toBe(true);
  });
});

describe('admin operations', () => {
  it('catalog + versioned prices, routes, review queue, account status, pauses, audit search', async () => {
    const ac = await ensureAdmin();
    const m = await req('PUT', '/api/admin/models/acme%2Fchat', ac, { name: 'Acme Chat', maker: 'acme', kind: 'chat', context: 8192, tools: true });
    expect(m.statusCode).toBe(200);
    expect(m.json()).toMatchObject({ id: 'acme/chat', version: 1 });
    expect((await req('PUT', '/api/admin/models/acme%2Fchat', ac, { name: 'Acme Chat 2', maker: 'acme', kind: 'chat', context: 8192 })).json().version).toBe(2);
    expect((await req('POST', '/api/admin/models/acme%2Fchat/prices', ac, { in_per_1m_usd: '1', out_per_1m_usd: '2' })).json()).toEqual({ model_id: 'acme/chat', version: 1 });
    expect((await req('POST', '/api/admin/models/acme%2Fchat/prices', ac, { in_per_1m_usd: '0.8', out_per_1m_usd: '1.6', effective_from: new Date(Date.now() + 86_400_000).toISOString() })).json().version).toBe(2);
    expect((await req('POST', '/api/admin/models/acme%2Fchat/prices', ac, { in_per_1m_usd: '0.1234567', out_per_1m_usd: '1' })).statusCode).toBe(400); // > 6 dp
    const v1 = (await h.db.select().from(modelPrices).where(eq(modelPrices.modelId, 'acme/chat'))).find((p) => p.version === 1)!;
    expect(v1.inPer1m).toBe(usdToMicro('1')); // old versions are never edited
    const listed = (await req('GET', '/api/admin/models', ac)).json().data.find((x: { id: string }) => x.id === 'acme/chat');
    expect(listed.prices.map((p: { version: number }) => p.version)).toEqual([2, 1]);

    expect((await req('PUT', '/api/admin/providers/acmeHost', ac, { kind: 'openai_compat', base_url: 'https://api.acme.test/v1' })).statusCode).toBe(200);
    expect((await req('PUT', '/api/admin/routes', ac, { model_id: 'acme/chat', provider_id: 'acmeHost', upstream_model: 'acme-1', cost_in_per_1m_usd: '0.5' })).statusCode).toBe(200);
    expect((await req('PUT', '/api/admin/routes', ac, { model_id: 'nope', provider_id: 'acmeHost', upstream_model: 'x' })).statusCode).toBe(404);
    const prov = (await req('GET', '/api/admin/providers', ac)).json();
    expect(prov.routes.find((r: { model_id: string }) => r.model_id === 'acme/chat')).toMatchObject({ cost_in_per_1m_usd: '0.500000', cost_out_per_1m_usd: '0.000000' });

    // review queue
    const u = await newUser();
    await h.db.insert(chains).values({ chainId: 31337, name: 'L', rpcUrls: ['http://x'], confirmations: 1, blockTimeMs: 1000 }).onConflictDoNothing();
    const [asset] = await h.db.insert(assets).values({ chainId: 31337, address: '0xtoken', symbol: 'TKN', decimals: 18, kind: 'token', priceSource: 'twap', reviewThresholdUsd: 1n }).returning();
    const dep = (ref: string, usd: bigint | null) => ({ ref, accountId: u.id, chainId: 31337, assetId: asset!.id, forwarder: '0xf', amountRaw: 10n, usdMicro: usd, status: 'review' as const, blockNumber: 1n, blockHash: '0xb', txHash: '0xt', logIndex: 0 });
    await h.db.insert(deposits).values([dep('31337:0xt:0', 5_000_000n), dep('31337:0xt:1', null), dep('31337:0xt:2', 1n)]);
    const queue = (await req('GET', '/api/admin/review', ac)).json();
    expect(queue.deposits).toHaveLength(3);
    expect((await req('POST', '/api/admin/deposits/31337:0xt:0/approve', ac, {})).json()).toMatchObject({ credited_usd: '5.000000' });
    expect((await req('POST', '/api/admin/deposits/31337:0xt:0/approve', ac, {})).statusCode).toBe(409); // not in review any more
    expect((await req('POST', '/api/admin/deposits/31337:0xt:1/approve', ac, {})).statusCode).toBe(409); // unpriced needs an explicit amount
    expect((await req('POST', '/api/admin/deposits/31337:0xt:1/approve', ac, { usd: '1.25' })).statusCode).toBe(200);
    expect((await req('POST', '/api/admin/deposits/31337:0xt:2/reject', ac, { note: 'dust spam' })).statusCode).toBe(200);
    expect((await ledger.balance(u.id)).available).toBe(usdToMicro('6.25'));

    expect((await req('POST', `/api/admin/accounts/${u.id}/status`, ac, { status: 'suspended', reason: 'chargeback investigation' })).statusCode).toBe(200);
    expect((await h.db.select().from(accounts).where(eq(accounts.id, u.id)))[0]!.status).toBe('suspended');

    expect((await req('PUT', '/api/admin/pauses/nope', ac, { paused: true, reason: 'xxx' })).statusCode).toBe(404);
    await req('PUT', '/api/admin/pauses/sweeps', ac, { paused: true, reason: 'treasury migration' });
    expect((await req('GET', '/api/admin/pauses', ac)).json().sweeps).toMatchObject({ paused: true, reason: 'treasury migration' });

    const audit = (await req('GET', '/api/admin/audit/search?action=price.', ac)).json();
    expect(audit.data.map((a: { action: string }) => a.action)).toEqual(['price.publish', 'price.publish']);
    const all = (await req('GET', '/api/admin/audit/search?limit=200', ac)).json().data.map((a: { action: string }) => a.action);
    expect(all).toEqual(expect.arrayContaining(['catalog.create', 'catalog.update', 'provider.upsert', 'route.upsert', 'deposit.approve', 'deposit.reject', 'account.suspend', 'pause.on', 'promo.create']));
    expect((await req('GET', '/api/admin/models', u.cookie)).statusCode).toBe(401); // user session is not admin
    expect((await checkInvariants(h.db)).ok).toBe(true);
  });
});

describe('sign-in brute-force protection', () => {
  it('limits SIWE attempts per hashed client IP', async () => {
    let last = 0;
    for (let i = 0; i < 35; i++) last = (await req('POST', '/api/auth/nonce', undefined, {})).statusCode;
    expect(last).toBe(429);
  });
});
