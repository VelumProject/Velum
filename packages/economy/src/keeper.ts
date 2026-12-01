import { eq, sql } from 'drizzle-orm';
import { billingCommitments, holderEpochs, revenueSplits, type Db } from '@gw/db';
import { chainsWithContracts } from '@gw/onchain';
import { BillingCommitter } from './billing.ts';
import { BuybackKeeper, type RunOutcome } from './buyback.ts';
import { DAY, epochOf, HOUR, unixNow } from './config.ts';
import { HolderEpochs } from './holders.ts';
import { RevenueSplitter } from './revenue.ts';
import type { Log } from './tx.ts';

export interface KeeperParts {
  db: Db;
  splitter: RevenueSplitter;
  holders: HolderEpochs;
  billing: BillingCommitter;
  buyback: BuybackKeeper;
  homeChainId: number;
  log?: Log;
  /** Max epochs closed per tick (catch-up after downtime happens over several ticks). */
  maxCatchUp?: number;
  pauses?: { isPaused(name: 'keeper'): Promise<boolean> };
}

export interface TickResult {
  hourly: Array<{ epoch: string; split: string; holders: string; post?: string }>;
  daily: Array<{ epoch: string; status: string; commit?: string }>;
  relayed: number;
  runs: RunOutcome[];
}

/**
 * One idempotent pass over every Phase 7 duty, run by the keeper service from a BullMQ repeatable job
 * (never an in-process timer). Safe to run concurrently or repeatedly: every step is keyed by its epoch/run.
 * Order per hour: split revenue -> build holder epoch -> post root. A step that is not ready stops that
 * stream for this tick; later ticks continue from the first unfinished epoch.
 */
export async function keeperTick(k: KeeperParts, now = new Date()): Promise<TickResult> {
  const out: TickResult = { hourly: [], daily: [], relayed: 0, runs: [] };
  if (await k.pauses?.isPaused('keeper')) return out; // epochs are keyed, so they simply close later
  const max = BigInt(k.maxCatchUp ?? 24);
  const nowSec = unixNow(now);

  // ---- hourly: revenue split + holder epoch
  const currentHour = epochOf(nowSec, HOUR);
  // Holder epochs always trail splits, so resume after the last holder epoch (splits replay idempotently);
  // on a fresh install start with the first split ever made, or the previous hour.
  const lastHolder = await HolderEpochs.latest(k.db);
  let e = lastHolder !== undefined ? lastHolder + 1n : ((await firstSplit(k.db)) ?? currentHour - 1n);
  for (let i = 0n; i < max && e < currentHour; i++, e++) {
    const s = await k.splitter.split(e, now);
    if (s.status === 'not_ready') break;
    const h = await k.holders.build(e);
    const row: TickResult['hourly'][number] = { epoch: e.toString(), split: s.replayed ? 'replayed' : 'done', holders: h.status };
    if (h.status === 'built') row.post = await k.holders.post(e);
    out.hourly.push(row);
    if (h.status === 'not_ready') break;
  }
  // roots built in an earlier tick but not posted (e.g. RPC failure), then small-reward auto-claims
  for (const r of await k.db.select({ e: holderEpochs.epoch }).from(holderEpochs).where(eq(holderEpochs.status, 'built'))) await k.holders.post(r.e);
  out.relayed = await k.holders.relay();

  // ---- daily: billing commitment
  const today = epochOf(nowSec, DAY);
  const lastDay = await BillingCommitter.latest(k.db);
  for (let d = lastDay === undefined ? today - 1n : lastDay + 1n, i = 0n; i < max && d < today; i++, d++) {
    const status = await k.billing.build(d, now);
    if (status === 'not_ready') break;
    const row: TickResult['daily'][number] = { epoch: d.toString(), status };
    if (status === 'built') row.commit = await k.billing.commit(d);
    out.daily.push(row);
  }
  for (const r of await k.db.select({ e: billingCommitments.epoch }).from(billingCommitments).where(eq(billingCommitments.status, 'built'))) {
    out.daily.push({ epoch: r.e.toString(), status: 'built', commit: await k.billing.commit(r.e) });
  }

  // ---- buyback (home chain) and token-payment burns (every chain)
  const b = await k.buyback.buyback(k.homeChainId);
  if (b) out.runs.push(b);
  for (const chainId of await chainsWithContracts(k.db)) {
    const r = await k.buyback.burnTokenPayments(chainId);
    if (r) out.runs.push(r);
  }
  return out;
}

async function firstSplit(db: Db): Promise<bigint | undefined> {
  const [r] = await db.select({ e: sql<string | null>`min(${revenueSplits.epoch})::text` }).from(revenueSplits);
  return r?.e ? BigInt(r.e) : undefined;
}
