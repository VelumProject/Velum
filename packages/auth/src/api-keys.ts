import { randomBytes } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { accounts, apiKeys, type Db, type Tx } from '@gw/db';
import type { Hmacer } from '@gw/crypto';
import type { CloseHook, HoldGuard, HoldResult, Ledger } from '@gw/ledger';
import { AppError, Errors } from '@gw/shared';
import { base62 } from './tokens.ts';

export interface KeySettings {
  name: string;
  cap?: bigint | null;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  expiresAt?: Date | null;
  allowedModels?: string[] | null;
  allowedIpsCidr?: string[] | null;
  piiRedaction?: boolean;
}

export interface KeyView {
  id: string;
  name: string;
  prefix: string;
  cap: bigint | null;
  spent: bigint;
  reserved: bigint;
  rpmLimit: number | null;
  tpmLimit: number | null;
  expiresAt: Date | null;
  allowedModels: string[] | null;
  allowedIpsCidr: string[] | null;
  piiRedaction: boolean;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  rotatedFrom: string | null;
  createdAt: Date;
}

/** Everything the gateway needs after authenticating a key (Phase 3 uses rpm/tpm for rate limiting). */
export interface KeyContext {
  keyId: string;
  accountId: string;
  rpmLimit: number | null;
  tpmLimit: number | null;
  allowedModels: string[] | null;
  piiRedaction: boolean;
}

const MAX_KEYS_PER_ACCOUNT = 100;
export const KEY_HOLD_META = 'apiKeyId';

/** Validate & normalize CIDRs ("1.2.3.4" -> "1.2.3.4/32"). Throws 400 on garbage. */
export function normalizeCidrs(list: string[]): string[] {
  if (list.length > 50) throw Errors.badRequest('at most 50 CIDR entries', 'allowed_ips_cidr');
  return list.map((raw) => {
    const [addr, bits, extra] = raw.trim().split('/');
    const fam = addr ? isIP(addr) : 0;
    const max = fam === 4 ? 32 : 128;
    const prefix = bits === undefined ? max : Number(bits);
    if (!fam || extra !== undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > max || (bits !== undefined && !/^\d+$/.test(bits))) {
      throw Errors.badRequest(`invalid CIDR: ${raw.slice(0, 64)}`, 'allowed_ips_cidr');
    }
    return `${addr!.toLowerCase()}/${prefix}`;
  });
}

export function ipAllowed(ip: string, cidrs: string[] | null): boolean {
  if (!cidrs || cidrs.length === 0) return true;
  const fam = isIP(ip);
  if (!fam) return false;
  const bl = new BlockList();
  for (const c of cidrs) {
    const [a, p] = c.split('/') as [string, string];
    bl.addSubnet(a, Number(p), isIP(a) === 4 ? 'ipv4' : 'ipv6');
  }
  return bl.check(ip, fam === 4 ? 'ipv4' : 'ipv6');
}

/** Allow-list entries are exact ids or "<prefix>/*". */
export function modelAllowed(model: string, allowed: string[] | null): boolean {
  if (!allowed || allowed.length === 0) return true;
  return allowed.some((a) => (a.endsWith('/*') ? model.startsWith(a.slice(0, -1)) : a === model));
}

const view = (r: typeof apiKeys.$inferSelect): KeyView => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  cap: r.cap,
  spent: r.spent,
  reserved: r.reserved,
  rpmLimit: r.rpmLimit,
  tpmLimit: r.tpmLimit,
  expiresAt: r.expiresAt,
  allowedModels: r.allowedModels,
  allowedIpsCidr: r.allowedIpsCidr,
  piiRedaction: r.piiRedaction,
  revokedAt: r.revokedAt,
  lastUsedAt: r.lastUsedAt,
  rotatedFrom: r.rotatedFrom,
  createdAt: r.createdAt,
});

export class ApiKeyService {
  readonly #db: Db;
  readonly #hmac: Hmacer;
  readonly #prefix: string;
  readonly #now: () => Date;
  readonly #formatRe: RegExp;

