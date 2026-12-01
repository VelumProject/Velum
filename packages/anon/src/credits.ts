import { createHash } from 'node:crypto';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { open, seal, type Kms } from '@gw/crypto';
import { anonKeys, anonNullifiers, type Db, type Tx } from '@gw/db';
import type { Ledger, PostingLine } from '@gw/ledger';
import { AppError, Errors, minBig } from '@gw/shared';
import { blindSign, generateIssuerKey, privateParams, publicParams, verifyToken, type PrivateParams, type PublicParams } from './blind-rsa.ts';

const AAD = 'anon_keys.private';

export interface AnonKey {
  id: string;
  denomination: bigint;
  publicSpki: string;
  pub: PublicParams;
  expiresAt: Date;
  active: boolean;
}

/** A finalized token as sent by a client: issuer key id, prepared message, signature (base64url). */
export interface WireToken {
  keyId: string;
  msg: Buffer;
  sig: Buffer;
}

export const encodeToken = (t: WireToken) => `${t.keyId}.${t.msg.toString('base64url')}.${t.sig.toString('base64url')}`;
export function decodeTokens(header: string, max: number): WireToken[] {
  const parts = header.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > max) throw Errors.badRequest(`send between 1 and ${max} anonymous credit tokens`);
  return parts.map((p) => {
    const [keyId, m, s, extra] = p.split('.');
    if (!keyId || !m || !s || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(m + s)) throw Errors.badRequest('malformed anonymous credit token');
    return { keyId, msg: Buffer.from(m, 'base64url'), sig: Buffer.from(s, 'base64url') };
  });
}

export const nullifierOf = (msg: Buffer) => createHash('sha256').update('gw:anon:nullifier:').update(msg).digest('hex');

/** Fast double-spend pre-check shared by gateway replicas. Postgres (PRIMARY KEY) remains the authority. */
export interface NullifierCache {
  /** true if none of the nullifiers were present (and all are now marked). */
  reserve(nullifiers: string[]): Promise<boolean>;
  release(nullifiers: string[]): Promise<void>;
}

