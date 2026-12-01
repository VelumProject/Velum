import { and, eq, inArray, isNull } from 'drizzle-orm';
import { createWalletClient, custom, erc20Abi, type Address, type Hex, type PublicClient } from 'viem';
import { DepositForwarderFactoryAbi, type ChainRegistry } from '@gw/chain';
import { auditLog, depositAddresses, deposits, sweeps, type Db } from '@gw/db';
import { loadChainConfig, type AssetInfo } from './config.ts';
import type { TxSignerProvider } from './signer.ts';

export interface SweeperOptions {
  db: Db;
  chains: ChainRegistry;
  signer: TxSignerProvider;
  /** Optional hot funding wallet that tops the sweeper's gas balance up. */
  gasFunder?: TxSignerProvider;
  /** Below this native balance (wei) the sweeper asks the funder for `topUpWei`. */
  minGasWei?: bigint;
  topUpWei?: bigint;
  /** Don't sweep a forwarder holding less than this much (raw units) of an asset: gas would exceed value. */
  minSweepRaw?: (asset: AssetInfo) => bigint;
  batchSize?: number;
  dryRun?: boolean;
  pauses?: { isPaused(name: 'sweeps'): Promise<boolean> };
  log?: (level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown>) => void;
}

export interface SweepOutcome {
  sweepId: string;
  assetId: number;
  forwarders: string[];
  amountRaw: bigint;
  status: 'confirmed' | 'failed' | 'dry_run';
  txHash?: Hex;
  gasEstimate?: bigint;
}

/**
 * Moves credited deposits from forwarders to the treasury. Only uses `sweepMany(salts, token)`, whose
 * destination is the factory's immutable treasury: this signer can trigger sweeps, never redirect funds.
 * Forwarders are deployed lazily by the same call. Every sweep is recorded in `sweeps` and `audit_log`.
 */
export class Sweeper {
  readonly #o: SweeperOptions;
  constructor(o: SweeperOptions) {
    this.#o = o;
  }