  constructor(db: Db, hmac: Hmacer, opts: { prefix: string; now?: () => Date }) {
    this.#db = db;
    this.#hmac = hmac;
    this.#prefix = opts.prefix;
    this.#now = opts.now ?? (() => new Date());
    this.#formatRe = new RegExp(`^${opts.prefix}_live_[0-9A-Za-z]{43}$`);
  }

  #generate(): { key: string; hash: string; display: string } {
    const secret = base62(randomBytes(32), 43);
    const key = `${this.#prefix}_live_${secret}`;
    return { key, hash: this.#hmac.hex('api_key', key), display: `${this.#prefix}_live_${secret.slice(0, 6)}` };
  }

  #validate(s: Partial<KeySettings>): void {
    if (s.name !== undefined && (s.name.trim().length === 0 || s.name.length > 64)) throw Errors.badRequest('name must be 1-64 chars', 'name');
    if (s.cap != null && s.cap <= 0n) throw Errors.badRequest('cap must be > 0', 'cap');
    for (const [k, v] of [['rpm_limit', s.rpmLimit], ['tpm_limit', s.tpmLimit]] as const) {
      if (v != null && (!Number.isInteger(v) || v <= 0 || v > 1_000_000_000)) throw Errors.badRequest(`${k} must be a positive integer`, k);
    }
    if (s.expiresAt != null && s.expiresAt.getTime() <= this.#now().getTime()) throw Errors.badRequest('expires_at must be in the future', 'expires_at');
    if (s.allowedModels != null && (s.allowedModels.length > 200 || s.allowedModels.some((m) => !/^[\w.\-/:*]{1,128}$/.test(m)))) {
      throw Errors.badRequest('invalid allowed_models', 'allowed_models');
    }
  }

  /** Returns the full key exactly once. */
  async create(accountId: string, s: KeySettings): Promise<{ key: string; view: KeyView }> {
    this.#validate(s);
    const cidrs = s.allowedIpsCidr ? normalizeCidrs(s.allowedIpsCidr) : null;
    const [{ n } = { n: 0 }] = await this.#db
      .select({ n: sql<number>`count(*)::int` })
      .from(apiKeys)
      .where(and(eq(apiKeys.accountId, accountId), isNull(apiKeys.revokedAt)));
    if (n >= MAX_KEYS_PER_ACCOUNT) throw Errors.badRequest(`at most ${MAX_KEYS_PER_ACCOUNT} active keys`);
    const g = this.#generate();
    const [row] = await this.#db
      .insert(apiKeys)
      .values({
        accountId,
        name: s.name.trim(),
        prefix: g.display,
        keyHash: g.hash,
        cap: s.cap ?? null,
        rpmLimit: s.rpmLimit ?? null,
        tpmLimit: s.tpmLimit ?? null,
        expiresAt: s.expiresAt ?? null,
        allowedModels: s.allowedModels ?? null,
        allowedIpsCidr: cidrs,
        piiRedaction: s.piiRedaction ?? false,
      })
      .returning();
    return { key: g.key, view: view(row!) };
  }

  async list(accountId: string): Promise<KeyView[]> {
    const rows = await this.#db.select().from(apiKeys).where(eq(apiKeys.accountId, accountId)).orderBy(desc(apiKeys.createdAt));
    return rows.map(view);
  }

  async get(accountId: string, id: string): Promise<KeyView> {
    const [r] = await this.#db.select().from(apiKeys).where(and(eq(apiKeys.id, id), eq(apiKeys.accountId, accountId)));
    if (!r) throw Errors.notFound('API key not found');
    return view(r);
  }

