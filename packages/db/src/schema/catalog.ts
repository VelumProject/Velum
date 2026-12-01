import { sql } from 'drizzle-orm';
import { boolean, integer, jsonb, pgEnum, pgTable, primaryKey, serial, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { createdAt, money } from './columns.ts';

export const chains = pgTable('chains', {
  id: serial('id').primaryKey(),
  chainId: integer('chain_id').notNull().unique(),
  name: text('name').notNull(),
  rpcUrls: text('rpc_urls').array().notNull(),
  confirmations: integer('confirmations').notNull(),
  blockTimeMs: integer('block_time_ms').notNull(),
  /** Use the RPC 'finalized' tag instead of a confirmation count when the chain supports it. */
  useFinality: boolean('use_finality').notNull().default(false),
  /** Deployment registry written by contracts/script/Deploy.s.sol (addresses of our contracts). */
  contracts: jsonb('contracts').$type<Record<string, unknown>>(),
  enabled: boolean('enabled').notNull().default(true),
});

export const assetKind = pgEnum('asset_kind', ['stable', 'token']);

export const assets = pgTable(
  'assets',
  {
    id: serial('id').primaryKey(),
    chainId: integer('chain_id').notNull().references(() => chains.chainId),
    address: text('address').notNull(),
    symbol: text('symbol').notNull(),
    decimals: integer('decimals').notNull(),
    kind: assetKind('kind').notNull(),
    priceSource: text('price_source').notNull(),
    reviewThresholdUsd: money('review_threshold_usd').notNull(),
    /** Discount applied when crediting non-stable deposits (pay with the platform token: TWAP minus haircut). */
    haircutBps: integer('haircut_bps').notNull().default(0),
  },
  (t) => [unique('assets_chain_addr_uq').on(t.chainId, t.address)],
);

export const modelKind = pgEnum('model_kind', ['chat', 'embedding', 'image', 'video', 'audio']);

export const modelCatalog = pgTable('model_catalog', {
  id: text('id').primaryKey(), // public model id exposed on /v1/models
  name: text('name').notNull(),
  maker: text('maker').notNull(),
  kind: modelKind('kind').notNull(),
  context: integer('context').notNull(),
  /** Upper bound for output tokens; also the default output budget when the client sends no max_tokens. */
  maxOutput: integer('max_output').notNull().default(4096),
  /** Tokenizer family used by the cost estimator: openai | anthropic | google | generic. */
  family: text('family').notNull().default('generic'),
  /** Worst-case tokens charged per input image when estimating holds. */
  imageTokens: integer('image_tokens').notNull().default(1600),
  vision: boolean('vision').notNull().default(false),
  tools: boolean('tools').notNull().default(false),
  freeTrial: boolean('free_trial').notNull().default(false),
  sealed: boolean('sealed').notNull().default(false),
  enabled: boolean('enabled').notNull().default(true),
  version: integer('version').notNull().default(1),
  createdAt: createdAt(),
});

/** Versioned, append-mostly. Prices are micro-USD per 1M tokens (or per unit for media). */
export const modelPrices = pgTable(
  'model_prices',
  {
    modelId: text('model_id').notNull().references(() => modelCatalog.id),
    version: integer('version').notNull(),
    inPer1m: money('in_per_1m').notNull(),
    outPer1m: money('out_per_1m').notNull(),
    unitPrice: money('unit_price').notNull().default(sql`0`),
    listPrice: money('list_price'),
    listSource: text('list_source'),
    effectiveFrom: timestamp('effective_from', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.modelId, t.version] })],
);

export const providerKind = pgEnum('provider_kind', ['openai_compat', 'anthropic', 'google', 'media_async', 'tee', 'mock']);

export const providers = pgTable('providers', {
  id: text('id').primaryKey(),
  kind: providerKind('kind').notNull(),
  baseUrl: text('base_url').notNull(),
  enabled: boolean('enabled').notNull().default(true),
});

export const providerRoutes = pgTable(
  'provider_routes',
  {
    modelId: text('model_id').notNull().references(() => modelCatalog.id),
    providerId: text('provider_id').notNull().references(() => providers.id),
    upstreamModel: text('upstream_model').notNull(),
    priority: integer('priority').notNull().default(0),
    weight: integer('weight').notNull().default(1),
    enabled: boolean('enabled').notNull().default(true),
    /** What this provider charges us (micro-USD per 1M tokens): credit guard + provider_cost accounting. */
    costInPer1m: money('cost_in_per_1m').notNull().default(sql`0`),
    costOutPer1m: money('cost_out_per_1m').notNull().default(sql`0`),
  },
  (t) => [primaryKey({ columns: [t.modelId, t.providerId] })],
);
