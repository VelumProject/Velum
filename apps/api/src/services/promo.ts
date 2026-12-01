import { randomBytes } from 'node:crypto';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import type { Address } from 'viem';
import { writeAudit, type AccountService } from '@gw/auth';
import type { Hmacer } from '@gw/crypto';
import { accounts, promoCodes, promoRedemptions, type Db, type SybilRules } from '@gw/db';
import type { Ledger } from '@gw/ledger';
import type { WalletReputation } from '@gw/onchain';
import { AppError } from '@gw/shared';

const DAY = 86_400_000;
const invalid = () => new AppError({ status: 404, type: 'not_found_error', message: 'This promo code is not valid', code: 'invalid_promo' });
const refused = (message: string) => new AppError({ status: 403, type: 'permission_error', message, code: 'promo_not_eligible' });

export interface PromoView {
  id: string;
  label: string;
  amount: bigint;
  maxRedemptions: number;
  redeemed: number;
  expiresAt: Date | null;
  sybilRules: SybilRules;
  disabled: boolean;
  createdAt: Date;
}

/**
 * Promo credit. Codes are stored as HMAC only and shown once. Redemption is atomic: the counter bump
 * (`redeemed < max`), the one-per-wallet row (PRIMARY KEY on code + addr_hmac, so a second account on the
 * same wallet can't redeem) and the ledger posting (promo -> user) commit together or not at all.
 * Every lookup failure answers the same "not valid" so codes can't be enumerated by error message.
 */
export class PromoService {
  readonly #db: Db;
  readonly #ledger: Ledger;
  readonly #hmac: Hmacer;
  readonly #accounts: AccountService;
  readonly #rep: WalletReputation | undefined;

  constructor(o: { db: Db; ledger: Ledger; hmac: Hmacer; accounts: AccountService; reputation?: WalletReputation }) {
    this.#db = o.db;
    this.#ledger = o.ledger;
    this.#hmac = o.hmac;
    this.#accounts = o.accounts;
    this.#rep = o.reputation;
  }

