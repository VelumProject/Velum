import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgEnum, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { createdAt, money } from './columns.ts';
import { modelKind } from './catalog.ts';
import { accounts } from './core.ts';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const jobStatus = pgEnum('job_status', ['queued', 'running', 'succeeded', 'failed', 'canceled']);

/**
 * Media jobs. Owner is either an account or a hashed trial id. The prompt is NOT stored here: it lives only in
 * the (envelope-encrypted) queue payload while in flight. The result object is client-side encrypted with a
 * per-object data key (`enc_key`, wrapped by KMS) and deleted after its single download.
 */
export const jobs = pgTable(
  'jobs',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id').references(() => accounts.id),
    trialHash: text('trial_hash'),
    keyId: uuid('key_id'),
    callId: uuid('call_id').notNull(),
    modelId: text('model_id').notNull(),
    kind: modelKind('kind').notNull(),
    status: jobStatus('status').notNull().default('queued'),
    progress: integer('progress').notNull().default(0),
    unitsRequested: integer('units_requested').notNull(),
    /** Price locked at creation (micro-USD per unit) so a later price change never re-prices a running job. */
    unitPrice: money('unit_price').notNull(),
    priceVersion: integer('price_version').notNull(),
    units: integer('units').notNull().default(0),
    held: money('held').notNull().default(sql`0`),
    cost: money('cost').notNull().default(sql`0`),
    holdId: uuid('hold_id'),
    providerId: text('provider_id'),
    /** Provider-side job id: lets a restarted worker resume polling instead of paying for a second generation. */
    upstreamRef: text('upstream_ref'),
    objectKey: text('object_key'),
    encKey: text('enc_key'),
    mime: text('mime'),
    bytes: integer('bytes'),
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
    timeoutMs: integer('timeout_ms').notNull(),
    maxAttempts: integer('max_attempts').notNull(),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
    downloadedAt: ts('downloaded_at'),
  },
  (t) => [
    index('jobs_account_idx').on(t.accountId, t.createdAt),
    index('jobs_active_idx').on(t.status, t.updatedAt).where(sql`${t.status} in ('queued','running')`),
  ],
);

export const webhookStatus = pgEnum('webhook_delivery_status', ['pending', 'delivered', 'failed']);

/** Per-account webhook endpoint. The signing secret is envelope-encrypted (needed in clear to sign). */
export const webhooks = pgTable(
  'webhooks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull().references(() => accounts.id),
    url: text('url').notNull(),
    secretEnc: text('secret_enc').notNull(),
    events: text('events').array().notNull(),
    enabled: boolean('enabled').notNull().default(true),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    disabledReason: text('disabled_reason'),
    createdAt: createdAt(),
  },
  (t) => [index('webhooks_account_idx').on(t.accountId)],
);

/** One row per (webhook, event): the natural key makes emission idempotent. Payload holds metadata only. */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    webhookId: uuid('webhook_id').notNull().references(() => webhooks.id),
    eventId: text('event_id').notNull(),
    event: text('event').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: webhookStatus('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastStatusCode: integer('last_status_code'),
    createdAt: createdAt(),
    deliveredAt: ts('delivered_at'),
  },
  (t) => [unique('webhook_deliveries_uq').on(t.webhookId, t.eventId)],
);
