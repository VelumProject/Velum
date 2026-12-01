import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { createdAt, money } from './columns.ts';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** Every service instance upserts its liveness here (public /api/status shows the aggregate). */
export const serviceHeartbeats = pgTable(
  'service_heartbeats',
  {
    service: text('service').notNull(),
    instance: text('instance').notNull(),
    buildSha: text('build_sha').notNull(),
    imageDigest: text('image_digest'),
    ready: boolean('ready').notNull(),
    /** Readiness check names -> ok. Never error messages (they could carry hostnames/credentials). */
    checks: jsonb('checks').$type<Record<string, boolean>>().notNull().default({}),
    startedAt: ts('started_at').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.service, t.instance] })],
);

/** Last run of each periodic ops job: lets /api/status PROVE the retention purge runs (metrics are per process). */
export const opsRuns = pgTable('ops_runs', {
  name: text('name').primaryKey(),
  lastRunAt: ts('last_run_at').notNull(),
  lastOkAt: ts('last_ok_at'),
  ok: boolean('ok').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
});

/**
 * Anonymous-credit issuer keys (RFC 9474 RSABSSA-SHA384-PSS-Randomized). One key per denomination; every token
 * signed by a key is worth exactly `denomination` micro-USD. Few, public, long-lived keys = no key-tagging.
 */
export const anonKeys = pgTable('anon_keys', {
  id: text('id').primaryKey(), // short public id (hash of the SPKI)
  denomination: money('denomination').notNull(),
  publicSpki: text('public_spki').notNull(), // base64 DER
  privateEnc: text('private_enc').notNull(), // envelope-encrypted PKCS#8
  active: boolean('active').notNull().default(true),
  expiresAt: ts('expires_at').notNull(),
  issued: integer('issued').notNull().default(0),
  spent: integer('spent').notNull().default(0),
  createdAt: createdAt(),
});

/** Spent tokens (double-spend prevention). Kept until the key expires; tokens of expired keys are refused. */
export const anonNullifiers = pgTable(
  'anon_nullifiers',
  {
    nullifier: text('nullifier').primaryKey(),
    keyId: text('key_id').notNull(),
    /** Set once the spend is final; reserved-but-unsettled rows are released on failure. */
    callId: uuid('call_id'),
    spentAt: ts('spent_at').notNull().defaultNow(),
  },
  (t) => [index('anon_nullifiers_key_idx').on(t.keyId)],
);
