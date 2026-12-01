import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts, sessions } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { Hmacer, LocalKms } from '@gw/crypto';
import { AccountService, deviceLabel, SessionService } from '../src/index.ts';

let h: TestDb;
const hmac = new Hmacer(randomBytes(32).toString('base64'));
const kms = new LocalKms(randomBytes(32).toString('base64'));
let clock = new Date('2026-11-27T00:00:00Z');
const now = () => clock;
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
const ctx = { ip: '198.51.100.7', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36' };

beforeAll(async () => {
  h = await createTestDb();
});
afterAll(async () => {
  await h?.close();
});

const randAddr = () => `0x${randomBytes(20).toString('hex')}`;

describe('accounts', () => {
  it('creates once per address (case-insensitive) and stores no clear address', async () => {
    const svc = new AccountService(h.db, kms, hmac);
    const a = randAddr();
    const [x, y] = await Promise.all([svc.findOrCreate(a), svc.findOrCreate(a.toUpperCase().replace('0X', '0x'))]);
    expect(x.id).toBe(y.id);
    const [row] = await h.db.select().from(accounts).where(eq(accounts.id, x.id));
    expect(JSON.stringify(row)).not.toContain(a.slice(2));
    expect((await svc.get(x.id))!.address).toBe(a);
  });
});

describe('sessions', () => {
  const svc = () => new SessionService(h.db, hmac, {}, now);
  const user = async () => (await new AccountService(h.db, kms, hmac).findOrCreate(randAddr())).id;

  it('stores only the token hash and never the IP/UA', async () => {
    const s = svc();
    const { token, session } = await s.create(await user(), 31337, ctx);
    const [row] = await h.db.select().from(sessions).where(eq(sessions.id, session.id));
    const dump = JSON.stringify(row);
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(ctx.ip);
    expect(dump).not.toContain('Mozilla');
    expect(row!.deviceLabel).toBe('Chrome on Windows');
    expect((await s.authenticate(token))?.session.id).toBe(session.id);
    expect(await s.authenticate('nope')).toBeNull();
    expect(await s.authenticate(undefined)).toBeNull();
  });

  it('rotates after rotateEvery; old token works only during the grace window', async () => {
    const s = svc();
    const { token } = await s.create(await user(), 31337, ctx);
    advance(s.config.rotateEveryMs + 1);
    const r = await s.authenticate(token);
    expect(r?.rotatedToken).toBeDefined();
    const fresh = r!.rotatedToken!;
    expect((await s.authenticate(token))?.rotatedToken).toBeUndefined(); // old still OK in grace, no second rotation
    expect(await s.authenticate(fresh)).not.toBeNull();
    advance(s.config.rotationGraceMs + 1);
    expect(await s.authenticate(token)).toBeNull();
    expect(await s.authenticate(fresh)).not.toBeNull();
  });

  it('concurrent requests during rotation: exactly one rotates, none are logged out', async () => {
    const s = svc();
    const { token } = await s.create(await user(), 31337, ctx);
    advance(s.config.rotateEveryMs + 1);
    const rs = await Promise.all(Array.from({ length: 8 }, () => s.authenticate(token)));
    expect(rs.every((r) => r !== null)).toBe(true);
    expect(rs.filter((r) => r!.rotatedToken).length).toBe(1);
  });

  it('expires on idle and absolute TTL', async () => {
    const s = svc();
    const a = await s.create(await user(), 31337, ctx);
    advance(s.config.idleTtlMs + 1);
    expect(await s.authenticate(a.token)).toBeNull();

    const b = await s.create(await user(), 31337, ctx);
    // keep it active but exceed the absolute lifetime
    for (let t = 0; t < s.config.absoluteTtlMs; t += s.config.idleTtlMs / 2) {
      advance(s.config.idleTtlMs / 2);
      const r = await s.authenticate(b.token);
      if (r?.rotatedToken) b.token = r.rotatedToken;
    }
    advance(1);
    expect(await s.authenticate(b.token)).toBeNull();
  });

  it('lists devices and revokes one / all others / all', async () => {
    const s = svc();
    const u = await user();
    const a = await s.create(u, 31337, ctx);
    const b = await s.create(u, 31337, { ip: '203.0.113.1', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1' });
    const c = await s.create(u, 8453, ctx);
    const list = await s.list(u, a.session.id, ctx);
    expect(list).toHaveLength(3);
    expect(list.find((d) => d.id === a.session.id)).toMatchObject({ current: true, sameNetwork: true });
    expect(list.find((d) => d.id === b.session.id)).toMatchObject({ deviceLabel: 'Safari on iOS', sameNetwork: false });

    expect(await s.revoke(u, c.session.id)).toBe(true);
    expect(await s.revoke('00000000-0000-0000-0000-000000000000', b.session.id)).toBe(false); // not yours
    expect(await s.authenticate(c.token)).toBeNull();
    expect(await s.revokeAll(u, a.session.id)).toBe(1);
    expect(await s.authenticate(a.token)).not.toBeNull();
    expect(await s.authenticate(b.token)).toBeNull();
    expect(await s.revokeAll(u)).toBe(1);
    expect(await s.authenticate(a.token)).toBeNull();
  });

  it('rejects sessions of suspended accounts', async () => {
    const s = svc();
    const u = await user();
    const { token } = await s.create(u, 31337, ctx);
    await h.db.update(accounts).set({ status: 'suspended' }).where(eq(accounts.id, u));
    expect(await s.authenticate(token)).toBeNull();
  });

  it('derives coarse device labels', () => {
    expect(deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0')).toBe('Firefox on Linux');
    expect(deviceLabel('curl/8.0')).toBe('Browser on unknown OS');
  });
});
