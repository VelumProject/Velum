import { and, desc, eq, gt, isNull, ne, or, sql } from 'drizzle-orm';
import { accounts, sessions, type Db } from '@gw/db';
import type { Hmacer } from '@gw/crypto';
import { contextHashes, deviceLabel, type ClientContext } from './client-context.ts';
import { randomToken } from './tokens.ts';

export interface SessionConfig {
  absoluteTtlMs: number;
  idleTtlMs: number;
  rotateEveryMs: number;
  /** How long the previous token keeps working after a rotation (parallel in-flight requests). */
  rotationGraceMs: number;
}

export const DEFAULT_SESSION_CONFIG: SessionConfig = {
  absoluteTtlMs: 30 * 24 * 3600_000,
  idleTtlMs: 7 * 24 * 3600_000,
  rotateEveryMs: 15 * 60_000,
  rotationGraceMs: 60_000,
};

export interface SessionInfo {
  id: string;
  accountId: string;
  chainId: number;
  expiresAt: Date;
}

export interface DeviceInfo {
  id: string;
  deviceLabel: string;
  chainId: number;
  createdAt: Date;
  lastSeenAt: Date;
  current: boolean;
  sameNetwork: boolean;
}

/** Cookie sessions: opaque 256-bit token in an httpOnly cookie, only HMAC(token) in the DB, rotating. */
export class SessionService {
  readonly #db: Db;
  readonly #hmac: Hmacer;
  readonly #cfg: SessionConfig;
  readonly #now: () => Date;

  constructor(db: Db, hmac: Hmacer, cfg: Partial<SessionConfig> = {}, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#hmac = hmac;
    this.#cfg = { ...DEFAULT_SESSION_CONFIG, ...cfg };
    this.#now = now;
  }

  get config(): SessionConfig {
    return this.#cfg;
  }

  #hash(token: string): string {
    return this.#hmac.hex('session', token);
  }

  async create(accountId: string, chainId: number, ctx: ClientContext): Promise<{ token: string; session: SessionInfo }> {
    const token = randomToken();
    const now = this.#now();
    const [s] = await this.#db
      .insert(sessions)
      .values({
        accountId,
        chainId,
        tokenHash: this.#hash(token),
        deviceLabel: deviceLabel(ctx.userAgent),
        ...contextHashes(this.#hmac, ctx),
        createdAt: now,
        rotatedAt: now,
        lastSeenAt: now,
        expiresAt: new Date(now.getTime() + this.#cfg.absoluteTtlMs),
      })
      .returning();
    return { token, session: { id: s!.id, accountId, chainId, expiresAt: s!.expiresAt } };
  }

  /**
   * Validate a session token. Returns `rotatedToken` when the caller must set a new cookie.
   * Concurrent requests: only one wins the rotation (compare-and-swap on token_hash); the others keep
   * working because the old token stays valid for `rotationGraceMs`.
   */
  async authenticate(token: string | undefined): Promise<{ session: SessionInfo; rotatedToken?: string } | null> {
    if (!token || token.length > 128) return null;
    const h = this.#hash(token);
    const now = this.#now();
    const [row] = await this.#db
      .select({ s: sessions, accountStatus: accounts.status })
      .from(sessions)
      .innerJoin(accounts, eq(accounts.id, sessions.accountId))
      .where(
        and(
          or(eq(sessions.tokenHash, h), and(eq(sessions.prevTokenHash, h), gt(sessions.prevValidUntil, now))),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, now),
          gt(sessions.lastSeenAt, new Date(now.getTime() - this.#cfg.idleTtlMs)),
        ),
      );
    if (!row || row.accountStatus !== 'active') return null;
    const s = row.s;
    const info: SessionInfo = { id: s.id, accountId: s.accountId, chainId: s.chainId, expiresAt: s.expiresAt };

    if (s.tokenHash === h && now.getTime() - s.rotatedAt.getTime() >= this.#cfg.rotateEveryMs) {
      const next = randomToken();
      const won = await this.#db
        .update(sessions)
        .set({
          prevTokenHash: h,
          prevValidUntil: new Date(now.getTime() + this.#cfg.rotationGraceMs),
          tokenHash: this.#hash(next),
          rotatedAt: now,
          lastSeenAt: now,
        })
        .where(and(eq(sessions.id, s.id), eq(sessions.tokenHash, h)))
        .returning({ id: sessions.id });
      if (won.length) return { session: info, rotatedToken: next };
    } else if (now.getTime() - s.lastSeenAt.getTime() > 60_000) {
      await this.#db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, s.id));
    }
    return { session: info };
  }

  async list(accountId: string, currentId: string | undefined, ctx?: ClientContext): Promise<DeviceInfo[]> {
    const now = this.#now();
    const ipHmac = ctx ? this.#hmac.hex('ip', ctx.ip) : undefined;
    const rows = await this.#db
      .select()
      .from(sessions)
      .where(and(eq(sessions.accountId, accountId), isNull(sessions.revokedAt), gt(sessions.expiresAt, now)))
      .orderBy(desc(sessions.lastSeenAt));
    return rows.map((r) => ({
      id: r.id,
      deviceLabel: r.deviceLabel,
      chainId: r.chainId,
      createdAt: r.createdAt,
      lastSeenAt: r.lastSeenAt,
      current: r.id === currentId,
      sameNetwork: ipHmac !== undefined && r.ipHmac === ipHmac,
    }));
  }

  async revoke(accountId: string, sessionId: string): Promise<boolean> {
    const r = await this.#db
      .update(sessions)
      .set({ revokedAt: this.#now() })
      .where(and(eq(sessions.id, sessionId), eq(sessions.accountId, accountId), isNull(sessions.revokedAt)))
      .returning({ id: sessions.id });
    return r.length > 0;
  }

  /** Revoke every session of the account, optionally keeping the current one. */
  async revokeAll(accountId: string, keepSessionId?: string): Promise<number> {
    const r = await this.#db
      .update(sessions)
      .set({ revokedAt: this.#now() })
      .where(
        and(
          eq(sessions.accountId, accountId),
          isNull(sessions.revokedAt),
          keepSessionId ? ne(sessions.id, keepSessionId) : sql`true`,
        ),
      )
      .returning({ id: sessions.id });
    return r.length;
  }
}
