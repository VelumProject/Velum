import { StandardMerkleTree } from '@openzeppelin/merkle-tree';
import { and, asc, eq, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { getAddress, type Address, type Hex } from 'viem';
import { creditTree, MerkleCreditDistributorAbi, StakingVaultAbi, type ChainRegistry } from '@gw/chain';
import { open, seal, type Kms } from '@gw/crypto';
import { accounts, auditLog, chainCursors, holderEpochs, holderRewards, revenueSplits, stakeEvents, type Db } from '@gw/db';
import type { Ledger } from '@gw/ledger';
import { chainsWithContracts, loadChainConfig, type PriceService, type TxSignerProvider } from '@gw/onchain';
import { minBig } from '@gw/shared';
import { HOUR, windowOf, type EconomyConfig } from './config.ts';
import { sendTx, type Log } from './tx.ts';

export interface HolderEpochDeps {
  db: Db;
  ledger: Ledger;
  kms: Kms;
  chains: ChainRegistry;
  /** Required by build() / relay(); claimData() works without it (read-only API use). */
  cfg?: EconomyConfig;
  prices?: PriceService;
  /** Keeper signer (POSTER_ROLE on the distributor). Only needed for post() / relay(). */
  signer?: TxSignerProvider;
  log?: Log;
}

export type BuildOutcome =
  | { status: 'not_ready'; reason: string }
  | { status: 'built' | 'posted' | 'empty' | 'conflict'; epoch: bigint; pool: bigint; allocated: bigint; eligible: number; replayed: boolean };

export interface ClaimData {
  chainId: number;
  distributor: Address;
  account: Address;
  epoch: bigint;
  amountMicroUsd: bigint;
  proof: Hex[];
}

const TREE_AAD = 'holder_epochs.tree';
const ZERO = `0x${'0'.repeat(64)}`;

/**
 * Hourly holder-credit epochs.
 *  weight(account) = Σ over chains of (cumulativeAt(end) - cumulativeAt(start)) read from the StakingVault TWAB
 *  checkpoints (weight already includes the lock multiplier), i.e. weight-seconds: a stake held for 1 second
 *  of the hour earns 1/3600 of one held for the whole hour, so flash-staking before a snapshot earns ~nothing.
 *  pool = min(maxPool, holder_pool balance - rewards still unclaimed): the pool can never promise more credit
 *  than the ledger holds for it.
 */
export class HolderEpochs {
  readonly #d: HolderEpochDeps;
  constructor(d: HolderEpochDeps) {
    this.#d = d;
  }

  #log(level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown> = {}) {
    this.#d.log?.(level, msg, data);
  }

  #cfg(): EconomyConfig {
    if (!this.#d.cfg) throw new Error('economy config required');
    return this.#d.cfg;
  }

  async build(epoch: bigint): Promise<BuildOutcome> {
    const { db, kms, chains } = this.#d;
    const cfg = this.#cfg();
    const [existing] = await db.select().from(holderEpochs).where(eq(holderEpochs.epoch, epoch));
    if (existing) return { status: existing.status, epoch, pool: existing.poolUsdMicro, allocated: existing.allocated, eligible: existing.eligible, replayed: true };
    const [split] = await db.select({ e: revenueSplits.epoch }).from(revenueSplits).where(eq(revenueSplits.epoch, epoch));
    if (!split) return { status: 'not_ready', reason: 'revenue split for this epoch not closed yet' };
    const { start, end } = windowOf(epoch, HOUR);

    // 1. Every staking chain must be past the epoch end at a safe depth, and our indexer past it too
    //    (so stake_events, the candidate list, is complete for the hour).
    const perChain: Array<{ chainId: number; vault: Address; block: bigint }> = [];
    for (const chainId of await chainsWithContracts(db)) {
      const c = await loadChainConfig(db, chainId);
      const pub = chains.client(chainId);
      const head = await pub.getBlockNumber({ cacheTime: 0 });
      const safe = c.useFinality ? (await pub.getBlock({ blockTag: 'finalized' })).number : head - BigInt(c.confirmations);
      if (safe < 0n) return { status: 'not_ready', reason: `chain ${chainId}: no safe block yet` };
      const safeBlock = await pub.getBlock({ blockNumber: safe });
      if (safeBlock.timestamp < end) return { status: 'not_ready', reason: `chain ${chainId}: safe head before epoch end` };
      const [cur] = await db.select().from(chainCursors).where(and(eq(chainCursors.chainId, chainId), eq(chainCursors.stream, 'main')));
      if (!cur || (await pub.getBlock({ blockNumber: cur.blockNumber })).timestamp < end) return { status: 'not_ready', reason: `chain ${chainId}: indexer behind epoch end` };
      perChain.push({ chainId, vault: c.contracts.stakingVault, block: safe });
    }

    // 2. Candidates: accounts with any (non-reorged) staking event before the end of the hour.
    const weights = new Map<string, { address: Address; ws: bigint }>();
    for (const pc of perChain) {
      const rows = await db
        .selectDistinct({ accountId: stakeEvents.accountId, addrEnc: accounts.addrEnc })
        .from(stakeEvents)
        .innerJoin(accounts, eq(accounts.id, stakeEvents.accountId))
        .where(and(eq(stakeEvents.chainId, pc.chainId), eq(stakeEvents.removed, false), isNotNull(stakeEvents.accountId), lt(stakeEvents.blockTime, end)));
      const pub = chains.client(pc.chainId);
      for (const r of rows) {
        const address = getAddress((await open(kms, r.addrEnc, 'accounts.addr_enc')).toString('utf8'));
        const read = (ts: bigint) => pub.readContract({ address: pc.vault, abi: StakingVaultAbi, functionName: 'cumulativeAt', args: [address, ts], blockNumber: pc.block }) as Promise<bigint>;
        const ws = (await read(end)) - (await read(start));
        if (ws <= 0n) continue;
        const cur = weights.get(r.accountId!) ?? { address, ws: 0n };
        cur.ws += ws;
        weights.set(r.accountId!, cur);
      }
    }

    // 3. Eligibility threshold on the hour's average weight (tokens, optionally USD).
    const eligible: Array<{ accountId: string; address: Address; ws: bigint }> = [];
    for (const [accountId, w] of weights) {
      const avg = w.ws / HOUR;
      if (avg < cfg.holder.minWeightRaw) continue;
      if (cfg.holder.minWeightUsdMicro > 0n && !(await this.#meetsUsdMin(avg))) continue;
      eligible.push({ accountId, ...w });
    }
    eligible.sort((a, b) => (a.accountId < b.accountId ? -1 : 1));

    // 4. Pool and pro-rata rewards (floor; dust stays in holder_pool).
    const pool = await this.#availablePool();
    const total = eligible.reduce((s, e) => s + e.ws, 0n);
    const rewards = total === 0n ? [] : eligible.map((e) => ({ ...e, amount: (pool * e.ws) / total })).filter((r) => r.amount > 0n);
    const allocated = rewards.reduce((s, r) => s + r.amount, 0n);

    if (!rewards.length) {
      await db.insert(holderEpochs).values({ epoch, chainId: cfg.homeChainId, startTs: start, endTs: end, poolUsdMicro: pool, allocated: 0n, totalWeight: total, eligible: eligible.length, status: 'empty' }).onConflictDoNothing();
      return { status: 'empty', epoch, pool, allocated: 0n, eligible: eligible.length, replayed: false };
    }
    const tree = creditTree(rewards.map((r) => ({ account: r.address, epoch, amountMicroUsd: r.amount })));
    const treeEnc = await seal(kms, JSON.stringify(tree.dump()), TREE_AAD);
    await db.transaction(async (tx) => {
      await tx.insert(holderEpochs).values({
        epoch,
        chainId: cfg.homeChainId,
        startTs: start,
        endTs: end,
        poolUsdMicro: pool,
        allocated,
        totalWeight: total,
        eligible: eligible.length,
        merkleRoot: tree.root,
        treeEnc,
        status: 'built',
      });
      await tx.insert(holderRewards).values(rewards.map((r) => ({ epoch, accountId: r.accountId, weight: r.ws, amount: r.amount })));
    });
    return { status: 'built', epoch, pool, allocated, eligible: eligible.length, replayed: false };
  }

  async #meetsUsdMin(avgWeightRaw: bigint): Promise<boolean> {
    const { db, prices } = this.#d;
    const cfg = this.#cfg();
    const c = await loadChainConfig(db, cfg.homeChainId);
    const token = c.assets.find((a) => a.address.toLowerCase() === c.contracts.token.toLowerCase());
    const p = token && prices ? await prices.value(cfg.homeChainId, token, avgWeightRaw) : undefined;
    if (!p?.ok) {
      this.#log('warn', 'token unpriced; holder USD minimum not applied (token minimum still is)', {});
      return true;
    }
    return p.usdMicro >= cfg.holder.minWeightUsdMicro;
  }

  /** holder_pool balance minus every reward not yet claimed (any epoch). */
  async #availablePool(): Promise<bigint> {
    const { db, ledger } = this.#d;
    const cfg = this.#cfg();
    const bal = (await ledger.systemBalances()).holder_pool;
    const [{ owed } = { owed: '0' }] = await db
      .select({ owed: sql<string>`coalesce(sum(${holderRewards.amount}), 0)::text` })
      .from(holderRewards)
      .where(eq(holderRewards.claimed, false));
    const free = bal - BigInt(owed);
    return free <= 0n ? 0n : minBig(free, cfg.holder.maxPoolUsdMicro);
  }

  /** Posts a built root to the home chain's distributor (idempotent: an identical root already on chain counts). */
  async post(epoch: bigint): Promise<'posted' | 'conflict' | 'skipped'> {
    const { db, chains, signer } = this.#d;
    const [ep] = await db.select().from(holderEpochs).where(eq(holderEpochs.epoch, epoch));
    if (!ep || ep.status !== 'built') return ep?.status === 'posted' ? 'posted' : 'skipped';
    if (!signer) throw new Error('keeper signer required to post roots');
    const c = await loadChainConfig(db, ep.chainId);
    const pub = chains.client(ep.chainId);
    const [onchainRoot] = (await pub.readContract({ address: c.contracts.creditDistributor, abi: MerkleCreditDistributorAbi, functionName: 'epochs', args: [epoch] })) as readonly [Hex, bigint, bigint];
    let txHash: string | null = null;
    if (onchainRoot !== ZERO) {
      if (onchainRoot.toLowerCase() !== ep.merkleRoot!.toLowerCase()) {
        await db.update(holderEpochs).set({ status: 'conflict' }).where(eq(holderEpochs.epoch, epoch));
        await db.insert(auditLog).values({ actor: 'system', action: 'holder_epoch.conflict', target: epoch.toString(), diff: { onchain: onchainRoot, ours: ep.merkleRoot } });
        this.#log('error', 'a different root is already posted for this epoch', { epoch: epoch.toString() });
        return 'conflict';
      }
    } else {
      const r = await sendTx(chains, signer, ep.chainId, { address: c.contracts.creditDistributor, abi: MerkleCreditDistributorAbi, functionName: 'postRoot', args: [epoch, ep.merkleRoot as Hex, ep.allocated] });
      txHash = r.hash;
    }
    await db.transaction(async (tx) => {
      await tx.update(holderEpochs).set({ status: 'posted', publishedTx: txHash, postedAt: new Date() }).where(eq(holderEpochs.epoch, epoch));
      await tx.insert(auditLog).values({ actor: 'system', action: 'holder_epoch.posted', target: epoch.toString(), diff: { root: ep.merkleRoot, allocated: ep.allocated.toString(), eligible: ep.eligible, txHash } });
    });
    return 'posted';
  }

  async #tree(sealed: string): Promise<StandardMerkleTree<[string, string, string]>> {
    return StandardMerkleTree.load(JSON.parse((await open(this.#d.kms, sealed, TREE_AAD)).toString('utf8')));
  }

  /** Everything a wallet needs to call `claim` itself (Phase 9 exposes this on /api/rewards). */
  async claimData(accountId: string, epoch: bigint): Promise<ClaimData | undefined> {
    const { db, kms } = this.#d;
    const [ep] = await db.select().from(holderEpochs).where(eq(holderEpochs.epoch, epoch));
    const [rw] = await db.select().from(holderRewards).where(and(eq(holderRewards.epoch, epoch), eq(holderRewards.accountId, accountId)));
    const [acc] = await db.select({ addrEnc: accounts.addrEnc }).from(accounts).where(eq(accounts.id, accountId));
    if (!ep || ep.status !== 'posted' || !ep.treeEnc || !rw || !acc) return undefined;
    const address = getAddress((await open(kms, acc.addrEnc, 'accounts.addr_enc')).toString('utf8'));
    const tree = await this.#tree(ep.treeEnc);
    for (const [i, v] of tree.entries()) {
      if (getAddress(v[0]) === address) {
        const c = await loadChainConfig(db, ep.chainId);
        return { chainId: ep.chainId, distributor: c.contracts.creditDistributor, account: address, epoch, amountMicroUsd: BigInt(v[2]), proof: tree.getProof(i) as Hex[] };
      }
    }
    return undefined;
  }

  /**
   * Gasless auto-claim: the keeper submits `claimMany` for small unclaimed rewards of posted epochs. The credit
   * itself still arrives through the normal path (Claimed event -> indexer -> ledger), exactly once.
   */
  async relay(): Promise<number> {
    const { db, chains, signer } = this.#d;
    const cfg = this.#cfg();
    if (!signer) throw new Error('keeper signer required to relay claims');
    const due = await db
      .select({ epoch: holderRewards.epoch, accountId: holderRewards.accountId })
      .from(holderRewards)
      .innerJoin(holderEpochs, eq(holderEpochs.epoch, holderRewards.epoch))
      .where(and(eq(holderRewards.claimed, false), isNull(holderRewards.relayedAt), lte(holderRewards.amount, cfg.holder.autoClaimMaxUsdMicro), eq(holderEpochs.status, 'posted')))
      .orderBy(asc(holderRewards.epoch))
      .limit(cfg.holder.relayBatch);
    if (!due.length) return 0;
    const byChain = new Map<number, Array<{ c: ClaimData; accountId: string }>>();
    for (const d of due) {
      const c = await this.claimData(d.accountId, d.epoch);
      if (!c) continue;
      byChain.set(c.chainId, [...(byChain.get(c.chainId) ?? []), { c, accountId: d.accountId }]);
    }
    let n = 0;
    for (const [chainId, list] of byChain) {
      const distributor = list[0]!.c.distributor;
      const args = list.map(({ c }) => ({ account: c.account, epoch: c.epoch, amountMicroUsd: c.amountMicroUsd, proof: c.proof }));
      const r = await sendTx(chains, signer, chainId, { address: distributor, abi: MerkleCreditDistributorAbi, functionName: 'claimMany', args: [args] });
      for (const { c, accountId } of list) {
        await db.update(holderRewards).set({ relayedAt: new Date() }).where(and(eq(holderRewards.epoch, c.epoch), eq(holderRewards.accountId, accountId)));
      }
      await db.insert(auditLog).values({ actor: 'system', action: 'holder_rewards.relayed', target: r.hash, diff: { chainId, claims: list.length } });
      n += list.length;
    }
    return n;
  }

  /** Latest epoch that has a row (to resume the hourly loop). */
  static async latest(db: Db): Promise<bigint | undefined> {
    const [r] = await db.select({ e: sql<string | null>`max(${holderEpochs.epoch})::text` }).from(holderEpochs);
    return r?.e ? BigInt(r.e) : undefined;
  }
}