  #hash(code: string): string {
    return this.#hmac.hex('promo', code.trim().toUpperCase());
  }

  async create(adminId: string, input: { code?: string | undefined; label: string; amount: bigint; maxRedemptions: number; expiresAt?: Date | undefined; sybilRules: SybilRules }): Promise<{ code: string; view: PromoView }> {
    const code = (input.code ?? `${randomBytes(9).toString('base64url').replace(/[-_]/g, 'X').toUpperCase()}`).trim().toUpperCase();
    if (!/^[A-Z0-9-]{6,40}$/.test(code)) throw new AppError({ status: 400, type: 'invalid_request_error', message: 'code must be 6-40 chars of A-Z, 0-9 or -' });
    const codeHash = this.#hash(code);
    const row = await this.#db.transaction(async (tx) => {
      const [r] = await tx
        .insert(promoCodes)
        .values({ codeHash, label: input.label, amount: input.amount, maxRedemptions: input.maxRedemptions, expiresAt: input.expiresAt ?? null, sybilRules: input.sybilRules, createdBy: adminId })
        .onConflictDoNothing()
        .returning();
      if (!r) throw new AppError({ status: 409, type: 'invalid_request_error', message: 'A promo code with this value already exists', code: 'promo_exists' });
      await writeAudit(tx, { actor: 'admin', actorId: adminId, action: 'promo.create', target: codeHash.slice(0, 16), diff: { label: input.label, amount: input.amount.toString(), max: input.maxRedemptions, rules: input.sybilRules } });
      return r;
    });
    return { code, view: toView(row) };
  }

  async list(limit = 50, before?: Date): Promise<PromoView[]> {
    const rows = await this.#db.select().from(promoCodes).where(before ? lt(promoCodes.createdAt, before) : undefined).orderBy(desc(promoCodes.createdAt)).limit(limit);
    return rows.map(toView);
  }

  async setDisabled(adminId: string, id: string, disabled: boolean): Promise<void> {
    await this.#db.transaction(async (tx) => {
      const upd = await tx.update(promoCodes).set({ disabled }).where(sql`left(${promoCodes.codeHash}, 16) = ${id}`).returning({ h: promoCodes.codeHash });
      if (!upd.length) throw new AppError({ status: 404, type: 'not_found_error', message: 'Unknown promo code' });
      await writeAudit(tx, { actor: 'admin', actorId: adminId, action: disabled ? 'promo.disable' : 'promo.enable', target: id });
    });
  }

  async redeem(accountId: string, code: string, now = new Date()): Promise<{ amount: bigint }> {
    if (typeof code !== 'string' || code.length > 64) throw invalid();
    const codeHash = this.#hash(code);
    const [p] = await this.#db.select().from(promoCodes).where(eq(promoCodes.codeHash, codeHash));
    if (!p || p.disabled || (p.expiresAt && p.expiresAt <= now)) throw invalid();

    const [acc] = await this.#db.select({ addrHmac: accounts.addrHmac, createdAt: accounts.createdAt }).from(accounts).where(eq(accounts.id, accountId));
    if (!acc) throw invalid();
    await this.#checkSybil(p.sybilRules, p.createdAt, accountId, acc.createdAt, now);

    await this.#db.transaction(async (tx) => {
      const bumped = await tx
        .update(promoCodes)
        .set({ redeemed: sql`${promoCodes.redeemed} + 1` })
        .where(and(eq(promoCodes.codeHash, codeHash), lt(promoCodes.redeemed, promoCodes.maxRedemptions)))
        .returning({ r: promoCodes.redeemed });
      if (!bumped.length) throw new AppError({ status: 409, type: 'invalid_request_error', message: 'This promo code has been fully redeemed', code: 'promo_exhausted' });
      const [dup] = await tx.select({ a: promoRedemptions.accountId }).from(promoRedemptions).where(and(eq(promoRedemptions.codeHash, codeHash), eq(promoRedemptions.addrHmac, acc.addrHmac)));
      if (dup) throw new AppError({ status: 409, type: 'invalid_request_error', message: 'You already redeemed this promo code', code: 'promo_already_redeemed' });
      const r = await this.#ledger.transfer({ type: 'promo', idemKey: `promo:${codeHash}:${acc.addrHmac}`, from: { system: 'promo' }, to: { user: accountId }, amount: p.amount, meta: { promo: codeHash.slice(0, 16) } }, tx);
      // the PRIMARY KEY (code, addr_hmac) is the final word if two redemptions race past the check above
      await tx.insert(promoRedemptions).values({ codeHash, accountId, addrHmac: acc.addrHmac, journalTxId: r.txId });
    }).catch((e: unknown) => {
      const pg = (e as { code?: string; cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code;
      if (pg === '23505') throw new AppError({ status: 409, type: 'invalid_request_error', message: 'You already redeemed this promo code', code: 'promo_already_redeemed' });
      throw e;
    });
    return { amount: p.amount };
  }

  async #checkSybil(rules: SybilRules, codeCreatedAt: Date, accountId: string, accountCreatedAt: Date, now: Date): Promise<void> {
    if (rules.account_created_before_code && accountCreatedAt >= codeCreatedAt) throw refused('This promo code is only for accounts that existed when it was created');
    if (rules.min_tx_count === undefined && rules.min_wallet_age_days === undefined) return;
    if (!this.#rep || rules.chain_id === undefined) throw refused('Wallet checks are unavailable right now; try again later'); // fail closed
    const acc = await this.#accounts.get(accountId);
    const address = acc!.address as Address;
    if (rules.min_tx_count !== undefined && (await this.#rep.txCount(rules.chain_id, address)) < rules.min_tx_count) {
      throw refused(`This promo code needs a wallet with at least ${rules.min_tx_count} transactions`);
    }
    if (rules.min_wallet_age_days !== undefined) {
      const first = await this.#rep.firstActivity(rules.chain_id, address);
      if (!first || now.getTime() - first.getTime() < rules.min_wallet_age_days * DAY) throw refused(`This promo code needs a wallet active for at least ${rules.min_wallet_age_days} days`);
    }
  }
}

function toView(r: typeof promoCodes.$inferSelect): PromoView {
  return { id: r.codeHash.slice(0, 16), label: r.label, amount: r.amount, maxRedemptions: r.maxRedemptions, redeemed: r.redeemed, expiresAt: r.expiresAt, sybilRules: r.sybilRules, disabled: r.disabled, createdAt: r.createdAt };
}
