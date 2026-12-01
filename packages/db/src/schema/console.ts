import { sql } from 'drizzle-orm';
import { boolean, check, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { createdAt, money } from './columns.ts';
import { accounts } from './core.ts';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** Sybil rules evaluated at redemption. All optional; every rule set must pass. */
export interface SybilRules {
  /** The wallet's first outgoing transaction must be at least this old (on `chain_id`). */
  min_wallet_age_days?: number;
  /** The wallet must have sent at least this many transactions (nonce) on `chain_id`. */
  min_tx_count?: number;
  chain_id?: number;
  /** Only accounts that already existed when the code was created (no fresh sock-puppet accounts). */
  account_created_before_code?: boolean;
}

/** Promo codes are stored as HMAC only (the code itself is shown once at creation). */
export const promoCodes = pgTable(
  'promo_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    label: text('label').notNull(),
    amount: money('amount').notNull(),
    maxRedemptions: integer('max_redemptions').notNull(),
    redeemed: integer('redeemed').notNull().default(0),
    expiresAt: ts('expires_at'),
    sybilRules: jsonb('sybil_rules').$type<SybilRules>().notNull().default({}),
    disabled: boolean('disabled').notNull().default(false),
    createdBy: text('created_by'),
    createdAt: createdAt(),
  },
  (t) => [check('promo_redeemed_cap', sql`${t.redeemed} <= ${t.maxRedemptions}`), check('promo_amount_pos', sql`${t.amount} > 0`)],
);

/** One redemption per (code, wallet) — keyed by addr_hmac, so a second account on the same wallet can't redeem. */
export const promoRedemptions = pgTable(
  'promo_redemptions',
  {
    codeHash: text('code_hash').notNull().references(() => promoCodes.codeHash),
    accountId: uuid('account_id').notNull().references(() => accounts.id),
    addrHmac: text('addr_hmac').notNull(),
    journalTxId: uuid('journal_tx_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.codeHash, t.addrHmac] }), unique('promo_redemptions_account_uq').on(t.codeHash, t.accountId)],
);

/** Operator kill switches (audited). Services read them with a short cache; the status page shows them. */
/** Small public site settings edited from /admin (e.g. the token contract address). Every change is audited. */
export const siteSettings = pgTable('site_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedBy: text('updated_by'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const pauseSwitches = pgTable('pause_switches', {
  name: text('name').primaryKey(),
  paused: boolean('paused').notNull(),
  reason: text('reason'),
  updatedBy: text('updated_by'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});
