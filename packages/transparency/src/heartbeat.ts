import { randomBytes } from 'node:crypto';
import { serviceHeartbeats, type Db } from '@gw/db';
import type { Readiness } from '@gw/observability';

export interface HeartbeatInfo {
  service: string;
  buildSha: string;
  imageDigest?: string | undefined;
  readiness: Readiness;
  /** Defaults to a random id: no hostnames or IPs end up in the public status. */
  instance?: string;
}

/** Writes one heartbeat row (service, instance) with the readiness summary. */
export async function beat(db: Db, info: HeartbeatInfo & { instance: string; startedAt: Date }, now = new Date()): Promise<void> {
  const r = await info.readiness.run();
  const checks = Object.fromEntries(Object.entries(r.checks).map(([k, v]) => [k, v === 'ok']));
  await db
    .insert(serviceHeartbeats)
    .values({ service: info.service, instance: info.instance, buildSha: info.buildSha, imageDigest: info.imageDigest ?? null, ready: r.ok, checks, startedAt: info.startedAt, updatedAt: now })
    .onConflictDoUpdate({ target: [serviceHeartbeats.service, serviceHeartbeats.instance], set: { ready: r.ok, checks, buildSha: info.buildSha, imageDigest: info.imageDigest ?? null, updatedAt: now } });
}

/**
 * Liveness reporting for /api/status. Not a money path, so a plain unref'd timer is fine here (the
 * "no in-process jobs" rule is about anything that moves value). Returns a stop function for shutdown.
 */
export function startHeartbeat(db: Db, info: HeartbeatInfo, everyMs = 15_000): () => Promise<void> {
  const full = { ...info, instance: info.instance ?? randomBytes(6).toString('hex'), startedAt: new Date() };
  const tick = () => beat(db, full).catch(() => {});
  void tick();
  const t = setInterval(tick, everyMs);
  t.unref();
  return async () => {
    clearInterval(t);
  };
}
