import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { adminUsers, auditLog } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { Hmacer, LocalKms } from '@gw/crypto';
import { AdminService, parseAdminBootstrap, totpAt } from '../src/index.ts';

let h: TestDb;
const hmac = new Hmacer(randomBytes(32).toString('base64'));
const kms = new LocalKms(randomBytes(32).toString('base64'));
let clock = new Date('2026-11-27T10:00:00Z');
const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
const ctx = { ip: '192.0.2.10', userAgent: 'test' };
const addr = () => `0x${randomBytes(20).toString('hex')}`;
let svc: AdminService;

beforeAll(async () => {
  h = await createTestDb();
  svc = new AdminService(h.db, kms, hmac, {}, () => clock);
});
afterAll(async () => {
  await h?.close();
});

/** Full login: SIWE already verified -> startLogin -> TOTP. Returns token + secret. */
async function login(address: string, secret?: string) {
  const r = await svc.startLogin(address, ctx);
  const s = secret ?? r.enrollment!.secret;
  advance(30_000); // each login uses a fresh TOTP step
  await svc.verifyTotp(r.token, totpAt(s, clock));
  return { token: r.token, secret: s };
}

const actions = async () => (await h.db.select({ a: auditLog.action }).from(auditLog)).map((r) => r.a);

describe('admin auth (wallet + mandatory TOTP)', () => {
  it('parses ADMIN_BOOTSTRAP', () => {
    expect(parseAdminBootstrap('0x' + 'a'.repeat(40) + ':owner')).toHaveLength(1);
    expect(() => parseAdminBootstrap('0x12:owner')).toThrow();
    expect(() => parseAdminBootstrap('0x' + 'a'.repeat(40) + ':root')).toThrow();
    expect(parseAdminBootstrap(undefined)).toEqual([]);
  });

  it('denies non-allow-listed wallets and audits the attempt', async () => {
    await expect(svc.startLogin(addr(), ctx)).rejects.toMatchObject({ status: 403 });
    expect(await actions()).toContain('admin.login_denied');
  });

  it('enrolls TOTP on first login; session is useless until TOTP passes', async () => {
    const owner = addr();
    await svc.bootstrap([{ address: owner, role: 'owner' }]);
    await svc.bootstrap([{ address: owner, role: 'viewer' }]); // idempotent, never downgrades
    const r = await svc.startLogin(owner, ctx);
    expect(r.enrollment?.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    await expect(svc.authenticate(r.token)).rejects.toMatchObject({ status: 401 });
    const code = totpAt(r.enrollment!.secret, clock);
    const p = await svc.verifyTotp(r.token, code);
    expect(p.role).toBe('owner');
    expect((await svc.authenticate(r.token)).adminId).toBe(p.adminId);
    // secret stored encrypted only
    const [row] = await h.db.select().from(adminUsers).where(eq(adminUsers.id, p.adminId));
    expect(row!.totpSecretEnc).not.toContain(r.enrollment!.secret);
    expect(row!.totpEnrolledAt).not.toBeNull();
    expect(await actions()).toContain('admin.totp_enrolled');

    // second login: no re-enrollment, and the same code cannot be replayed
    const r2 = await svc.startLogin(owner, ctx);
    expect(r2.enrollment).toBeUndefined();
    await expect(svc.verifyTotp(r2.token, code)).rejects.toMatchObject({ code: 'invalid_totp' });
    advance(30_000);
    await svc.verifyTotp(r2.token, totpAt(r.enrollment!.secret, clock));
    expect(await actions()).toContain('admin.login');
  });

  it('locks the session after 5 wrong codes', async () => {
    const a = addr();
    await svc.bootstrap([{ address: a, role: 'viewer' }]);
    const r = await svc.startLogin(a, ctx);
    for (let i = 0; i < 5; i++) await expect(svc.verifyTotp(r.token, '000000')).rejects.toMatchObject({ status: 401 });
    advance(30_000);
    await expect(svc.verifyTotp(r.token, totpAt(r.enrollment!.secret, clock))).rejects.toMatchObject({ status: 401 });
    expect(await actions()).toContain('admin.totp_lockout');
  });

  it('pending sessions expire if TOTP is not completed in time', async () => {
    const a = addr();
    await svc.bootstrap([{ address: a, role: 'viewer' }]);
    const r = await svc.startLogin(a, ctx);
    advance(svc.config.totpWindowMs + 1);
    await expect(svc.verifyTotp(r.token, totpAt(r.enrollment!.secret, clock))).rejects.toMatchObject({ status: 401 });
  });

  it('enforces roles, audits management actions, protects the last owner', async () => {
    const ownerAddr = addr();
    const viewerAddr = addr();
    await svc.bootstrap([{ address: ownerAddr, role: 'owner' }, { address: viewerAddr, role: 'viewer' }]);
    const owner = await login(ownerAddr);
    const viewer = await login(viewerAddr);
    const op = await svc.authenticate(owner.token, 'owner');
    await expect(svc.authenticate(viewer.token, 'operator')).rejects.toMatchObject({ status: 403 });

    const added = await svc.addAdmin(op, addr(), 'operator');
    await expect(svc.addAdmin(op, viewerAddr, 'viewer')).rejects.toMatchObject({ status: 400 });
    await expect(svc.updateAdmin(op, op.adminId, { role: 'viewer' })).rejects.toMatchObject({ status: 400 });

    // disabling an admin kills their sessions immediately
    const vp = await svc.authenticate(viewer.token);
    await svc.updateAdmin(op, vp.adminId, { disabled: true });
    await expect(svc.authenticate(viewer.token)).rejects.toMatchObject({ status: 401 });
    await svc.updateAdmin(op, added.id, { role: 'viewer', resetTotp: true });

    const acts = await actions();
    expect(acts).toEqual(expect.arrayContaining(['admin.add', 'admin.update']));
    const page = await svc.auditPage(2);
    expect(page).toHaveLength(2);
    expect(page[0]!.id > page[1]!.id).toBe(true);
  });

  it('idle admin sessions expire', async () => {
    const a = addr();
    await svc.bootstrap([{ address: a, role: 'viewer' }]);
    const s = await login(a);
    advance(svc.config.idleTtlMs + 1);
    await expect(svc.authenticate(s.token)).rejects.toMatchObject({ status: 401 });
  });
});