  #log(level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown> = {}) {
    this.#o.log?.(level, msg, data);
  }

  async run(chainId: number): Promise<SweepOutcome[]> {
    const { db, chains } = this.#o;
    if (await this.#o.pauses?.isPaused('sweeps')) return [];
    const cfg = await loadChainConfig(db, chainId);
    const pub = chains.client(chainId);
    const account = await this.#o.signer.account(chainId);
    const out: SweepOutcome[] = [];

    // forwarders that received credited, not-yet-swept deposits
    const pending = await db
      .select({ forwarder: deposits.forwarder, assetId: deposits.assetId })
      .from(deposits)
      .where(and(eq(deposits.chainId, chainId), eq(deposits.status, 'credited'), isNull(deposits.sweptAt)));
    if (!pending.length) return out;
    const salts = new Map(
      (await db.select({ a: depositAddresses.address, s: depositAddresses.salt }).from(depositAddresses).where(eq(depositAddresses.chainId, chainId))).map((r) => [r.a, r.s as Hex]),
    );

    for (const asset of cfg.assets) {
      const fwds = [...new Set(pending.filter((p) => p.assetId === asset.id).map((p) => p.forwarder))].filter((f) => salts.has(f));
      if (!fwds.length) continue;
      const min = this.#o.minSweepRaw?.(asset) ?? 0n;
      const funded: Array<{ forwarder: string; balance: bigint }> = [];
      for (const f of fwds) {
        const balance = await pub.readContract({ address: asset.address, abi: erc20Abi, functionName: 'balanceOf', args: [f as Address] });
        if (balance > 0n && balance >= min) funded.push({ forwarder: f, balance });
      }
      const size = this.#o.batchSize ?? 50;
      for (let i = 0; i < funded.length; i += size) {
        const batch = funded.slice(i, i + size);
        out.push(await this.#sweepBatch(pub, cfg.contracts.forwarderFactory, asset, batch, salts, account.address, chainId));
      }
    }
    return out;
  }

  async #sweepBatch(
    pub: PublicClient,
    factory: Address,
    asset: AssetInfo,
    batch: Array<{ forwarder: string; balance: bigint }>,
    salts: Map<string, Hex>,
    from: Address,
    chainId: number,
  ): Promise<SweepOutcome> {
    const { db } = this.#o;
    const forwarders = batch.map((b) => b.forwarder);
    const amountRaw = batch.reduce((s, b) => s + b.balance, 0n);
    const args = [forwarders.map((f) => salts.get(f)!), asset.address] as const;
    const gas = await pub.estimateContractGas({ address: factory, abi: DepositForwarderFactoryAbi, functionName: 'sweepMany', args, account: from });
    const fees = await pub.estimateFeesPerGas();
    const maxCost = gas * (fees.maxFeePerGas ?? fees.gasPrice ?? 0n);

    if (this.#o.dryRun) {
      const [row] = await db.insert(sweeps).values({ chainId, assetId: asset.id, forwarders, amountRaw, status: 'dry_run', gasUsed: gas }).returning({ id: sweeps.id });
      await db.insert(auditLog).values({ actor: 'system', action: 'sweep.dry_run', target: row!.id, diff: { chainId, asset: asset.symbol, forwarders: forwarders.length, amountRaw: amountRaw.toString(), gas: gas.toString() } });
      return { sweepId: row!.id, assetId: asset.id, forwarders, amountRaw, status: 'dry_run', gasEstimate: gas };
    }

    await this.#ensureGas(pub, from, maxCost * 2n, chainId);
    const [row] = await db.insert(sweeps).values({ chainId, assetId: asset.id, forwarders, amountRaw, status: 'planned' }).returning({ id: sweeps.id });
    const sweepId = row!.id;
    try {
      const wallet = createWalletClient({ account: await this.#o.signer.account(chainId), chain: pub.chain, transport: custom(pub) });
      const txHash = await wallet.writeContract({ address: factory, abi: DepositForwarderFactoryAbi, functionName: 'sweepMany', args, gas: (gas * 12n) / 10n, chain: pub.chain });
      await db.update(sweeps).set({ status: 'submitted', txHash, updatedAt: new Date() }).where(eq(sweeps.id, sweepId));
      const rcpt = await pub.waitForTransactionReceipt({ hash: txHash });
      const ok = rcpt.status === 'success';
      await db.transaction(async (tx) => {
        await tx.update(sweeps).set({ status: ok ? 'confirmed' : 'failed', gasUsed: rcpt.gasUsed, error: ok ? null : 'reverted', updatedAt: new Date() }).where(eq(sweeps.id, sweepId));
        if (ok) {
          await tx
            .update(deposits)
            .set({ sweptAt: new Date() })
            .where(and(eq(deposits.chainId, chainId), eq(deposits.assetId, asset.id), eq(deposits.status, 'credited'), inArray(deposits.forwarder, forwarders), isNull(deposits.sweptAt)));
          await tx.update(depositAddresses).set({ deployed: true }).where(and(eq(depositAddresses.chainId, chainId), inArray(depositAddresses.address, forwarders)));
        }
        await tx.insert(auditLog).values({
          actor: 'system',
          action: ok ? 'sweep.confirmed' : 'sweep.failed',
          target: sweepId,
          diff: { chainId, asset: asset.symbol, forwarders: forwarders.length, amountRaw: amountRaw.toString(), txHash, gasUsed: rcpt.gasUsed.toString() },
        });
      });
      return { sweepId, assetId: asset.id, forwarders, amountRaw, status: ok ? 'confirmed' : 'failed', txHash };
    } catch (e) {
      await db.update(sweeps).set({ status: 'failed', error: String(e).slice(0, 300), updatedAt: new Date() }).where(eq(sweeps.id, sweepId));
      await db.insert(auditLog).values({ actor: 'system', action: 'sweep.failed', target: sweepId, diff: { chainId, error: String(e).slice(0, 300) } });
      this.#log('error', 'sweep failed', { chainId, sweepId });
      return { sweepId, assetId: asset.id, forwarders, amountRaw, status: 'failed' };
    }
  }

  /** Keep the sweeper's gas wallet funded from the (separate) gas funder, if one is configured. */
  async #ensureGas(pub: PublicClient, sweeper: Address, needed: bigint, chainId: number): Promise<void> {
    const balance = await pub.getBalance({ address: sweeper });
    const min = this.#o.minGasWei ?? needed;
    if (balance >= needed && balance >= min) return;
    if (!this.#o.gasFunder) throw new Error(`sweeper gas balance too low on chain ${chainId} and no gas funder configured`);
    const funder = await this.#o.gasFunder.account(chainId);
    const wallet = createWalletClient({ account: funder, chain: pub.chain, transport: custom(pub) });
    const value = this.#o.topUpWei ?? needed * 10n;
    const hash = await wallet.sendTransaction({ to: sweeper, value, chain: pub.chain });
    await pub.waitForTransactionReceipt({ hash });
    await this.#o.db.insert(auditLog).values({ actor: 'system', action: 'sweep.gas_topup', target: sweeper.toLowerCase(), diff: { chainId, valueWei: value.toString(), txHash: hash } });
    this.#log('warn', 'topped up sweeper gas', { chainId, valueWei: value.toString() });
  }
}
