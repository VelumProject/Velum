import { sql } from 'drizzle-orm';
import { bigint, boolean, index, integer, pgEnum, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { createdAt, money } from './columns.ts';
import { assets, chains } from './catalog.ts';
import { accounts } from './core.ts';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** One CREATE2 forwarder per (account, chain). The address is OUR contract (public on chain), not the user's wallet. */
export const depositAddresses = pgTable(
  'deposit_addresses',
  {
    accountId: uuid('account_id').notNull().references(() => accounts.id),
    chainId: integer('chain_id').notNull().references(() => chains.chainId),
    address: text('address').notNull(), // lowercase
    salt: text('salt').notNull(),
    deployed: boolean('deployed').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.chainId] }), unique('deposit_addresses_chain_addr_uq').on(t.chainId, t.address)],
);

export const depositStatus = pgEnum('deposit_status', ['pending', 'confirmed', 'credited', 'review', 'reorged', 'rejected']);

/** Natural key `ref` = `${chainId}:${txHash}:${logIndex}` makes detection and crediting idempotent. */
export const deposits = pgTable(
  'deposits',
  {
    ref: text('ref').primaryKey(),
    accountId: uuid('account_id').notNull().references(() => accounts.id),
    chainId: integer('chain_id').notNull(),
    assetId: integer('asset_id').notNull().references(() => assets.id),
    forwarder: text('forwarder').notNull(),
    amountRaw: money('amount_raw').notNull(),
    usdMicro: money('usd_micro'),
    status: depositStatus('status').notNull().default('pending'),
    blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
    blockHash: text('block_hash').notNull(),
    txHash: text('tx_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    journalTxId: uuid('journal_tx_id'),
    reversalTxId: uuid('reversal_tx_id'),
    note: text('note'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    creditedAt: ts('credited_at'),
    sweptAt: ts('swept_at'),
    /** Token payments routed to burn: the keeper run that burned them. */
    burnRunId: uuid('burn_run_id'),
  },
  (t) => [
    index('deposits_account_idx').on(t.accountId, t.createdAt),
    index('deposits_open_idx').on(t.chainId, t.status, t.blockNumber).where(sql`${t.status} in ('pending','confirmed')`),
  ],
);

/** Per (chain, stream) progress. */
export const chainCursors = pgTable(
  'chain_cursors',
  {
    chainId: integer('chain_id').notNull(),
    stream: text('stream').notNull(),
    blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
    blockHash: text('block_hash').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.stream] })],
);

/** Headers we have stood on (cursor positions). Walking back through them finds the common ancestor on reorg. */
export const chainBlocks = pgTable(
  'chain_blocks',
  {
    chainId: integer('chain_id').notNull(),
    number: bigint('number', { mode: 'bigint' }).notNull(),
    hash: text('hash').notNull(),
    parentHash: text('parent_hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.number] })],
);

/** Single-writer lease per chain (works with any pool / driver, unlike session advisory locks). */
export const chainLeases = pgTable('chain_leases', {
  chainId: integer('chain_id').primaryKey(),
  holder: text('holder').notNull(),
  until: ts('until').notNull(),
});

export const sweepStatus = pgEnum('sweep_status', ['planned', 'submitted', 'confirmed', 'failed', 'dry_run']);

export const sweeps = pgTable(
  'sweeps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chainId: integer('chain_id').notNull(),
    assetId: integer('asset_id').references(() => assets.id),
    forwarders: text('forwarders').array().notNull(),
    amountRaw: money('amount_raw').notNull(),
    txHash: text('tx_hash'),
    status: sweepStatus('status').notNull(),
    gasUsed: bigint('gas_used', { mode: 'bigint' }),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('sweeps_chain_idx').on(t.chainId, t.createdAt)],
);

export const stakeEventKind = pgEnum('stake_event_kind', ['staked', 'unstake_requested', 'withdrawn']);

/** Mirrored StakingVault events. Owners are kept as HMAC(address) (+ resolved account), never in clear. */
export const stakeEvents = pgTable('stake_events', {
  ref: text('ref').primaryKey(),
  chainId: integer('chain_id').notNull(),
  kind: stakeEventKind('kind').notNull(),
  positionId: bigint('position_id', { mode: 'bigint' }).notNull(),
  ownerHmac: text('owner_hmac').notNull(),
  accountId: uuid('account_id'),
  amountRaw: money('amount_raw').notNull().default(sql`0`),
  tier: integer('tier'),
  weight: money('weight').notNull().default(sql`0`),
  blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
  blockHash: text('block_hash').notNull(),
  blockTime: bigint('block_time', { mode: 'bigint' }).notNull(),
  removed: boolean('removed').notNull().default(false),
});

/** Current staking positions (derived from stake_events; rebuilt on reorg). */
export const stakes = pgTable(
  'stakes',
  {
    chainId: integer('chain_id').notNull(),
    positionId: bigint('position_id', { mode: 'bigint' }).notNull(),
    ownerHmac: text('owner_hmac').notNull(),
    accountId: uuid('account_id'),
    amountRaw: money('amount_raw').notNull(),
    tier: integer('tier').notNull(),
    weight: money('weight').notNull(),
    sinceBlock: bigint('since_block', { mode: 'bigint' }).notNull(),
    state: text('state').notNull(), // active | cooldown | withdrawn
  },
  (t) => [primaryKey({ columns: [t.chainId, t.positionId] })],
);

export const claimStatus = pgEnum('claim_status', ['pending', 'credited', 'review', 'reorged']);

/** MerkleCreditDistributor `Claimed` -> platform credit (holder_pool -> user). */
export const creditClaims = pgTable('credit_claims', {
  ref: text('ref').primaryKey(),
  chainId: integer('chain_id').notNull(),
  epoch: bigint('epoch', { mode: 'bigint' }).notNull(),
  accountHmac: text('account_hmac').notNull(),
  accountId: uuid('account_id'),
  amountMicro: money('amount_micro').notNull(),
  status: claimStatus('status').notNull().default('pending'),
  blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
  blockHash: text('block_hash').notNull(),
  journalTxId: uuid('journal_tx_id'),
  note: text('note'),
  createdAt: createdAt(),
});

/** Public transparency: every buyback/burn. */
export const buybackEvents = pgTable('buyback_events', {
  ref: text('ref').primaryKey(),
  chainId: integer('chain_id').notNull(),
  kind: text('kind').notNull(), // buyback | burned
  amountInRaw: money('amount_in_raw').notNull().default(sql`0`),
  amountBurnedRaw: money('amount_burned_raw').notNull(),
  blockNumber: bigint('block_number', { mode: 'bigint' }).notNull(),
  blockHash: text('block_hash').notNull(),
  txHash: text('tx_hash').notNull(),
  removed: boolean('removed').notNull().default(false),
});
