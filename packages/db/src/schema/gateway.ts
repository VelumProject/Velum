import { sql } from 'drizzle-orm';
import { index, integer, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { createdAt, money } from './columns.ts';
import { modelCatalog, modelKind, providers } from './catalog.ts';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const callStatus = pgEnum('call_status', ['ok', 'client_aborted', 'upstream_error', 'failed_free']);
export const callSource = pgEnum('call_source', ['key', 'trial', 'anon']);

/**
 * One row per billed (or free-failed) call. Metadata only: never prompts or completions.
 * Retention: purged after 30 days (Phase 8 job). account_id is null for trial calls.
 */
export const calls = pgTable(
  'calls',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id'),
    keyId: uuid('key_id'),
    modelId: text('model_id').notNull(),
    kind: modelKind('kind').notNull(),
    providerId: text('provider_id'),
    tokIn: integer('tok_in').notNull().default(0),
    tokOut: integer('tok_out').notNull().default(0),
    units: integer('units').notNull().default(0),
    held: money('held').notNull().default(sql`0`),
    cost: money('cost').notNull().default(sql`0`),
    providerCost: money('provider_cost').notNull().default(sql`0`),
    priceVersion: integer('price_version').notNull(),
    status: callStatus('status').notNull(),
    source: callSource('source').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('calls_created_idx').on(t.createdAt), index('calls_account_created_idx').on(t.accountId, t.createdAt)],
);

/** Last known prepaid credit per provider (refreshed by the scheduler). Used by the router's credit guard. */
export const providerBalances = pgTable('provider_balances', {
  providerId: text('provider_id').primaryKey().references(() => providers.id),
  credits: money('credits').notNull(),
  checkedAt: ts('checked_at').notNull().defaultNow(),
});

/** Auto-tuned input-token safety margin per model (basis points), raised whenever actual usage exceeds the hold. */
export const estimatorMargins = pgTable('estimator_margins', {
  modelId: text('model_id').primaryKey().references(() => modelCatalog.id),
  marginBps: integer('margin_bps').notNull(),
  overages: integer('overages').notNull().default(0),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});
