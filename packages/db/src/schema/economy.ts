import { sql } from 'drizzle-orm';
import { bigint, boolean, index, integer, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { createdAt, money } from './columns.ts';
import { accounts } from './core.ts';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Hourly revenue split (epoch = floor(unix / 3600)). Revenue = everything booked into `fees` during the hour;
 * one journal tx moves it into provider_cost / treasury / burn_reserve / holder_pool. Idempotent per epoch.
 */
export const revenueSplits = pgTable('revenue_splits', {
  epoch: bigint('epoch', { mode: 'bigint' }).primaryKey(),
  revenue: money('revenue').notNull(),
  providerActual: money('provider_actual').notNull(),
  provider: money('provider').notNull(),
  treasury: money('treasury').notNull(),
  buyback: money('buyback').notNull(),
  holder: money('holder').notNull(),
  bps: text('bps').notNull(), // the configuration used, for audit
  journalTxId: uuid('journal_tx_id'),
  createdAt: createdAt(),
});

export const holderEpochStatus = pgEnum('holder_epoch_status', ['built', 'posted', 'empty', 'conflict']);

/** Hourly holder-credit epoch: TWAB x lock multiplier over the hour -> Merkle root on the rewards chain. */
export const holderEpochs = pgTable('holder_epochs', {
  epoch: bigint('epoch', { mode: 'bigint' }).primaryKey(),
  chainId: integer('chain_id').notNull(), // the ONE chain whose distributor gets this root (no cross-chain double claims)
  startTs: bigint('start_ts', { mode: 'bigint' }).notNull(),
  endTs: bigint('end_ts', { mode: 'bigint' }).notNull(),
  poolUsdMicro: money('pool_usd_micro').notNull(),
  allocated: money('allocated').notNull(),
  totalWeight: money('total_weight').notNull(), // weight-seconds of eligible stakers
  eligible: integer('eligible').notNull(),
  merkleRoot: text('merkle_root'),
  /** OZ StandardMerkleTree dump, envelope-encrypted (it contains wallet addresses). */
  treeEnc: text('tree_enc'),
  status: holderEpochStatus('status').notNull(),
  publishedTx: text('published_tx'),
  createdAt: createdAt(),
  postedAt: ts('posted_at'),
});

export const holderRewards = pgTable(
  'holder_rewards',
  {
    epoch: bigint('epoch', { mode: 'bigint' }).notNull(),
    accountId: uuid('account_id').notNull().references(() => accounts.id),
    weight: money('weight').notNull(),
    amount: money('amount').notNull(),
    claimed: boolean('claimed').notNull().default(false),
    claimRef: text('claim_ref'),
    relayedAt: ts('relayed_at'),
  },
  (t) => [primaryKey({ columns: [t.epoch, t.accountId] }), index('holder_rewards_open_idx').on(t.claimed, t.epoch).where(sql`${t.claimed} = false`)],
);

export const billingStatus = pgEnum('billing_status', ['built', 'committed', 'empty', 'conflict']);

/** Daily (epoch = floor(unix / 86400)) public commitment of all settled call receipts. */
export const billingCommitments = pgTable('billing_commitments', {
  epoch: bigint('epoch', { mode: 'bigint' }).primaryKey(),
  chainId: integer('chain_id').notNull(),
  merkleRoot: text('merkle_root'),
  totalCalls: integer('total_calls').notNull(),
  totalUsdMicro: money('total_usd_micro').notNull(),
  status: billingStatus('status').notNull(),
  txHash: text('tx_hash'),
  createdAt: createdAt(),
  committedAt: ts('committed_at'),
});

/**
 * The committed leaves. Outlive `calls` (purged after 30 days) so proofs stay available.
 * accountHmac is keyed AND rotated per epoch: receipts of one account on different days are unlinkable.
 */
export const billingReceipts = pgTable(
  'billing_receipts',
  {
    callId: uuid('call_id').primaryKey(),
    epoch: bigint('epoch', { mode: 'bigint' }).notNull(),
    accountHmac: text('account_hmac').notNull(),
    model: text('model').notNull(),
    cost: money('cost').notNull(),
    ts: bigint('ts', { mode: 'bigint' }).notNull(),
  },
  (t) => [index('billing_receipts_epoch_idx').on(t.epoch)],
);

export const buybackRunKind = pgEnum('buyback_run_kind', ['buyback', 'burn']);
export const buybackRunStatus = pgEnum('buyback_run_status', ['planned', 'funded', 'done', 'failed']);

/**
 * Keeper runs, persisted step by step so a crash resumes instead of double-funding:
 *  buyback: burn_reserve (USD) -> Treasury.fundBuyback -> BuybackBurner.buyback -> ledger burn_reserve -> treasury
 *  burn:    token payments held by the treasury -> Treasury.fundBurn -> BuybackBurner.burnHeld
 */
export const buybackRuns = pgTable(
  'buyback_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chainId: integer('chain_id').notNull(),
    kind: buybackRunKind('kind').notNull(),
    amountMicro: money('amount_micro').notNull().default(sql`0`),
    amountRaw: money('amount_raw').notNull(),
    burnedRaw: money('burned_raw'),
    fundTx: text('fund_tx'),
    execTx: text('exec_tx'),
    status: buybackRunStatus('status').notNull(),
    journalTxId: uuid('journal_tx_id'),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  // at most one unfinished run per (chain, kind): concurrent keepers can't both fund
  (t) => [uniqueIndex('buyback_runs_open_uq').on(t.chainId, t.kind).where(sql`${t.status} in ('planned','funded')`)],
);
