import { sql } from 'drizzle-orm';
import { bigint, boolean, check, index, integer, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { createdAt, money } from './columns.ts';
import { accounts } from './core.ts';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * Browser sessions. Only HMAC(token) is stored. Tokens rotate; the previous token stays valid for a short
 * grace window so parallel in-flight requests don't log the user out.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull().references(() => accounts.id),
    tokenHash: text('token_hash').notNull().unique(),
    prevTokenHash: text('prev_token_hash').unique(),
    prevValidUntil: ts('prev_valid_until'),
    chainId: integer('chain_id').notNull(),
    /** Coarse, low-entropy label ("Chrome on Windows"); the raw UA is never stored. */
    deviceLabel: text('device_label').notNull(),
    ipHmac: text('ip_hmac').notNull(),
    uaHmac: text('ua_hmac').notNull(),
    createdAt: createdAt(),
    rotatedAt: ts('rotated_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
    revokedAt: ts('revoked_at'),
  },
  (t) => [index('sessions_account_idx').on(t.accountId)],
);

/**
 * API keys. Only HMAC-SHA256(pepper, key) is stored; the key is shown once.
 * `reserved` is bumped in the SAME DB transaction as the ledger hold, so the cap can't be bypassed by concurrency.
 */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id').notNull().references(() => accounts.id),
    name: text('name').notNull(),
    prefix: text('prefix').notNull(), // display only, e.g. "gw_live_Ab12Cd"
    keyHash: text('key_hash').notNull().unique(),
    cap: money('cap'),
    spent: money('spent').notNull().default(sql`0`),
    reserved: money('reserved').notNull().default(sql`0`),
    rpmLimit: integer('rpm_limit'),
    tpmLimit: integer('tpm_limit'),
    expiresAt: ts('expires_at'),
    allowedModels: text('allowed_models').array(),
    allowedIpsCidr: text('allowed_ips_cidr').array(),
    /** Redact PII (emails, phones, cards, ...) from prompts before they leave the gateway. */
    piiRedaction: boolean('pii_redaction').notNull().default(false),
    revokedAt: ts('revoked_at'),
    lastUsedAt: ts('last_used_at'),
    rotatedFrom: uuid('rotated_from'),
    createdAt: createdAt(),
  },
  (t) => [
    index('api_keys_account_idx').on(t.accountId),
    check('api_keys_counters_nonneg', sql`${t.spent} >= 0 AND ${t.reserved} >= 0`),
    check('api_keys_cap', sql`${t.cap} IS NULL OR ${t.spent} + ${t.reserved} <= ${t.cap} + 0`),
  ],
);

export const adminRole = pgEnum('admin_role', ['owner', 'operator', 'viewer']);

export const adminUsers = pgTable('admin_users', {
  id: uuid('id').primaryKey().defaultRandom(),
  addrHmac: text('addr_hmac').notNull().unique(),
  role: adminRole('role').notNull(),
  /** Envelope-encrypted TOTP secret. `totp_enrolled_at` null = enrollment pending. */
  totpSecretEnc: text('totp_secret_enc'),
  totpEnrolledAt: ts('totp_enrolled_at'),
  /** Last accepted TOTP time-step (replay protection). */
  totpLastStep: bigint('totp_last_step', { mode: 'bigint' }),
  disabledAt: ts('disabled_at'),
  createdAt: createdAt(),
});

export const adminSessions = pgTable('admin_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  adminId: uuid('admin_id').notNull().references(() => adminUsers.id),
  tokenHash: text('token_hash').notNull().unique(),
  totpVerifiedAt: ts('totp_verified_at'),
  totpFailures: integer('totp_failures').notNull().default(0),
  ipHmac: text('ip_hmac').notNull(),
  uaHmac: text('ua_hmac').notNull(),
  createdAt: createdAt(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  expiresAt: ts('expires_at').notNull(),
  revokedAt: ts('revoked_at'),
});
