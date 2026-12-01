import { and, asc, desc, eq, gt, inArray, lt, lte, or, sql } from 'drizzle-orm';
import { parseAbiItem, type Address, type PublicClient } from 'viem';
import { BuybackBurnerAbi, MerkleCreditDistributorAbi, StakingVaultAbi, type ChainRegistry } from '@gw/chain';
import type { Hmacer } from '@gw/crypto';
import {
  accounts,
  auditLog,
  buybackEvents,
  chainBlocks,
  chainCursors,
  chainLeases,
  creditClaims,
  depositAddresses,
  deposits,
  holderEpochs,
  holderRewards,
  stakeEvents,
  stakes,
  type Db,
} from '@gw/db';
import { InsufficientFundsError, type Ledger } from '@gw/ledger';
import type { WebhookService } from '@gw/media';
import { microToUsd } from '@gw/shared';
import { loadChainConfig, type ChainConfig } from './config.ts';
import type { PriceService } from './pricing.ts';

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const events = <A extends readonly { type: string; name?: string }[]>(abi: A, names: string[]) =>
  abi.filter((x) => x.type === 'event' && names.includes(x.name ?? '')) as unknown as A;
const STAKE_EVENTS = events(StakingVaultAbi, ['Staked', 'UnstakeRequested', 'Withdrawn']);
const CLAIM_EVENTS = events(MerkleCreditDistributorAbi, ['Claimed']);
const BURN_EVENTS = events(BuybackBurnerAbi, ['Buyback', 'Burned']);
const MAIN = 'main';

export interface IndexerDeps {
  db: Db;
  ledger: Ledger;
  hmac: Hmacer;
  chains: ChainRegistry;
  prices: PriceService;
  webhooks?: WebhookService;
  /** Unique id of this process (lease holder). */
  holder: string;
  batchSize?: bigint;
  leaseMs?: number;
  /** Operator kill switch: while 'deposit_crediting' is paused, deposits/claims are detected but not credited. */
  pauses?: { isPaused(name: 'deposit_crediting'): Promise<boolean> };
  log?: (level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown>) => void;
}

export interface StepResult {
  skipped?: 'lease' | 'head_moved';
  from?: bigint;
  to?: bigint;
  head?: bigint;
  safe?: bigint;
  reorgDepth?: bigint;
  credited: number;
  reviewed: number;
  reorged: number;
  claims: number;
}

export interface ReviewDeps {
  db: Db;
  ledger: Ledger;
  webhooks?: WebhookService | undefined;
  log?: (msg: string, data: Record<string, unknown>) => void;
}

/** Credit one deposit row (idempotent by `ref@blockHash`) and emit `deposit.credited`. */
export async function creditDepositRow(d: ReviewDeps, dep: typeof deposits.$inferSelect, usdMicro: bigint): Promise<void> {
  await d.db.transaction(async (tx) => {
    const r = await d.ledger.deposit({ accountId: dep.accountId, amount: usdMicro, idemKey: `${dep.ref}@${dep.blockHash}`, meta: { chainId: dep.chainId, txHash: dep.txHash, assetId: dep.assetId } }, tx);
    await tx.update(deposits).set({ status: 'credited', usdMicro, journalTxId: r.txId, creditedAt: new Date(), updatedAt: new Date() }).where(eq(deposits.ref, dep.ref));
  });
  await d.webhooks
    ?.emit(dep.accountId, 'deposit.credited', `deposit.credited:${dep.ref}`, { chain_id: dep.chainId, tx_hash: dep.txHash, amount_usd: microToUsd(usdMicro) })
    .catch((e) => d.log?.('webhook emit failed', { err: String(e) }));
}

export class ReviewError extends Error {
  override name = 'ReviewError';
}

/** Admin: credit a deposit held for review (optionally at an operator-set USD value). Audited. */
export async function approveDeposit(d: ReviewDeps, depositRef: string, adminId: string, usdMicro?: bigint): Promise<bigint> {
  const [dep] = await d.db.select().from(deposits).where(eq(deposits.ref, depositRef));
  if (!dep || dep.status !== 'review') throw new ReviewError('deposit is not awaiting review');
  const amount = usdMicro ?? dep.usdMicro;
  if (!amount || amount <= 0n) throw new ReviewError('an explicit USD amount is required for unpriced deposits');
  await creditDepositRow(d, dep, amount);
  await d.db.insert(auditLog).values({ actor: 'admin', actorId: adminId, action: 'deposit.approve', target: depositRef, diff: { usdMicro: amount.toString(), proposed: dep.usdMicro?.toString() ?? null } });
  return amount;
}

