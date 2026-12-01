import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { and, desc, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { adminSessions, adminUsers, auditLog, type Db } from '@gw/db';
import { openString, seal, type Hmacer, type Kms } from '@gw/crypto';
import { AppError, Errors } from '@gw/shared';
import { writeAudit } from './audit.ts';
import { contextHashes, type ClientContext } from './client-context.ts';
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp.ts';
import { randomToken } from './tokens.ts';

export type AdminRole = 'owner' | 'operator' | 'viewer';
const RANK: Record<AdminRole, number> = { viewer: 1, operator: 2, owner: 3 };
const TOTP_AAD = 'admin_users.totp_secret_enc';
const MAX_TOTP_FAILURES = 5;

export interface AdminPrincipal {
  adminId: string;
  role: AdminRole;
  sessionId: string;
}

// ---------------------------------------------------------------- password login (optional, TOTP still mandatory)
const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, len: 32 };

/** `scrypt$N$r$p$<salt b64>$<hash b64>` — the only form stored (env ADMIN_PASSWORD_HASH); the password itself never is. */
export async function hashAdminPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(password, salt, SCRYPT.len, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), h.toString('base64')].join('$');
}

async function verifyAdminPassword(stored: string, password: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = await scrypt(password, Buffer.from(salt, 'base64'), want.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return got.length === want.length && timingSafeEqual(got, want);
}

export interface PasswordAdminConfig {
  username: string;
  /** output of hashAdminPassword */
  passwordHash: string;
  role: AdminRole;
  /** Default true. false = the password alone signs in (weaker; the operator's explicit choice, env ADMIN_PASSWORD_TOTP=false). */
  requireTotp?: boolean;
}
const PW_MAX_FAILURES = 10;
const PW_WINDOW_MS = 15 * 60_000;

export interface AdminConfig {
  issuer: string;
  sessionTtlMs: number;
  idleTtlMs: number;
  /** A session that passed SIWE has this long to complete TOTP. */
  totpWindowMs: number;
}

/**
 * Admin auth = wallet (SIWE, allow-listed address) + mandatory TOTP. Every admin action is audited.
 * First login enrolls TOTP; after that the secret can only be reset by an owner.
 */
export class AdminService {
  readonly #db: Db;
  readonly #kms: Kms;
  readonly #hmac: Hmacer;
  readonly #cfg: AdminConfig;
  readonly #now: () => Date;
  #pw: PasswordAdminConfig | undefined;
  #pwFailures: number[] = [];

  constructor(db: Db, kms: Kms, hmac: Hmacer, cfg: Partial<AdminConfig> = {}, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#kms = kms;
    this.#hmac = hmac;
    this.#cfg = { issuer: 'Velum Admin', sessionTtlMs: 8 * 3600_000, idleTtlMs: 30 * 60_000, totpWindowMs: 5 * 60_000, ...cfg };
    this.#now = now;
  }

  get config(): AdminConfig {
    return this.#cfg;
  }

  /** Idempotent allow-list bootstrap (deploy time). Never downgrades or re-enables existing admins. */
  async bootstrap(entries: Array<{ address: string; role: AdminRole }>): Promise<void> {
    for (const e of entries) {
      const addrHmac = this.#hmac.address(e.address);
      const ins = await this.#db.insert(adminUsers).values({ addrHmac, role: e.role }).onConflictDoNothing().returning({ id: adminUsers.id });
      if (ins.length) await writeAudit(this.#db, { actor: 'system', action: 'admin.bootstrap', target: ins[0]!.id, diff: { role: e.role } });
    }
  }

  get passwordLoginEnabled(): boolean {
    return Boolean(this.#pw);
  }

  /**
   * Enable username + password as an alternative first factor (TOTP is still required afterwards).
   * Creates the admin row for that username if missing; an existing row keeps its role, TOTP and disabled state.
   */
  async configurePasswordLogin(cfg: PasswordAdminConfig): Promise<void> {
    if (!cfg.passwordHash.startsWith('scrypt$')) throw new Error('ADMIN_PASSWORD_HASH must be produced by hashAdminPassword');
    this.#pw = cfg;
    this.#pwFailures = [];
    const ins = await this.#db
      .insert(adminUsers)
      .values({ addrHmac: this.#passwordUserKey(cfg.username), role: cfg.role })
      .onConflictDoNothing()
      .returning({ id: adminUsers.id });
    if (ins.length) await writeAudit(this.#db, { actor: 'system', action: 'admin.bootstrap', target: ins[0]!.id, diff: { role: cfg.role, method: 'password' } });
  }

  #passwordUserKey(username: string): string {
    // same keyspace as wallet admins (addr_hmac), but a prefix no 0x-address can produce
    return this.#hmac.hex('addr', `admin-password-user:${username.trim().toLowerCase()}`);
  }

  /** Step 1 (password variant). Same pending session as the wallet login; TOTP must follow unless requireTotp is false. */
  async startPasswordLogin(
    username: string,
    password: string,
    ctx: ClientContext,
  ): Promise<{ token: string; enrollment?: { secret: string; otpauthUri: string }; totpRequired?: false }> {
    const cfg = this.#pw;
    if (!cfg) throw Errors.forbidden('Password sign-in is not enabled');
    const now = this.#now().getTime();
    this.#pwFailures = this.#pwFailures.filter((t) => now - t < PW_WINDOW_MS);
    if (this.#pwFailures.length >= PW_MAX_FAILURES) {
      throw new AppError({ status: 429, type: 'rate_limit_error', message: 'Too many failed sign-in attempts. Try again later.', code: 'admin_login_locked' });
    }
    // always run the KDF, so a wrong username costs the same as a wrong password
    const passOk = await verifyAdminPassword(cfg.passwordHash, password);
    const userOk = username.trim().toLowerCase() === cfg.username.trim().toLowerCase();
    if (!passOk || !userOk) {
      this.#pwFailures.push(now);
      await writeAudit(this.#db, { actor: 'system', action: 'admin.login_denied', diff: { reason: 'bad_password' } });
      throw new AppError({ status: 401, type: 'authentication_error', message: 'Wrong username or password', code: 'invalid_credentials' });
    }
    const [admin] = await this.#db.select().from(adminUsers).where(eq(adminUsers.addrHmac, this.#passwordUserKey(cfg.username)));
    if (cfg.requireTotp === false) {
      // operator chose password-only sign-in: the session is complete at once (audited as such)
      if (!admin || admin.disabledAt) return this.#openPendingSession(admin, ctx);
      const token = randomToken();
      const at = this.#now();
      const [s] = await this.#db
        .insert(adminSessions)
        .values({
          adminId: admin.id,
          tokenHash: this.#hmac.hex('session', `admin:${token}`),
          ...contextHashes(this.#hmac, ctx),
          createdAt: at,
          lastSeenAt: at,
          totpVerifiedAt: at,
          expiresAt: new Date(at.getTime() + this.#cfg.sessionTtlMs),
        })
        .returning({ id: adminSessions.id });
      await writeAudit(this.#db, { actor: 'admin', actorId: admin.id, action: 'admin.login', target: s!.id, diff: { method: 'password', totp: false } });
      return { token, totpRequired: false };
    }
    return this.#openPendingSession(admin, ctx);
  }

  /** Step 1: after a verified SIWE login. Returns a pending session (TOTP not yet verified). */
  async startLogin(address: string, ctx: ClientContext): Promise<{ token: string; enrollment?: { secret: string; otpauthUri: string } }> {
    const addrHmac = this.#hmac.address(address);
    const [admin] = await this.#db.select().from(adminUsers).where(eq(adminUsers.addrHmac, addrHmac));
    return this.#openPendingSession(admin, ctx);
  }

  async #openPendingSession(
    admin: typeof adminUsers.$inferSelect | undefined,
    ctx: ClientContext,
  ): Promise<{ token: string; enrollment?: { secret: string; otpauthUri: string } }> {
    if (!admin || admin.disabledAt) {
      await writeAudit(this.#db, { actor: 'system', action: 'admin.login_denied', diff: { reason: admin ? 'disabled' : 'not_allowlisted' } });
      throw Errors.forbidden('Not an admin');
    }
    let enrollment: { secret: string; otpauthUri: string } | undefined;
    if (!admin.totpEnrolledAt) {
      const secret = generateTotpSecret();
      await this.#db.update(adminUsers).set({ totpSecretEnc: await seal(this.#kms, secret, TOTP_AAD), totpLastStep: null }).where(eq(adminUsers.id, admin.id));
      enrollment = { secret, otpauthUri: otpauthUri({ issuer: this.#cfg.issuer, label: `admin-${admin.id.slice(0, 8)}`, secret }) };
    }
    const token = randomToken();
    const now = this.#now();
    await this.#db.insert(adminSessions).values({
      adminId: admin.id,
      tokenHash: this.#hmac.hex('session', `admin:${token}`),
      ...contextHashes(this.#hmac, ctx),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + this.#cfg.sessionTtlMs),
    });
    return enrollment ? { token, enrollment } : { token };
  }

  /** Step 2: verify TOTP for a pending session. 5 wrong codes revoke the session. */
  async verifyTotp(token: string | undefined, code: string): Promise<AdminPrincipal> {
    const now = this.#now();
    const row = await this.#findSession(token, false);
    if (!row) throw Errors.unauthorized('No pending admin session');
    const { s, a } = row;
    if (s.totpVerifiedAt) return { adminId: a.id, role: a.role, sessionId: s.id };
    if (now.getTime() - s.createdAt.getTime() > this.#cfg.totpWindowMs) {
      await this.#db.update(adminSessions).set({ revokedAt: now }).where(eq(adminSessions.id, s.id));
      throw Errors.unauthorized('TOTP window expired, sign in again');
    }
    if (!a.totpSecretEnc) throw Errors.unauthorized('TOTP not configured');
    const secret = await openString(this.#kms, a.totpSecretEnc, TOTP_AAD);
    const step = verifyTotp(secret, String(code ?? ''), now, a.totpLastStep);

    if (step === null) {
      const [u] = await this.#db
        .update(adminSessions)
        .set({ totpFailures: sql`${adminSessions.totpFailures} + 1` })
        .where(eq(adminSessions.id, s.id))
        .returning({ f: adminSessions.totpFailures });
      if ((u?.f ?? 0) >= MAX_TOTP_FAILURES) {
        await this.#db.update(adminSessions).set({ revokedAt: now }).where(eq(adminSessions.id, s.id));
        await writeAudit(this.#db, { actor: 'admin', actorId: a.id, action: 'admin.totp_lockout', target: s.id });
      }
      throw new AppError({ status: 401, type: 'authentication_error', message: 'Invalid TOTP code', code: 'invalid_totp' });
    }

    return this.#db.transaction(async (tx) => {
      // CAS on last step: a code accepted concurrently elsewhere can't be accepted twice.
      const won = await tx
        .update(adminUsers)
        .set({ totpLastStep: step, ...(a.totpEnrolledAt ? {} : { totpEnrolledAt: now }) })
        .where(and(eq(adminUsers.id, a.id), a.totpLastStep === null ? isNull(adminUsers.totpLastStep) : lt(adminUsers.totpLastStep, step)))
        .returning({ id: adminUsers.id });
      if (!won.length) throw new AppError({ status: 401, type: 'authentication_error', message: 'Invalid TOTP code', code: 'invalid_totp' });
      await tx.update(adminSessions).set({ totpVerifiedAt: now, lastSeenAt: now }).where(eq(adminSessions.id, s.id));
      await writeAudit(tx, { actor: 'admin', actorId: a.id, action: a.totpEnrolledAt ? 'admin.login' : 'admin.totp_enrolled', target: s.id });
      return { adminId: a.id, role: a.role, sessionId: s.id };
    });
  }

  async #findSession(token: string | undefined, requireTotp: boolean) {
    if (!token || token.length > 128) return null;
    const now = this.#now();
    const [row] = await this.#db
      .select({ s: adminSessions, a: adminUsers })
      .from(adminSessions)
      .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.adminId))
      .where(
        and(
          eq(adminSessions.tokenHash, this.#hmac.hex('session', `admin:${token}`)),
          isNull(adminSessions.revokedAt),
          gt(adminSessions.expiresAt, now),
          gt(adminSessions.lastSeenAt, new Date(now.getTime() - this.#cfg.idleTtlMs)),
          isNull(adminUsers.disabledAt),
        ),
      );
    if (!row || (requireTotp && !row.s.totpVerifiedAt)) return null;
    return row;
  }

  /** Authenticate a fully logged-in admin (SIWE + TOTP) and enforce the minimum role. */
  async authenticate(token: string | undefined, minRole: AdminRole = 'viewer'): Promise<AdminPrincipal> {
    const row = await this.#findSession(token, true);
    if (!row) throw Errors.unauthorized('Admin authentication required');
    if (RANK[row.a.role] < RANK[minRole]) throw Errors.forbidden(`Requires ${minRole} role`);
    const now = this.#now();
    if (now.getTime() - row.s.lastSeenAt.getTime() > 30_000) {
      await this.#db.update(adminSessions).set({ lastSeenAt: now }).where(eq(adminSessions.id, row.s.id));
    }
    return { adminId: row.a.id, role: row.a.role, sessionId: row.s.id };
  }

  async logout(p: AdminPrincipal): Promise<void> {
    await this.#db.transaction(async (tx) => {
      await tx.update(adminSessions).set({ revokedAt: this.#now() }).where(eq(adminSessions.id, p.sessionId));
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: 'admin.logout', target: p.sessionId });
    });
  }

  // ------------------------------------------------------------ admin management (owner only)

  async listAdmins() {
    return this.#db
      .select({ id: adminUsers.id, role: adminUsers.role, totpEnrolled: sql<boolean>`${adminUsers.totpEnrolledAt} IS NOT NULL`, disabledAt: adminUsers.disabledAt, createdAt: adminUsers.createdAt })
      .from(adminUsers)
      .orderBy(adminUsers.createdAt);
  }

  async addAdmin(p: AdminPrincipal, address: string, role: AdminRole): Promise<{ id: string }> {
    return this.#db.transaction(async (tx) => {
      const [row] = await tx.insert(adminUsers).values({ addrHmac: this.#hmac.address(address), role }).onConflictDoNothing().returning({ id: adminUsers.id });
      if (!row) throw Errors.badRequest('address is already an admin');
      await writeAudit(tx, { actor: 'admin', actorId: p.adminId, action: 'admin.add', target: row.id, diff: { role } });
      return row;
    });
  }

  async updateAdmin(p: AdminPrincipal, id: string, change: { role?: AdminRole; disabled?: boolean; resetTotp?: boolean }): Promise<void> {
    if (id === p.adminId && (change.disabled || (change.role && change.role !== 'owner'))) {
      throw Errors.badRequest('owners cannot disable or demote themselves');
    }
    await this.#db.transaction(async (tx) => {
      const [before] = await tx.select().from(adminUsers).where(eq(adminUsers.id, id)).for('update');
      if (!before) throw Errors.notFound('admin not found');
      const set: Partial<typeof adminUsers.$inferInsert> = {};
      if (change.role) set.role = change.role;
      if (change.disabled !== undefined) set.disabledAt = change.disabled ? this.#now() : null;
      if (change.resetTotp) Object.assign(set, { totpSecretEnc: null, totpEnrolledAt: null, totpLastStep: null });
      if (Object.keys(set).length === 0) return;
      await tx.update(adminUsers).set(set).where(eq(adminUsers.id, id));
      if (change.disabled || change.resetTotp || change.role) {
        await tx.update(adminSessions).set({ revokedAt: this.#now() }).where(and(eq(adminSessions.adminId, id), isNull(adminSessions.revokedAt)));
      }
      await writeAudit(tx, {
        actor: 'admin',
        actorId: p.adminId,
        action: 'admin.update',
        target: id,
        diff: { from: { role: before.role, disabled: before.disabledAt !== null }, to: change },
      });
      // Never leave the system without an active owner (checked before commit -> rolls back).
      const [{ n } = { n: 0 }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(adminUsers)
        .where(and(eq(adminUsers.role, 'owner'), isNull(adminUsers.disabledAt)));
      if (n === 0) throw Errors.badRequest('at least one active owner must remain');
    });
  }

  async auditPage(limit = 50, beforeId?: bigint) {
    const l = Math.min(Math.max(limit, 1), 200);
    return this.#db
      .select()
      .from(auditLog)
      .where(beforeId !== undefined ? lt(auditLog.id, beforeId) : sql`true`)
      .orderBy(desc(auditLog.id))
      .limit(l);
  }

  /** Audit viewer with filters: action prefix (e.g. "deposit." or "price.publish") and exact target. */
  async auditSearch(q: { limit: number; before?: bigint | undefined; action?: string | undefined; target?: string | undefined }) {
    const esc = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
    return this.#db
      .select()
      .from(auditLog)
      .where(
        and(
          q.before !== undefined ? lt(auditLog.id, q.before) : undefined,
          q.action ? sql`${auditLog.action} like ${`${esc(q.action)}%`}` : undefined,
          q.target ? eq(auditLog.target, q.target) : undefined,
        ),
      )
      .orderBy(desc(auditLog.id))
      .limit(Math.min(Math.max(q.limit, 1), 200));
  }
}
