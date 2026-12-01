import { and, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import type { Address, Hex } from 'viem';
import { BillingCommitmentAbi, receiptTree, type ChainRegistry, type Receipt } from '@gw/chain';
import type { Hmacer } from '@gw/crypto';
import { auditLog, billingCommitments, billingReceipts, calls, type Db } from '@gw/db';
import { loadChainConfig, type TxSignerProvider } from '@gw/onchain';
import { DAY, toDate, windowOf, type EconomyConfig } from './config.ts';
import { sendTx, type Log } from './tx.ts';

export interface BillingDeps {
  db: Db;
  hmac: Hmacer;
  chains: ChainRegistry;
  /** Only build() uses it; proof() reads the chain from the stored commitment. */
  cfg: Pick<EconomyConfig, 'homeChainId' | 'graceMs'>;
  /** Keeper signer (COMMITTER_ROLE). Only needed for commit(). */
  signer?: TxSignerProvider;
  log?: Log;
}

export interface ReceiptProof {
  call_id: string;
  epoch: string;
  status: 'built' | 'committed';
  chain_id: number;
  contract: Address;
  root: Hex;
  tx_hash: string | null;
  /** The exact leaf values: verify with BillingCommitment.verifyReceipt(epoch, ...receipt, proof). */
  receipt: { call_id: Hex; account_hmac: Hex; model: string; cost_micro_usd: string; ts: string };
  proof: Hex[];
}

const ZERO = `0x${'0'.repeat(64)}`;
type ReceiptTree = ReturnType<typeof receiptTree>;
export const callIdHex = (uuid: string) => `0x${uuid.replace(/-/g, '').toLowerCase()}` as Hex;

/**
 * Daily billing commitment: Merkle root over every settled call of the day, posted to BillingCommitment.
 * Leaf = (callId, accountHmac, model, costMicroUsd, ts). accountHmac = HMAC(account, rotated by day): it proves
 * nothing about identity on chain and links no two days of the same account.
 */
export class BillingCommitter {
  readonly #d: BillingDeps;
  readonly #cache = new Map<bigint, ReceiptTree>();

  constructor(d: BillingDeps) {
    this.#d = d;
  }

  accountHmac(accountId: string, epoch: bigint): Hex {
    return `0x${this.#d.hmac.hex('receipt', accountId, `day:${epoch}`)}`;
  }

  async build(epoch: bigint, now = new Date()): Promise<'not_ready' | 'built' | 'empty' | 'committed' | 'conflict'> {
    const { db, cfg } = this.#d;
    const { start, end } = windowOf(epoch, DAY);
    if (now.getTime() < toDate(end).getTime() + cfg.graceMs) return 'not_ready';
    const [existing] = await db.select().from(billingCommitments).where(eq(billingCommitments.epoch, epoch));
    if (existing) return existing.status;

    const rows = await db
      .select({ id: calls.id, accountId: calls.accountId, model: calls.modelId, cost: calls.cost, createdAt: calls.createdAt })
      .from(calls)
      .where(and(gte(calls.createdAt, toDate(start)), lt(calls.createdAt, toDate(end)), isNotNull(calls.accountId), inArray(calls.status, ['ok', 'client_aborted'])));
    const receipts = rows.map((r) => ({
      callId: r.id,
      epoch,
      accountHmac: this.accountHmac(r.accountId!, epoch),
      model: r.model,
      cost: r.cost,
      ts: BigInt(Math.floor(r.createdAt.getTime() / 1000)),
    }));
    const total = receipts.reduce((s, r) => s + r.cost, 0n);
    const root = receipts.length ? receiptTree(receipts.map(toLeaf)).root : null;
    await db.transaction(async (tx) => {
      for (let i = 0; i < receipts.length; i += 1_000) await tx.insert(billingReceipts).values(receipts.slice(i, i + 1_000)).onConflictDoNothing();
      await tx.insert(billingCommitments).values({ epoch, chainId: cfg.homeChainId, merkleRoot: root, totalCalls: receipts.length, totalUsdMicro: total, status: root ? 'built' : 'empty' });
    });
    return root ? 'built' : 'empty';
  }

  async commit(epoch: bigint): Promise<'committed' | 'conflict' | 'skipped'> {
    const { db, chains, signer } = this.#d;
    const [c] = await db.select().from(billingCommitments).where(eq(billingCommitments.epoch, epoch));
    if (!c || c.status !== 'built') return c?.status === 'committed' ? 'committed' : 'skipped';
    if (!signer) throw new Error('keeper signer required to commit billing roots');
    const cfg = await loadChainConfig(db, c.chainId);
    const pub = chains.client(c.chainId);
    const [onchainRoot] = (await pub.readContract({ address: cfg.contracts.billingCommitment, abi: BillingCommitmentAbi, functionName: 'commitments', args: [epoch] })) as readonly [Hex, bigint, bigint, bigint];
    let txHash: string | null = null;
    if (onchainRoot !== ZERO) {
      if (onchainRoot.toLowerCase() !== c.merkleRoot!.toLowerCase()) {
        await db.update(billingCommitments).set({ status: 'conflict' }).where(eq(billingCommitments.epoch, epoch));
        await db.insert(auditLog).values({ actor: 'system', action: 'billing.conflict', target: epoch.toString(), diff: { onchain: onchainRoot, ours: c.merkleRoot } });
        return 'conflict';
      }
    } else {
      txHash = (await sendTx(chains, signer, c.chainId, { address: cfg.contracts.billingCommitment, abi: BillingCommitmentAbi, functionName: 'commit', args: [epoch, c.merkleRoot as Hex, BigInt(c.totalCalls), c.totalUsdMicro] })).hash;
    }
    await db.transaction(async (tx) => {
      await tx.update(billingCommitments).set({ status: 'committed', txHash, committedAt: new Date() }).where(eq(billingCommitments.epoch, epoch));
      await tx.insert(auditLog).values({ actor: 'system', action: 'billing.committed', target: epoch.toString(), diff: { root: c.merkleRoot, calls: c.totalCalls, usdMicro: c.totalUsdMicro.toString(), txHash } });
    });
    return 'committed';
  }

  /**
   * Inclusion proof for one of the caller's own calls. Ownership is checked against the receipt's rotated HMAC,
   * so it works after `calls` rows are purged. Returns undefined for unknown/foreign calls and not-yet-built days.
   */
  async proof(accountId: string, callId: string): Promise<ReceiptProof | undefined> {
    const { db } = this.#d;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(callId)) return undefined;
    const [r] = await db.select().from(billingReceipts).where(eq(billingReceipts.callId, callId));
    if (!r || r.accountHmac !== this.accountHmac(accountId, r.epoch)) return undefined;
    const [c] = await db.select().from(billingCommitments).where(eq(billingCommitments.epoch, r.epoch));
    if (!c || (c.status !== 'built' && c.status !== 'committed')) return undefined;
    const tree = await this.#treeFor(r.epoch);
    const leaf = toLeaf(r);
    const want = leaf.callId;
    let index = -1;
    for (const [i, v] of tree.entries()) {
      if (v[0] === want) {
        index = i;
        break;
      }
    }
    if (index < 0) throw new Error('receipt missing from its own epoch tree');
    const cfg = await loadChainConfig(db, c.chainId);
    return {
      call_id: callId,
      epoch: r.epoch.toString(),
      status: c.status,
      chain_id: c.chainId,
      contract: cfg.contracts.billingCommitment,
      root: tree.root as Hex,
      tx_hash: c.txHash,
      receipt: { call_id: leaf.callId, account_hmac: leaf.accountHmac, model: leaf.model, cost_micro_usd: leaf.costMicroUsd.toString(), ts: leaf.ts.toString() },
      proof: tree.getProof(index) as Hex[],
    };
  }

  async #treeFor(epoch: bigint): Promise<ReceiptTree> {
    const hit = this.#cache.get(epoch);
    if (hit) return hit;
    const rows = await this.#d.db.select().from(billingReceipts).where(eq(billingReceipts.epoch, epoch));
    const tree = receiptTree(rows.map(toLeaf));
    this.#cache.set(epoch, tree);
    if (this.#cache.size > 8) this.#cache.delete(this.#cache.keys().next().value!);
    return tree;
  }

  static async latest(db: Db): Promise<bigint | undefined> {
    const [r] = await db.select({ e: sql<string | null>`max(${billingCommitments.epoch})::text` }).from(billingCommitments);
    return r?.e ? BigInt(r.e) : undefined;
  }
}

function toLeaf(r: { callId: string; accountHmac: string; model: string; cost: bigint; ts: bigint }): Receipt {
  return { callId: callIdHex(r.callId), accountHmac: r.accountHmac as Hex, model: r.model, costMicroUsd: r.cost, ts: r.ts };
}
