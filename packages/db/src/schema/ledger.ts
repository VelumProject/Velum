import { sql } from 'drizzle-orm';
import { bigint, bigserial, boolean, check, index, jsonb, pgEnum, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { createdAt, money } from './columns.ts';
import { accounts } from './core.ts';

export const ledgerOwnerType = pgEnum('ledger_owner_type', [
  'user',
  'treasury',
  'provider_cost',
  'promo',
  'holder_pool',
  'burn_reserve',
  'fees',
  'anon_pool',
]);
export const ledgerKind = pgEnum('ledger_kind', ['available', 'held']);
export const journalType = pgEnum('journal_type', [
  'deposit',
  'hold',
  'settle',
  'release',
  'credit',
  'promo',
  'refund',
  'holder_credit',
  'buyback',
  'reversal',
  'adjustment',
  'revenue_split',
  'anon_issue',
  'anon_spend',
]);
export const holdStatus = pgEnum('hold_status', ['open', 'settled', 'released']);

export const ledgerAccounts = pgTable(
  'ledger_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ownerType: ledgerOwnerType('owner_type').notNull(),
    ownerId: uuid('owner_id').references(() => accounts.id),
    currency: text('currency').notNull().default('USD_MICRO'),
    kind: ledgerKind('kind').notNull(),
    /** false => balance can never go below zero (enforced by guarded UPDATE + CHECK on balances_cache). */
    allowNegative: boolean('allow_negative').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    unique('ledger_accounts_owner_uq').on(t.ownerType, t.ownerId, t.currency, t.kind).nullsNotDistinct(),
    check('ledger_accounts_user_owner', sql`(${t.ownerType} = 'user') = (${t.ownerId} IS NOT NULL)`),
  ],
);

/** Immutable header of a balanced posting. idem_key makes every posting idempotent. */
export const journalTx = pgTable('journal_tx', {
  id: uuid('id').primaryKey().defaultRandom(),
  type: journalType('type').notNull(),
  idemKey: text('idem_key').notNull().unique(),
  meta: jsonb('meta').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
});

/** Immutable lines. SUM(amount_signed) per tx_id = 0 (deferred constraint trigger). */
export const journalEntries = pgTable(
  'journal_entries',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    txId: uuid('tx_id').notNull().references(() => journalTx.id),
    ledgerAccountId: uuid('ledger_account_id').notNull().references(() => ledgerAccounts.id),
    amountSigned: money('amount_signed').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('journal_entries_tx_idx').on(t.txId),
    index('journal_entries_account_idx').on(t.ledgerAccountId),
    check('journal_entries_nonzero', sql`${t.amountSigned} <> 0`),
  ],
);

/** Cached balance, updated only by packages/ledger in the same DB tx as the journal entries. */
export const balancesCache = pgTable(
  'balances_cache',
  {
    ledgerAccountId: uuid('ledger_account_id').primaryKey().references(() => ledgerAccounts.id),
    amount: money('amount').notNull().default(sql`0`),
    version: bigint('version', { mode: 'bigint' }).notNull().default(sql`0`),
    floorZero: boolean('floor_zero').notNull(),
  },
  (t) => [check('balances_cache_floor', sql`NOT ${t.floorZero} OR ${t.amount} >= 0`)],
);

/** One row per reservation. Settled/released exactly once. */
export const holds = pgTable(
  'holds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull().references(() => accounts.id),
    availableLa: uuid('available_la').notNull().references(() => ledgerAccounts.id),
    heldLa: uuid('held_la').notNull().references(() => ledgerAccounts.id),
    amount: money('amount').notNull(),
    captured: money('captured').notNull().default(sql`0`),
    released: money('released').notNull().default(sql`0`),
    overage: money('overage').notNull().default(sql`0`),
    status: holdStatus('status').notNull().default('open'),
    holdTxId: uuid('hold_tx_id').notNull().unique().references(() => journalTx.id),
    finalTxId: uuid('final_tx_id').references(() => journalTx.id),
    meta: jsonb('meta').$type<Record<string, unknown>>().notNull().default({}),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: createdAt(),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('holds_open_expiry_idx').on(t.expiresAt).where(sql`${t.status} = 'open'`),
    check('holds_amount_pos', sql`${t.amount} > 0`),
    check('holds_close_sum', sql`${t.status} = 'open' OR ${t.captured} + ${t.released} = ${t.amount}`),
  ],
);