  async update(accountId: string, id: string, s: Partial<KeySettings>): Promise<KeyView> {
    this.#validate(s);
    const set: Partial<typeof apiKeys.$inferInsert> = {};
    if (s.name !== undefined) set.name = s.name.trim();
    if (s.cap !== undefined) set.cap = s.cap;
    if (s.rpmLimit !== undefined) set.rpmLimit = s.rpmLimit;
    if (s.tpmLimit !== undefined) set.tpmLimit = s.tpmLimit;
    if (s.expiresAt !== undefined) set.expiresAt = s.expiresAt;
    if (s.allowedModels !== undefined) set.allowedModels = s.allowedModels;
    if (s.piiRedaction !== undefined) set.piiRedaction = s.piiRedaction;
    if (s.allowedIpsCidr !== undefined) set.allowedIpsCidr = s.allowedIpsCidr ? normalizeCidrs(s.allowedIpsCidr) : null;
    if (Object.keys(set).length === 0) return this.get(accountId, id);
    const capGuard =
      s.cap != null ? sql`${apiKeys.spent} + ${apiKeys.reserved} <= ${s.cap.toString()}::numeric` : sql`true`;
    const [r] = await this.#db
      .update(apiKeys)
      .set(set)
      .where(and(eq(apiKeys.id, id), eq(apiKeys.accountId, accountId), isNull(apiKeys.revokedAt), capGuard))
      .returning();
    if (r) return view(r);
    const cur = await this.get(accountId, id); // 404 if missing
    if (cur.revokedAt) throw Errors.badRequest('key is revoked');
    throw Errors.badRequest('cap is below what this key already spent or has reserved', 'cap');
  }

  async revoke(accountId: string, id: string): Promise<void> {
    const r = await this.#db
      .update(apiKeys)
      .set({ revokedAt: this.#now() })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.accountId, accountId), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    if (!r.length) await this.get(accountId, id); // 404 if missing; idempotent if already revoked
  }

  /**
   * New secret with the same settings. The old key keeps working for `graceSec` (default 1h, max 7d) so clients can
   * roll over without downtime. `spent` is carried over so rotation can't be used to reset the spend cap.
   */
  async rotate(accountId: string, id: string, graceSec = 3600): Promise<{ key: string; view: KeyView }> {
    if (!Number.isInteger(graceSec) || graceSec < 0 || graceSec > 7 * 86400) throw Errors.badRequest('grace_seconds must be 0..604800', 'grace_seconds');
    return this.#db.transaction(async (tx) => {
      const [old] = await tx.select().from(apiKeys).where(and(eq(apiKeys.id, id), eq(apiKeys.accountId, accountId))).for('update');
      if (!old) throw Errors.notFound('API key not found');
      const now = this.#now();
      if (old.revokedAt || (old.expiresAt && old.expiresAt <= now)) throw Errors.badRequest('cannot rotate a revoked or expired key');
      const graceEnd = new Date(now.getTime() + graceSec * 1000);
      const oldExpiry = old.expiresAt && old.expiresAt < graceEnd ? old.expiresAt : graceEnd;
      await tx.update(apiKeys).set(graceSec === 0 ? { revokedAt: now } : { expiresAt: oldExpiry }).where(eq(apiKeys.id, id));
      const g = this.#generate();
      const [row] = await tx
        .insert(apiKeys)
        .values({
          accountId,
          name: old.name,
          prefix: g.display,
          keyHash: g.hash,
          cap: old.cap,
          spent: old.spent,
          rpmLimit: old.rpmLimit,
          tpmLimit: old.tpmLimit,
          expiresAt: old.expiresAt,
          allowedModels: old.allowedModels,
          allowedIpsCidr: old.allowedIpsCidr,
          piiRedaction: old.piiRedaction,
          rotatedFrom: old.id,
        })
        .returning();
      return { key: g.key, view: view(row!) };
    });
  }