export class MemoryNullifierCache implements NullifierCache {
  readonly #set = new Set<string>();
  async reserve(ns: string[]) {
    if (ns.some((n) => this.#set.has(n))) return false;
    for (const n of ns) this.#set.add(n);
    return true;
  }
  async release(ns: string[]) {
    for (const n of ns) this.#set.delete(n);
  }
}

/** All-or-nothing SETNX of every nullifier (Lua, atomic in Redis). TTL bounds memory; Postgres keeps them for good. */
export class RedisNullifierCache implements NullifierCache {
  readonly #r: Redis;
  readonly #ttlMs: number;
  constructor(redis: Redis, ttlMs = 7 * 86_400_000) {
    this.#r = redis;
    this.#ttlMs = ttlMs;
  }
  async reserve(ns: string[]) {
    const script = `for i,k in ipairs(KEYS) do if redis.call('EXISTS', k) == 1 then return 0 end end
for i,k in ipairs(KEYS) do redis.call('SET', k, '1', 'PX', ARGV[1]) end return 1`;
    return (await this.#r.eval(script, ns.length, ...ns.map((n) => `anon:nf:${n}`), String(this.#ttlMs))) === 1;
  }
  async release(ns: string[]) {
    if (ns.length) await this.#r.del(...ns.map((n) => `anon:nf:${n}`));
  }
}

export interface Redemption {
  value: bigint;
  nullifiers: string[];
  keyIds: string[];
  closed: boolean;
}

export interface ChangeRequest {
  keyId: string;
  blinded: Buffer[];
}

const spent = () => new AppError({ status: 409, type: 'invalid_request_error', message: 'An anonymous credit token was already spent', code: 'token_spent' });

/**
 * Anonymous credits. A signed-in user converts balance into blinded tokens (the issuer never sees the token
 * it signs); tokens are later spent on /v1 with no account link. Each token = one key's denomination.
 *   issue:   user.available -> anon_pool                      (journal `anon_issue`)
 *   spend:   anon_pool -> fees (cost + sub-denomination dust)  (journal `anon_spend`); change goes back as new
 *            blind-signed tokens, so its value simply stays in anon_pool.
 * Double spend: nullifier = H(token message), reserved in Redis (fast) and inserted in Postgres (authoritative,
 * PRIMARY KEY). A call that fails before any charge releases its nullifiers, so the tokens stay spendable.
 */
export class AnonCredits {
  readonly #db: Db;
  readonly #ledger: Ledger;
  readonly #kms: Kms;
  readonly #cache: NullifierCache;
  readonly maxTokensPerCall: number;
  readonly maxIssue: number;
  #keys: { at: number; byId: Map<string, AnonKey> } | undefined;
  readonly #sk = new Map<string, PrivateParams>();

  constructor(o: { db: Db; ledger: Ledger; kms: Kms; nullifiers?: NullifierCache; maxTokensPerCall?: number; maxIssue?: number }) {
    this.#db = o.db;
    this.#ledger = o.ledger;
    this.#kms = o.kms;
    this.#cache = o.nullifiers ?? new MemoryNullifierCache();
    this.maxTokensPerCall = o.maxTokensPerCall ?? 50;
    this.maxIssue = o.maxIssue ?? 200;
  }

  /** Creates an issuer key (seed / admin). The private key is stored envelope-encrypted. */
  static async createKey(db: Db, kms: Kms, denomination: bigint, ttlDays = 365, modulusLength = 2048): Promise<string> {
    const k = generateIssuerKey(modulusLength);
    const id = createHash('sha256').update(Buffer.from(k.publicSpki, 'base64')).digest('base64url').slice(0, 16);
    await db.insert(anonKeys).values({ id, denomination, publicSpki: k.publicSpki, privateEnc: await seal(kms, k.privatePkcs8, AAD), expiresAt: new Date(Date.now() + ttlDays * 86_400_000) });
    return id;
  }

  async keys(now = new Date()): Promise<AnonKey[]> {
    if (!this.#keys || now.getTime() - this.#keys.at > 60_000) {
      const rows = await this.#db.select().from(anonKeys).where(gte(anonKeys.expiresAt, now));
      this.#keys = { at: now.getTime(), byId: new Map(rows.map((r) => [r.id, { id: r.id, denomination: r.denomination, publicSpki: r.publicSpki, pub: publicParams(r.publicSpki), expiresAt: r.expiresAt, active: r.active }])) };
    }
    return [...this.#keys.byId.values()].filter((k) => k.expiresAt > now);
  }

  async #key(id: string, forSigning: boolean): Promise<AnonKey & { sk?: PrivateParams }> {
    const k = (await this.keys()).find((x) => x.id === id);
    if (!k || (forSigning && !k.active)) throw Errors.badRequest('unknown or expired anonymous credit key');
    if (!forSigning) return k;
    let sk = this.#sk.get(id);
    if (!sk) {
      const [row] = await this.#db.select({ p: anonKeys.privateEnc }).from(anonKeys).where(eq(anonKeys.id, id));
      sk = privateParams((await open(this.#kms, row!.p, AAD)).toString('utf8'));
      this.#sk.set(id, sk);
    }
    return { ...k, sk };
  }

  /** Blind-sign `blinded.length` tokens, debiting the account. Idempotent for the same blinded set. */
  async issue(accountId: string, keyId: string, blinded: Buffer[]): Promise<{ signatures: Buffer[]; amount: bigint }> {
    if (!blinded.length || blinded.length > this.maxIssue) throw Errors.badRequest(`issue between 1 and ${this.maxIssue} tokens at a time`);
    const k = await this.#key(keyId, true);
    if (blinded.some((b) => b.length !== k.pub.modLen)) throw Errors.badRequest('blinded message has the wrong size for this key');
    const amount = k.denomination * BigInt(blinded.length);
    const idem = createHash('sha256').update(keyId).update(Buffer.concat(blinded)).digest('hex');
    const signatures = blinded.map((b) => blindSign(k.sk!, b)); // sign first: a bad input never debits
    await this.#db.transaction(async (tx) => {
      const r = await this.#ledger.transfer({ type: 'anon_issue', idemKey: `anon:issue:${idem}`, from: { user: accountId }, to: { system: 'anon_pool' }, amount, meta: { keyId, tokens: blinded.length } }, tx);
      if (!r.replayed) await tx.update(anonKeys).set({ issued: sql`${anonKeys.issued} + ${blinded.length}` }).where(eq(anonKeys.id, keyId));
    });
    return { signatures, amount };
  }

  /** Verify tokens and reserve their nullifiers. The caller MUST later `settle` or `release`. */
  async redeem(header: string): Promise<Redemption> {
    const tokens = decodeTokens(header, this.maxTokensPerCall);
    let value = 0n;
    const nullifiers: string[] = [];
    for (const t of tokens) {
      const k = await this.#key(t.keyId, false);
      if (!verifyToken(k.pub, t.msg, t.sig)) throw Errors.unauthorized('invalid anonymous credit token');
      nullifiers.push(nullifierOf(t.msg));
      value += k.denomination;
    }
    if (new Set(nullifiers).size !== nullifiers.length) throw spent();
    if (!(await this.#cache.reserve(nullifiers))) throw spent();
    try {
      await this.#db.transaction(async (tx) => {
        const ins = await tx.insert(anonNullifiers).values(tokens.map((t, i) => ({ nullifier: nullifiers[i]!, keyId: t.keyId }))).onConflictDoNothing().returning({ n: anonNullifiers.nullifier });
        if (ins.length !== nullifiers.length) throw spent(); // rolls back the partial insert
      });
    } catch (e) {
      await this.#cache.release(nullifiers);
      throw e;
    }
    return { value, nullifiers, keyIds: tokens.map((t) => t.keyId), closed: false };
  }

  /**
   * Final charge inside the caller's transaction (the same tx writes the call record). Returns the blind
   * signatures for the change; value below one change denomination is dust and goes to fees.
   */
  async settle(r: Redemption, callId: string, cost: bigint, change: ChangeRequest | undefined, tx: Tx): Promise<{ charged: bigint; overage: bigint; change: Buffer[]; dust: bigint }> {
    const charged = minBig(cost, r.value);
    const overage = cost - charged;
    let remaining = r.value - charged;
    let sigs: Buffer[] = [];
    let changeValue = 0n;
    if (change && remaining > 0n) {
      const k = await this.#key(change.keyId, true);
      const n = minBig(remaining / k.denomination, BigInt(change.blinded.length));
      const use = change.blinded.slice(0, Number(n));
      if (use.some((b) => b.length !== k.pub.modLen)) throw Errors.badRequest('change blinded message has the wrong size');
      sigs = use.map((b) => blindSign(k.sk!, b));
      changeValue = k.denomination * n;
      if (n > 0n) await tx.update(anonKeys).set({ issued: sql`${anonKeys.issued} + ${Number(n)}` }).where(eq(anonKeys.id, change.keyId));
    }
    remaining -= changeValue;
    const ids = await this.#ledger.ensureSystemAccounts(tx);
    const lines: PostingLine[] = [];
    if (charged + remaining > 0n) lines.push({ ledgerAccountId: ids.anon_pool, amount: -(charged + remaining) }, { ledgerAccountId: ids.fees, amount: charged + remaining });
    if (overage > 0n) lines.push({ ledgerAccountId: ids.treasury, amount: -overage }, { ledgerAccountId: ids.provider_cost, amount: overage });
    if (lines.length) await this.#ledger.post({ type: 'anon_spend', idemKey: `anon:spend:${callId}`, lines, meta: { callId, tokens: r.nullifiers.length, cost: cost.toString(), change: changeValue.toString() } }, tx);
    await tx.update(anonNullifiers).set({ callId }).where(inArray(anonNullifiers.nullifier, r.nullifiers));
    for (const id of new Set(r.keyIds)) {
      const count = r.keyIds.filter((x) => x === id).length;
      await tx.update(anonKeys).set({ spent: sql`${anonKeys.spent} + ${count}` }).where(eq(anonKeys.id, id));
    }
    // The caller marks `r.closed` once ITS transaction commits; if it rolls back, release() still frees the tokens.
    return { charged, overage, change: sigs, dust: remaining };
  }

  /** Nothing was charged: un-spend the tokens. */
  async release(r: Redemption): Promise<void> {
    if (r.closed) return;
    r.closed = true;
    await this.#db.delete(anonNullifiers).where(and(inArray(anonNullifiers.nullifier, r.nullifiers), sql`${anonNullifiers.callId} is null`));
    await this.#cache.release(r.nullifiers);
  }
}
