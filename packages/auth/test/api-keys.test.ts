import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { apiKeys } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { Hmacer, LocalKms } from '@gw/crypto';
import { checkInvariants, InsufficientFundsError, Ledger } from '@gw/ledger';
import { AccountService, ApiKeyService, apiKeyCloseHook, ipAllowed, modelAllowed, normalizeCidrs } from '../src/index.ts';

let h: TestDb;
let ledger: Ledger;
let keys: ApiKeyService;
let accts: AccountService;
const hmac = new Hmacer(randomBytes(32).toString('base64'));
const IP = '198.51.100.7';

beforeAll(async () => {
  h = await createTestDb();
  ledger = new Ledger(h.db, { closeHooks: [apiKeyCloseHook] });
  await ledger.ensureSystemAccounts();
  keys = new ApiKeyService(h.db, hmac, { prefix: 'gw' });
  accts = new AccountService(h.db, new LocalKms(randomBytes(32).toString('base64')), hmac);
});
afterAll(async () => {
  await h?.close();
});

const user = async (deposit = 0n) => {
  const { id } = await accts.findOrCreate(`0x${randomBytes(20).toString('hex')}`);
  if (deposit > 0n) await ledger.deposit({ accountId: id, amount: deposit, idemKey: randomBytes(8).toString('hex') });
  return id;
};