/** Admin: refuse a deposit held for review (funds stay on chain in the forwarder for manual handling). Audited. */
export async function rejectDeposit(d: Pick<ReviewDeps, 'db'>, depositRef: string, adminId: string, note: string): Promise<void> {
  await d.db.transaction(async (tx) => {
    const upd = await tx.update(deposits).set({ status: 'rejected', note: note.slice(0, 300), updatedAt: new Date() }).where(and(eq(deposits.ref, depositRef), eq(deposits.status, 'review'))).returning({ ref: deposits.ref });
    if (!upd.length) throw new ReviewError('deposit is not awaiting review');
    await tx.insert(auditLog).values({ actor: 'admin', actorId: adminId, action: 'deposit.reject', target: depositRef, diff: { note: note.slice(0, 300) } });
  });
}

const ref = (chainId: number, txHash: string, logIndex: number) => `${chainId}:${txHash.toLowerCase()}:${logIndex}`;

/**
 * Follows one chain. Every step:
 *  1. takes the per-chain lease (single writer),
 *  2. checks the cursor block is still canonical; if not, walks stored headers back to the common ancestor and
 *     rolls everything above it back (credited deposits/claims get COMPENSATING ledger entries),
 *  3. ingests logs for the next range (ERC-20 Transfers of tracked assets filtered locally against the set of
 *     forwarder addresses, plus staking / claim / buyback events) and advances the cursor,
 *  4. credits deposits/claims that are deep enough (confirmations, or the chain's `finalized` tag).
 * All writes are idempotent by natural key, so re-processing a range is harmless.
 */
export class ChainIndexer {
  readonly #d: IndexerDeps;
  readonly chainId: number;

  constructor(d: IndexerDeps, chainId: number) {
    this.#d = d;
    this.chainId = chainId;
  }