  /**
   * Authenticate a raw bearer key. Constant shape errors: an unknown key and a malformed key look the same.
   * `model` is optional here; the gateway re-checks it once the request body is parsed.
   */
  async authenticate(raw: string | undefined, ctx: { ip: string; model?: string }): Promise<KeyContext> {
    if (!raw || !this.#formatRe.test(raw)) throw Errors.unauthorized('Invalid API key');
    const [row] = await this.#db
      .select({ k: apiKeys, status: accounts.status })
      .from(apiKeys)
      .innerJoin(accounts, eq(accounts.id, apiKeys.accountId))
      .where(eq(apiKeys.keyHash, this.#hmac.hex('api_key', raw)));
    const k = row?.k;
    // A suspended account (e.g. a credited deposit was reorged after being spent) cannot use its keys.
    if (row && row.status !== 'active') throw new AppError({ status: 403, type: 'permission_error', message: 'Account is suspended', code: 'account_suspended' });
    const now = this.#now();
    if (!k || k.revokedAt) throw Errors.unauthorized('Invalid API key');
    if (k.expiresAt && k.expiresAt <= now) throw new AppError({ status: 401, type: 'authentication_error', message: 'API key expired', code: 'api_key_expired' });
    if (!ipAllowed(ctx.ip, k.allowedIpsCidr)) throw new AppError({ status: 403, type: 'permission_error', message: 'IP not allowed for this API key', code: 'ip_not_allowed' });
    if (ctx.model !== undefined && !modelAllowed(ctx.model, k.allowedModels)) throw this.modelDenied();
    if (!k.lastUsedAt || now.getTime() - k.lastUsedAt.getTime() > 60_000) {
      await this.#db.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, k.id));
    }
    return { keyId: k.id, accountId: k.accountId, rpmLimit: k.rpmLimit, tpmLimit: k.tpmLimit, allowedModels: k.allowedModels, piiRedaction: k.piiRedaction };
  }

  modelDenied(): AppError {
    return new AppError({ status: 403, type: 'permission_error', message: 'Model not allowed for this API key', code: 'model_not_allowed' });
  }

  /** HoldGuard: atomically bump `reserved` iff the cap still allows it (same tx as the ledger hold). */
  reserveGuard(keyId: string): HoldGuard {
    return async (tx: Tx, h) => {
      const amt = h.amount.toString();
      const ok = await tx
        .update(apiKeys)
        .set({ reserved: sql`${apiKeys.reserved} + ${amt}::numeric` })
        .where(
          and(
            eq(apiKeys.id, keyId),
            eq(apiKeys.accountId, h.accountId),
            isNull(apiKeys.revokedAt),
            sql`(${apiKeys.expiresAt} IS NULL OR ${apiKeys.expiresAt} > now())`,
            sql`(${apiKeys.cap} IS NULL OR ${apiKeys.spent} + ${apiKeys.reserved} + ${amt}::numeric <= ${apiKeys.cap})`,
          ),
        )
        .returning({ id: apiKeys.id });
      if (!ok.length) {
        throw new AppError({ status: 402, type: 'insufficient_quota', message: 'API key spend cap reached', code: 'key_spend_cap_reached' });
      }
    };
  }

  /** Reserve on both the account balance and the key cap, atomically. */
  holdForKey(ledger: Ledger, input: { key: KeyContext; amount: bigint; idemKey: string; meta?: Record<string, unknown>; ttlMs?: number }): Promise<HoldResult> {
    return ledger.hold({
      accountId: input.key.accountId,
      amount: input.amount,
      idemKey: input.idemKey,
      meta: { ...input.meta, [KEY_HOLD_META]: input.key.keyId },
      guards: [this.reserveGuard(input.key.keyId)],
      ...(input.ttlMs ? { ttlMs: input.ttlMs } : {}),
    });
  }
}

/**
 * Ledger close hook: whenever a key-scoped hold closes (settle, release, expiry - from any service),
 * move it out of `reserved` and add the charged part to `spent`, in the same DB transaction.
 */
export const apiKeyCloseHook: CloseHook = async (tx, e) => {
  const keyId = e.meta[KEY_HOLD_META];
  if (typeof keyId !== 'string') return;
  await tx
    .update(apiKeys)
    .set({
      reserved: sql`${apiKeys.reserved} - ${e.held.toString()}::numeric`,
      spent: sql`${apiKeys.spent} + ${e.charged.toString()}::numeric`,
    })
    .where(eq(apiKeys.id, keyId));
};
