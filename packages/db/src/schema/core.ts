import { bigserial, index, jsonb, pgEnum, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { createdAt } from './columns.ts';

export const accountStatus = pgEnum('account_status', ['active', 'suspended', 'closed']);

/** A platform user. The wallet address is never stored in clear: addr_enc (envelope) + addr_hmac (lookup). */
export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  addrHmac: text('addr_hmac').notNull().unique(),
  addrEnc: text('addr_enc').notNull(),
  status: accountStatus('status').notNull().default('active'),
  tier: text('tier').notNull().default('standard'),
  createdAt: createdAt(),
});

export const auditActor = pgEnum('audit_actor', ['admin', 'system']);

/** Append-only (enforced by trigger). */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    actor: auditActor('actor').notNull(),
    actorId: text('actor_id'),
    action: text('action').notNull(),
    target: text('target'),
    diff: jsonb('diff').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_created_idx').on(t.createdAt)],
);