  #log(level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown> = {}) {
    this.#d.log?.(level, msg, { chainId: this.chainId, ...data });
  }

  // ------------------------------------------------------------------ lease

  async acquireLease(): Promise<boolean> {
    const { db, holder } = this.#d;
    const now = new Date();
    const until = new Date(now.getTime() + (this.#d.leaseMs ?? 30_000));
    const got = await db
      .update(chainLeases)
      .set({ holder, until })
      .where(and(eq(chainLeases.chainId, this.chainId), or(eq(chainLeases.holder, holder), lt(chainLeases.until, now))))
      .returning();
    if (got.length) return true;
    const ins = await db.insert(chainLeases).values({ chainId: this.chainId, holder, until }).onConflictDoNothing().returning();
    return ins.length > 0;
  }

  async releaseLease(): Promise<void> {
    await this.#d.db.delete(chainLeases).where(and(eq(chainLeases.chainId, this.chainId), eq(chainLeases.holder, this.#d.holder)));
  }

  // ------------------------------------------------------------------ main loop step

  async step(): Promise<StepResult> {
    const res: StepResult = { credited: 0, reviewed: 0, reorged: 0, claims: 0 };
    if (!(await this.acquireLease())) return { ...res, skipped: 'lease' };
    const cfg = await loadChainConfig(this.#d.db, this.chainId);
    const client = this.#d.chains.client(this.chainId);

    const head = await client.getBlockNumber({ cacheTime: 0 });
    const safe = cfg.useFinality ? (await client.getBlock({ blockTag: 'finalized' })).number : head - BigInt(cfg.confirmations);
    res.head = head;
    res.safe = safe;

    let cursor = await this.#cursor();
    if (cursor && (await this.#hashAt(client, cursor.number)) !== cursor.hash) {
      const { ancestor, reorged } = await this.#rollback(client, cfg, cursor.number);
      res.reorgDepth = cursor.number - (ancestor?.number ?? BigInt(cfg.contracts.startBlock) - 1n);
      res.reorged += reorged;
      cursor = ancestor;
      this.#log('warn', 'reorg detected and rolled back', { depth: res.reorgDepth.toString(), reorgedDeposits: reorged });
    }

    const from = cursor ? cursor.number + 1n : BigInt(cfg.contracts.startBlock);
    const to = head < from + (this.#d.batchSize ?? 2_000n) - 1n ? head : from + (this.#d.batchSize ?? 2_000n) - 1n;
    if (from <= to) {
      const ok = await this.#ingest(client, cfg, from, to);
      if (!ok) return { ...res, skipped: 'head_moved' };
      res.from = from;
      res.to = to;
    }

    if (await this.#d.pauses?.isPaused('deposit_crediting')) return res; // reorg handling + ingest still ran
    const c = await this.#credit(client, cfg, safe);
    res.credited += c.credited;
    res.reviewed += c.reviewed;
    res.reorged += c.reorged;
    res.claims += await this.#creditClaims(client, cfg, safe);
    return res;
  }

  // ------------------------------------------------------------------ cursor / headers

  async #cursor(): Promise<{ number: bigint; hash: string } | undefined> {
    const [c] = await this.#d.db
      .select()
      .from(chainCursors)
      .where(and(eq(chainCursors.chainId, this.chainId), eq(chainCursors.stream, MAIN)));
    return c ? { number: c.blockNumber, hash: c.blockHash } : undefined;
  }

  async #hashAt(client: PublicClient, n: bigint): Promise<string | undefined> {
    try {
      return (await client.getBlock({ blockNumber: n })).hash?.toLowerCase();
    } catch {
      return undefined; // height no longer exists (chain got shorter)
    }
  }

  async #rollback(client: PublicClient, cfg: ChainConfig, fromHeight: bigint): Promise<{ ancestor: { number: bigint; hash: string } | undefined; reorged: number }> {
    const { db } = this.#d;
    const stored = await db
      .select()
      .from(chainBlocks)
      .where(and(eq(chainBlocks.chainId, this.chainId), lt(chainBlocks.number, fromHeight)))
      .orderBy(desc(chainBlocks.number))
      .limit(1_000);
    let ancestor: { number: bigint; hash: string } | undefined;
    for (const s of stored) {
      if ((await this.#hashAt(client, s.number)) === s.hash) {
        ancestor = { number: s.number, hash: s.hash };
        break;
      }
    }
    const above = ancestor?.number ?? BigInt(cfg.contracts.startBlock) - 1n;
    const reorged = await this.#revertAbove(above);
    await db.delete(chainBlocks).where(and(eq(chainBlocks.chainId, this.chainId), gt(chainBlocks.number, above)));
    if (ancestor) await this.#saveCursor(ancestor.number, ancestor.hash);
    else await db.delete(chainCursors).where(and(eq(chainCursors.chainId, this.chainId), eq(chainCursors.stream, MAIN)));
    return { ancestor, reorged };
  }

  async #saveCursor(n: bigint, hash: string, parentHash?: string): Promise<void> {
    const { db } = this.#d;
    await db.transaction(async (tx) => {
      if (parentHash) {
        await tx
          .insert(chainBlocks)
          .values({ chainId: this.chainId, number: n, hash, parentHash })
          .onConflictDoUpdate({ target: [chainBlocks.chainId, chainBlocks.number], set: { hash, parentHash } });
        // keep a bounded window of headers for walk-back
        await tx.delete(chainBlocks).where(and(eq(chainBlocks.chainId, this.chainId), lt(chainBlocks.number, n - 50_000n)));
      }
      await tx
        .insert(chainCursors)
        .values({ chainId: this.chainId, stream: MAIN, blockNumber: n, blockHash: hash })
        .onConflictDoUpdate({ target: [chainCursors.chainId, chainCursors.stream], set: { blockNumber: n, blockHash: hash, updatedAt: new Date() } });
    });
  }

  // ------------------------------------------------------------------ rollback

  /** Undo everything recorded above block `n`. Returns how many deposits were reorged. */
  async #revertAbove(n: bigint): Promise<number> {
    const { db } = this.#d;
    const deps = await db
      .select()
      .from(deposits)
      .where(and(eq(deposits.chainId, this.chainId), gt(deposits.blockNumber, n), inArray(deposits.status, ['pending', 'confirmed', 'review', 'credited'])));
    for (const dep of deps) await this.#reorgDeposit(dep);

    const claims = await db
      .select()
      .from(creditClaims)
      .where(and(eq(creditClaims.chainId, this.chainId), gt(creditClaims.blockNumber, n), inArray(creditClaims.status, ['pending', 'credited', 'review'])));
    for (const c of claims) {
      await db.transaction(async (tx) => {
        if (c.status === 'credited' && c.journalTxId) {
          try {
            await this.#d.ledger.reverse({ txId: c.journalTxId, idemKey: `reorg:${c.ref}@${c.blockHash}`, meta: { reason: 'reorg', ref: c.ref } }, tx);
          } catch (e) {
            if (!(e instanceof InsufficientFundsError)) throw e;
            if (c.accountId) await tx.update(accounts).set({ status: 'suspended' }).where(eq(accounts.id, c.accountId));
          }
        }
        await tx.update(creditClaims).set({ status: 'reorged' }).where(eq(creditClaims.ref, c.ref));
        await tx.update(holderRewards).set({ claimed: false, claimRef: null }).where(eq(holderRewards.claimRef, c.ref));
      });
    }

    const touched = await db
      .update(stakeEvents)
      .set({ removed: true })
      .where(and(eq(stakeEvents.chainId, this.chainId), gt(stakeEvents.blockNumber, n), eq(stakeEvents.removed, false)))
      .returning({ positionId: stakeEvents.positionId });
    if (touched.length) await this.#rebuildPositions([...new Set(touched.map((t) => t.positionId))]);

    await db.update(buybackEvents).set({ removed: true }).where(and(eq(buybackEvents.chainId, this.chainId), gt(buybackEvents.blockNumber, n)));
    return deps.length;
  }

  async #reorgDeposit(dep: typeof deposits.$inferSelect): Promise<void> {
    const { db, ledger } = this.#d;
    if (dep.status !== 'credited' || !dep.journalTxId) {
      await db.update(deposits).set({ status: 'reorged', note: 'reorged before crediting', updatedAt: new Date() }).where(eq(deposits.ref, dep.ref));
      return;
    }
    let suspended = false;
    await db.transaction(async (tx) => {
      try {
        const r = await ledger.reverse({ txId: dep.journalTxId!, idemKey: `reorg:${dep.ref}@${dep.blockHash}`, meta: { reason: 'reorg', ref: dep.ref } }, tx);
        await tx.update(deposits).set({ status: 'reorged', reversalTxId: r.txId, note: 'credit reversed after reorg', updatedAt: new Date() }).where(eq(deposits.ref, dep.ref));
      } catch (e) {
        if (!(e instanceof InsufficientFundsError)) throw e;
        // The credit was already spent: freeze the account (sessions and API keys stop working) for manual resolution.
        suspended = true;
        await tx.update(accounts).set({ status: 'suspended' }).where(eq(accounts.id, dep.accountId));
        await tx
          .update(deposits)
          .set({ status: 'reorged', note: 'reorged after credit; balance already spent, account suspended pending resolution', updatedAt: new Date() })
          .where(eq(deposits.ref, dep.ref));
        await tx.insert(auditLog).values({ actor: 'system', action: 'deposit.reorg_unrecoverable', target: dep.ref, diff: { accountId: dep.accountId, usdMicro: String(dep.usdMicro ?? 0n) } });
      }
    });
    if (suspended) this.#log('error', 'credited deposit reorged but already spent; account suspended', { ref: dep.ref });
  }

  // ------------------------------------------------------------------ ingest

  async #ingest(client: PublicClient, cfg: ChainConfig, from: bigint, to: bigint): Promise<boolean> {
    const { db, hmac } = this.#d;
    const before = await client.getBlock({ blockNumber: to });
    const assetAddrs = cfg.assets.map((a) => a.address);
    const [transfers, stakeLogs, claimLogs, burnLogs] = await Promise.all([
      assetAddrs.length ? client.getLogs({ address: assetAddrs, event: TRANSFER, fromBlock: from, toBlock: to }) : Promise.resolve([]),
      client.getLogs({ address: cfg.contracts.stakingVault, events: STAKE_EVENTS, fromBlock: from, toBlock: to }),
      client.getLogs({ address: cfg.contracts.creditDistributor, events: CLAIM_EVENTS, fromBlock: from, toBlock: to }),
      client.getLogs({ address: cfg.contracts.buybackBurner, events: BURN_EVENTS, fromBlock: from, toBlock: to }),
    ]);
    const after = await client.getBlock({ blockNumber: to });
    if (before.hash !== after.hash) return false; // the range changed while we were reading: retry next step

    // Deposits: all Transfer logs of tracked assets, matched in memory against our forwarder set.
    const forwarders = new Map(
      (await db.select({ a: depositAddresses.address, id: depositAddresses.accountId }).from(depositAddresses).where(eq(depositAddresses.chainId, this.chainId))).map((r) => [r.a, r.id]),
    );
    const assetByAddr = new Map(cfg.assets.map((a) => [a.address.toLowerCase(), a]));
    for (const l of transfers) {
      const toAddr = (l.args.to ?? '').toLowerCase();
      const accountId = forwarders.get(toAddr);
      const asset = assetByAddr.get(l.address.toLowerCase());
      if (!accountId || !asset || !l.args.value || l.args.value === 0n) continue;
      await db
        .insert(deposits)
        .values({
          ref: ref(this.chainId, l.transactionHash!, l.logIndex!),
          accountId,
          chainId: this.chainId,
          assetId: asset.id,
          forwarder: toAddr,
          amountRaw: l.args.value,
          blockNumber: l.blockNumber!,
          blockHash: l.blockHash!.toLowerCase(),
          txHash: l.transactionHash!.toLowerCase(),
          logIndex: l.logIndex!,
        })
        .onConflictDoUpdate({
          target: deposits.ref,
          set: { status: 'pending', blockNumber: l.blockNumber!, blockHash: l.blockHash!.toLowerCase(), note: 'reappeared after reorg', journalTxId: null, reversalTxId: null, updatedAt: new Date() },
          setWhere: sql`${deposits.status} = 'reorged'`,
        });
    }

    // Staking mirror.
    const times = new Map<bigint, bigint>();
    const timeOf = async (n: bigint) => {
      let t = times.get(n);
      if (t === undefined) {
        t = (await client.getBlock({ blockNumber: n })).timestamp;
        times.set(n, t);
      }
      return t;
    };
    const accountByHmac = async (h: string) => (await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.addrHmac, h)))[0]?.id ?? null;
    for (const l of stakeLogs) {
      const args = l.args as { positionId: bigint; owner: Address; amount?: bigint; tier?: number; weight?: bigint };
      const ownerHmac = hmac.address(args.owner);
      const accountId = await accountByHmac(ownerHmac);
      const kind = l.eventName === 'Staked' ? 'staked' : l.eventName === 'UnstakeRequested' ? 'unstake_requested' : 'withdrawn';
      const [ins] = await db
        .insert(stakeEvents)
        .values({
          ref: ref(this.chainId, l.transactionHash!, l.logIndex!),
          chainId: this.chainId,
          kind,
          positionId: args.positionId,
          ownerHmac,
          accountId,
          amountRaw: args.amount ?? 0n,
          tier: args.tier ?? null,
          weight: args.weight ?? 0n,
          blockNumber: l.blockNumber!,
          blockHash: l.blockHash!.toLowerCase(),
          blockTime: await timeOf(l.blockNumber!),
        })
        .onConflictDoUpdate({
          target: stakeEvents.ref,
          set: { removed: false, blockNumber: l.blockNumber!, blockHash: l.blockHash!.toLowerCase() },
          setWhere: sql`${stakeEvents.removed} = true`,
        })
        .returning();
      if (ins) await this.#applyStakeEvent(ins);
    }

    for (const l of claimLogs) {
      const args = l.args as { epoch: bigint; account: Address; amountMicroUsd: bigint };
      const accountHmac = hmac.address(args.account);
      await db
        .insert(creditClaims)
        .values({
          ref: ref(this.chainId, l.transactionHash!, l.logIndex!),
          chainId: this.chainId,
          epoch: args.epoch,
          accountHmac,
          accountId: await accountByHmac(accountHmac),
          amountMicro: args.amountMicroUsd,
          blockNumber: l.blockNumber!,
          blockHash: l.blockHash!.toLowerCase(),
        })
        .onConflictDoUpdate({
          target: creditClaims.ref,
          set: { status: 'pending', blockNumber: l.blockNumber!, blockHash: l.blockHash!.toLowerCase(), journalTxId: null, note: 'reappeared after reorg' },
          setWhere: sql`${creditClaims.status} = 'reorged'`,
        });
    }

    for (const l of burnLogs) {
      const args = l.args as { amountIn?: bigint; amountBurned?: bigint; amount?: bigint };
      await db
        .insert(buybackEvents)
        .values({
          ref: ref(this.chainId, l.transactionHash!, l.logIndex!),
          chainId: this.chainId,
          kind: l.eventName === 'Buyback' ? 'buyback' : 'burned',
          amountInRaw: args.amountIn ?? 0n,
          amountBurnedRaw: args.amountBurned ?? args.amount ?? 0n,
          blockNumber: l.blockNumber!,
          blockHash: l.blockHash!.toLowerCase(),
          txHash: l.transactionHash!.toLowerCase(),
        })
        .onConflictDoUpdate({ target: buybackEvents.ref, set: { removed: false, blockNumber: l.blockNumber!, blockHash: l.blockHash!.toLowerCase() } });
    }

    await this.#saveCursor(to, after.hash!.toLowerCase(), after.parentHash.toLowerCase());
    return true;
  }

  async #applyStakeEvent(e: typeof stakeEvents.$inferSelect): Promise<void> {
    const { db } = this.#d;
    if (e.kind === 'staked') {
      await db
        .insert(stakes)
        .values({ chainId: e.chainId, positionId: e.positionId, ownerHmac: e.ownerHmac, accountId: e.accountId, amountRaw: e.amountRaw, tier: e.tier ?? 0, weight: e.weight, sinceBlock: e.blockNumber, state: 'active' })
        .onConflictDoNothing();
    } else {
      await db
        .update(stakes)
        .set(e.kind === 'unstake_requested' ? { state: 'cooldown', weight: 0n } : { state: 'withdrawn', weight: 0n })
        .where(and(eq(stakes.chainId, e.chainId), eq(stakes.positionId, e.positionId)));
    }
  }

  async #rebuildPositions(positionIds: bigint[]): Promise<void> {
    const { db } = this.#d;
    await db.delete(stakes).where(and(eq(stakes.chainId, this.chainId), inArray(stakes.positionId, positionIds)));
    const rank = sql`case ${stakeEvents.kind} when 'staked' then 0 when 'unstake_requested' then 1 else 2 end`;
    const evs = await db
      .select()
      .from(stakeEvents)
      .where(and(eq(stakeEvents.chainId, this.chainId), inArray(stakeEvents.positionId, positionIds), eq(stakeEvents.removed, false)))
      .orderBy(asc(stakeEvents.blockNumber), asc(rank));
    for (const e of evs) await this.#applyStakeEvent(e);
  }

  // ------------------------------------------------------------------ crediting

  async #credit(client: PublicClient, cfg: ChainConfig, safe: bigint): Promise<{ credited: number; reviewed: number; reorged: number }> {
    const { db, ledger, prices } = this.#d;
    const out = { credited: 0, reviewed: 0, reorged: 0 };
    const due = await db
      .select()
      .from(deposits)
      .where(and(eq(deposits.chainId, this.chainId), eq(deposits.status, 'pending'), lte(deposits.blockNumber, safe)))
      .orderBy(asc(deposits.blockNumber))
      .limit(500);
    const canon = new Map<bigint, string | undefined>();
    for (const dep of due) {
      if (!canon.has(dep.blockNumber)) canon.set(dep.blockNumber, await this.#hashAt(client, dep.blockNumber));
      if (canon.get(dep.blockNumber) !== dep.blockHash) {
        await db.update(deposits).set({ status: 'reorged', note: 'block no longer canonical', updatedAt: new Date() }).where(eq(deposits.ref, dep.ref));
        out.reorged++;
        continue;
      }
      const asset = cfg.assets.find((a) => a.id === dep.assetId)!;
      const p = await prices.value(this.chainId, asset, dep.amountRaw);
      if (!p.ok || p.usdMicro > asset.reviewThresholdUsd || p.usdMicro === 0n) {
        const note = !p.ok ? p.reason : p.usdMicro === 0n ? 'worth less than 1 micro-USD' : `above review threshold ($${microToUsd(asset.reviewThresholdUsd)})`;
        await db
          .update(deposits)
          .set({ status: p.ok && p.usdMicro === 0n ? 'rejected' : 'review', usdMicro: p.ok ? p.usdMicro : null, note, updatedAt: new Date() })
          .where(and(eq(deposits.ref, dep.ref), eq(deposits.status, 'pending')));
        await db.insert(auditLog).values({ actor: 'system', action: 'deposit.review', target: dep.ref, diff: { note } });
        out.reviewed++;
        continue;
      }
      // Pay with the platform token (or any non-stable): credited at the agreed price minus the asset's haircut.
      const credit = asset.kind === 'stable' ? p.usdMicro : (p.usdMicro * BigInt(10_000 - asset.haircutBps)) / 10_000n;
      if (credit === 0n) {
        await db.update(deposits).set({ status: 'rejected', usdMicro: 0n, note: 'worth less than 1 micro-USD after haircut', updatedAt: new Date() }).where(eq(deposits.ref, dep.ref));
        continue;
      }
      await this.#creditDeposit(dep, credit, ledger);
      out.credited++;
    }
    return out;
  }

  async #creditDeposit(dep: typeof deposits.$inferSelect, usdMicro: bigint, ledger: Ledger): Promise<void> {
    await creditDepositRow({ db: this.#d.db, ledger, webhooks: this.#d.webhooks, log: (m, x) => this.#log('warn', m, x) }, dep, usdMicro);
  }

  /** Operator decision for a deposit in review. Audited. (Same as the standalone `approveDeposit`.) */
  async approveDeposit(depositRef: string, adminId: string, usdMicro?: bigint): Promise<void> {
    await approveDeposit({ db: this.#d.db, ledger: this.#d.ledger, webhooks: this.#d.webhooks }, depositRef, adminId, usdMicro);
  }

  async #creditClaims(client: PublicClient, _cfg: ChainConfig, safe: bigint): Promise<number> {
    const { db, ledger } = this.#d;
    const due = await db
      .select()
      .from(creditClaims)
      .where(and(eq(creditClaims.chainId, this.chainId), eq(creditClaims.status, 'pending'), lte(creditClaims.blockNumber, safe)))
      .limit(500);
    let n = 0;
    for (const c of due) {
      if ((await this.#hashAt(client, c.blockNumber)) !== c.blockHash) {
        await db.update(creditClaims).set({ status: 'reorged' }).where(eq(creditClaims.ref, c.ref));
        continue;
      }
      if (!c.accountId) {
        await db.update(creditClaims).set({ status: 'review', note: 'claimant has no account' }).where(eq(creditClaims.ref, c.ref));
        continue;
      }
      // Defence in depth: the root was verified on chain, but we only pay what OUR epoch record says, on the ONE
      // chain that epoch was posted to (the same root on another chain must never pay twice).
      const [ep] = await db.select({ chainId: holderEpochs.chainId, status: holderEpochs.status }).from(holderEpochs).where(eq(holderEpochs.epoch, c.epoch));
      if (ep?.status === 'built') continue; // root sent but not yet recorded as posted (keeper mid-step): retry later
      const [rw] = await db.select().from(holderRewards).where(and(eq(holderRewards.epoch, c.epoch), eq(holderRewards.accountId, c.accountId)));
      const problem = !ep || ep.status !== 'posted' ? 'unknown or unposted epoch' : ep.chainId !== this.chainId ? 'epoch belongs to another chain' : !rw ? 'no reward on record' : rw.amount !== c.amountMicro ? 'amount differs from reward on record' : rw.claimed ? 'reward already credited' : undefined;
      if (problem) {
        await db.update(creditClaims).set({ status: 'review', note: problem }).where(eq(creditClaims.ref, c.ref));
        await db.insert(auditLog).values({ actor: 'system', action: 'claim.review', target: c.ref, diff: { note: problem, epoch: c.epoch.toString() } });
        this.#log('error', 'claim does not match our records', { ref: c.ref, problem });
        continue;
      }
      try {
        await db.transaction(async (tx) => {
          const r = await ledger.transfer(
            { type: 'holder_credit', idemKey: `claim:${c.ref}@${c.blockHash}`, from: { system: 'holder_pool' }, to: { user: c.accountId! }, amount: c.amountMicro, meta: { epoch: c.epoch.toString(), ref: c.ref } },
            tx,
          );
          await tx.update(creditClaims).set({ status: 'credited', journalTxId: r.txId }).where(eq(creditClaims.ref, c.ref));
          await tx.update(holderRewards).set({ claimed: true, claimRef: c.ref }).where(and(eq(holderRewards.epoch, c.epoch), eq(holderRewards.accountId, c.accountId!)));
        });
        n++;
      } catch (e) {
        if (!(e instanceof InsufficientFundsError)) throw e;
        await db.update(creditClaims).set({ status: 'review', note: 'holder pool underfunded' }).where(eq(creditClaims.ref, c.ref));
        this.#log('error', 'holder pool underfunded for a valid claim', { ref: c.ref });
      }
    }
    return n;
  }
}
