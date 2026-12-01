import { auditLog, type Executor } from '@gw/db';

export interface AuditEntry {
  actor: 'admin' | 'system';
  actorId?: string | null;
  action: string;
  target?: string | null;
  diff?: Record<string, unknown>;
}

/** Append-only audit trail. Pass the same `tx` as the change being audited so both commit or neither does. */
export async function writeAudit(ex: Executor, e: AuditEntry): Promise<void> {
  await ex.insert(auditLog).values({ actor: e.actor, actorId: e.actorId ?? null, action: e.action, target: e.target ?? null, diff: e.diff ?? {} });
}