describe('key lifecycle', () => {
  it('creates gw_live_ + 43 base62 chars, stores only the HMAC, authenticates', async () => {
    const u = await user();
    const { key, view } = await keys.create(u, { name: 'prod' });
    expect(key).toMatch(/^gw_live_[0-9A-Za-z]{43}$/);
    expect(view.prefix).toBe(key.slice(0, 14));
    const [row] = await h.db.select().from(apiKeys).where(eq(apiKeys.id, view.id));
    expect(JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(key.slice(14));
    expect(await keys.authenticate(key, { ip: IP })).toMatchObject({ keyId: view.id, accountId: u });
  });

  it('unknown, malformed, revoked and expired keys fail with 401', async () => {
    const u = await user();
    const { key, view } = await keys.create(u, { name: 'k' });
    for (const bad of [undefined, 'garbage', `gw_live_${'A'.repeat(43)}`, `sk_live_${key.slice(8)}`]) {
      await expect(keys.authenticate(bad, { ip: IP })).rejects.toMatchObject({ status: 401, message: 'Invalid API key' });
    }
    await keys.revoke(u, view.id);
    await expect(keys.authenticate(key, { ip: IP })).rejects.toMatchObject({ status: 401 });

    let clock = new Date();
    const timed = new ApiKeyService(h.db, hmac, { prefix: 'gw', now: () => clock });
    const k2 = await timed.create(u, { name: 'temp', expiresAt: new Date(clock.getTime() + 60_000) });
    expect(await timed.authenticate(k2.key, { ip: IP })).toBeTruthy();
    clock = new Date(clock.getTime() + 61_000);
    await expect(timed.authenticate(k2.key, { ip: IP })).rejects.toMatchObject({ code: 'api_key_expired' });
  });

  it('enforces IP CIDR and model allow-lists', async () => {
    const u = await user();
    const { key } = await keys.create(u, { name: 'locked', allowedIpsCidr: ['198.51.100.0/24', '2001:db8::/32'], allowedModels: ['mock/chat-small', 'acme/*'] });
    expect(await keys.authenticate(key, { ip: '198.51.100.200', model: 'acme/x-1' })).toBeTruthy();
    expect(await keys.authenticate(key, { ip: '2001:db8::1', model: 'mock/chat-small' })).toBeTruthy();
    await expect(keys.authenticate(key, { ip: '203.0.113.1' })).rejects.toMatchObject({ code: 'ip_not_allowed' });
    await expect(keys.authenticate(key, { ip: IP, model: 'mock/chat-large' })).rejects.toMatchObject({ code: 'model_not_allowed' });
  });

  it('validates settings', async () => {
    const u = await user();
    await expect(keys.create(u, { name: '' })).rejects.toMatchObject({ status: 400 });
    await expect(keys.create(u, { name: 'x', allowedIpsCidr: ['10.0.0.0/33'] })).rejects.toMatchObject({ status: 400 });
    await expect(keys.create(u, { name: 'x', allowedIpsCidr: ['not-an-ip'] })).rejects.toMatchObject({ status: 400 });
    await expect(keys.create(u, { name: 'x', cap: 0n })).rejects.toMatchObject({ status: 400 });
    await expect(keys.create(u, { name: 'x', expiresAt: new Date(Date.now() - 1) })).rejects.toMatchObject({ status: 400 });
    expect(normalizeCidrs(['10.1.2.3', '2001:DB8::/48'])).toEqual(['10.1.2.3/32', '2001:db8::/48']);
  });

  it('other accounts cannot read, update, revoke or rotate my key', async () => {
    const me = await user();
    const them = await user();
    const { view } = await keys.create(me, { name: 'mine' });
    await expect(keys.get(them, view.id)).rejects.toMatchObject({ status: 404 });
    await expect(keys.update(them, view.id, { name: 'x' })).rejects.toMatchObject({ status: 404 });
    await expect(keys.revoke(them, view.id)).rejects.toMatchObject({ status: 404 });
    await expect(keys.rotate(them, view.id)).rejects.toMatchObject({ status: 404 });
  });

  it('rotation: new key works, old key works only during grace, spent carries over', async () => {
    const u = await user(1_000_000n);
    let clock = new Date();
    const svc = new ApiKeyService(h.db, hmac, { prefix: 'gw', now: () => clock });
    const old = await svc.create(u, { name: 'r', cap: 500_000n, rpmLimit: 60 });
    const ctx = await svc.authenticate(old.key, { ip: IP });
    const hold = await svc.holdForKey(ledger, { key: ctx, amount: 100_000n, idemKey: 'rot-1' });
    await ledger.settle({ holdId: hold.holdId, cost: 40_000n });

    const fresh = await svc.rotate(u, old.view.id, 60);
    expect(fresh.view).toMatchObject({ cap: 500_000n, rpmLimit: 60, spent: 40_000n, rotatedFrom: old.view.id });
    expect(await svc.authenticate(fresh.key, { ip: IP })).toBeTruthy();
    expect(await svc.authenticate(old.key, { ip: IP })).toBeTruthy();
    clock = new Date(clock.getTime() + 61_000);
    await expect(svc.authenticate(old.key, { ip: IP })).rejects.toMatchObject({ status: 401 });
    expect(await svc.authenticate(fresh.key, { ip: IP })).toBeTruthy();
  });

  it('cannot lower the cap below spent + reserved', async () => {
    const u = await user(1_000_000n);
    const { key, view } = await keys.create(u, { name: 'c', cap: 300_000n });
    const ctx = await keys.authenticate(key, { ip: IP });
    await keys.holdForKey(ledger, { key: ctx, amount: 200_000n, idemKey: `cap-${view.id}` });
    await expect(keys.update(u, view.id, { cap: 100_000n })).rejects.toMatchObject({ status: 400 });
    expect((await keys.update(u, view.id, { cap: 250_000n })).cap).toBe(250_000n);
  });
});

describe('spend cap + ledger atomicity', () => {
  it('settle/release/expiry move reserved -> spent through the ledger close hook', async () => {
    const u = await user(1_000_000n);
    const { key, view } = await keys.create(u, { name: 'h', cap: 900_000n });
    const ctx = await keys.authenticate(key, { ip: IP });
    const a = await keys.holdForKey(ledger, { key: ctx, amount: 300_000n, idemKey: 'a' + view.id });
    const b = await keys.holdForKey(ledger, { key: ctx, amount: 200_000n, idemKey: 'b' + view.id });
    await keys.holdForKey(ledger, { key: ctx, amount: 100_000n, idemKey: 'c' + view.id, ttlMs: 1 });
    expect(await keys.get(u, view.id)).toMatchObject({ reserved: 600_000n, spent: 0n });

    await ledger.settle({ holdId: a.holdId, cost: 120_000n });
    await ledger.settle({ holdId: a.holdId, cost: 120_000n }); // replay: no double count
    await ledger.release({ holdId: b.holdId });
    await new Promise((r) => setTimeout(r, 5));
    await ledger.releaseExpired();
    expect(await keys.get(u, view.id)).toMatchObject({ reserved: 0n, spent: 120_000n });
    expect(await ledger.balance(u)).toEqual({ available: 880_000n, held: 0n });
  });

  it('cap rejection leaves no hold and no balance change; revoked key cannot reserve', async () => {
    const u = await user(1_000_000n);
    const { key, view } = await keys.create(u, { name: 'tight', cap: 100_000n });
    const ctx = await keys.authenticate(key, { ip: IP });
    await expect(keys.holdForKey(ledger, { key: ctx, amount: 100_001n, idemKey: 'x' + view.id })).rejects.toMatchObject({ code: 'key_spend_cap_reached' });
    expect(await ledger.balance(u)).toEqual({ available: 1_000_000n, held: 0n });
    await keys.revoke(u, view.id);
    await expect(keys.holdForKey(ledger, { key: ctx, amount: 1n, idemKey: 'y' + view.id })).rejects.toMatchObject({ code: 'key_spend_cap_reached' });
  });

  it('property: concurrent holds never exceed key cap nor account balance', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.array(fc.bigInt({ min: 1n, max: 200_000n }), { minLength: 2, maxLength: 25 }),
        async (deposit, cap, asks) => {
          const u = await user(deposit);
          const { key, view } = await keys.create(u, { name: 'p', cap });
          const ctx = await keys.authenticate(key, { ip: IP });
          const rs = await Promise.allSettled(
            asks.map((amt, i) => keys.holdForKey(ledger, { key: ctx, amount: amt, idemKey: `${view.id}:${i}` })),
          );
          for (const r of rs) {
            if (r.status === 'rejected') {
              const e = r.reason as { code?: string };
              expect(e instanceof InsufficientFundsError || e.code === 'key_spend_cap_reached').toBe(true);
            }
          }
          const granted = rs.flatMap((r) => (r.status === 'fulfilled' ? [r.value.amount] : [])).reduce((s, x) => s + x, 0n);
          expect(granted <= cap && granted <= deposit).toBe(true);
          expect((await keys.get(u, view.id)).reserved).toBe(granted);
        },
      ),
      { numRuns: 15 },
    );
    expect((await checkInvariants(h.db)).ok).toBe(true);
  });
});

describe('helpers', () => {
  it('ipAllowed / modelAllowed', () => {
    expect(ipAllowed('10.0.0.5', null)).toBe(true);
    expect(ipAllowed('10.0.0.5', ['10.0.0.0/8'])).toBe(true);
    expect(ipAllowed('11.0.0.5', ['10.0.0.0/8'])).toBe(false);
    expect(ipAllowed('garbage', ['10.0.0.0/8'])).toBe(false);
    expect(modelAllowed('a/b', ['a/*'])).toBe(true);
    expect(modelAllowed('ab/c', ['a/*'])).toBe(false);
  });
});
