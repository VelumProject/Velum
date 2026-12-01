import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { erc20Abi, parseEventLogs, type Address, type TransactionReceipt } from 'viem';
import { BuybackBurnerAbi, TreasuryAbi, type ChainRegistry } from '@gw/chain';
import { assets, auditLog, buybackRuns, deposits, type Db } from '@gw/db';
import type { Ledger } from '@gw/ledger';
import { loadChainConfig, type ChainConfig, type TxSignerProvider } from '@gw/onchain';
import { minBig } from '@gw/shared';
import type { EconomyConfig } from './config.ts';
import { sendTx, type Log } from './tx.ts';

export interface BuybackDeps {
  db: Db;
  ledger: Ledger;
  chains: ChainRegistry;
  cfg: EconomyConfig;
  /** Keeper signer: BUYBACK_ROLE on the Treasury (capped, burner-only) + KEEPER_ROLE on the BuybackBurner. */
  signer: TxSignerProvider;
  log?: Log;
}

export interface RunOutcome {
  runId: string;
  kind: 'buyback' | 'burn';
  status: 'funded' | 'done' | 'failed';
  amountRaw: bigint;
  amountMicro: bigint;
  burnedRaw?: bigint;
  error?: string;
}

const ORACLE_ABI = [
  { type: 'function', name: 'consult', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'uint256' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const;

/**
 * Buyback & burn keeper. Each run is persisted step by step (planned -> funded -> done) and resumed after a
 * crash; at most one unfinished run per (chain, kind) exists (unique partial index).
 *
 *  buyback: when `burn_reserve` (USD credit set aside by the revenue split) >= threshold:
 *           Treasury.fundBuyback(stable) -> BuybackBurner.buyback(minOut from the TWAP oracle - slippage)
 *           -> ledger burn_reserve -> treasury (the reserve has left the platform as burned tokens).
 *  burn:    platform tokens received as payment and swept to the treasury -> Treasury.fundBurn -> burnHeld().
 */
export class BuybackKeeper {
  readonly #d: BuybackDeps;
  constructor(d: BuybackDeps) {
    this.#d = d;
  }

  #log(level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown> = {}) {
    this.#d.log?.(level, msg, data);
  }

  async #open(chainId: number, kind: 'buyback' | 'burn') {
    const [r] = await this.#d.db
      .select()
      .from(buybackRuns)
      .where(and(eq(buybackRuns.chainId, chainId), eq(buybackRuns.kind, kind), inArray(buybackRuns.status, ['planned', 'funded'])));
    return r;
  }

  async #balance(c: ChainConfig, token: Address, holder: Address): Promise<bigint> {
    return this.#d.chains.client(c.chainId).readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [holder] });
  }

  // ------------------------------------------------------------------ buyback

  async buyback(chainId: number): Promise<RunOutcome | undefined> {
    const { db, ledger, cfg } = this.#d;
    const c = await loadChainConfig(db, chainId);
    let run = await this.#open(chainId, 'buyback');
    if (!run) {
      const reserve = (await ledger.systemBalances()).burn_reserve;
      if (reserve < cfg.buyback.thresholdUsdMicro || reserve === 0n) return undefined;
      const stable = c.assets.find((a) => a.address.toLowerCase() === c.contracts.stable.toLowerCase());
      if (!stable) throw new Error(`chain ${chainId}: deployment stablecoin is not a tracked asset`);
      const amountMicro = minBig(reserve, cfg.buyback.maxPerRunUsdMicro);
      const amountRaw = (amountMicro * 10n ** BigInt(stable.decimals)) / 1_000_000n;
      const [ins] = await db.insert(buybackRuns).values({ chainId, kind: 'buyback', amountMicro, amountRaw, status: 'planned' }).onConflictDoNothing().returning();
      if (!ins) return undefined; // another keeper got there first
      run = ins;
    }
    return this.#advance(c, run, async () => {
      // spend only what the run planned; the burner may hold more (e.g. a previous crash after funding)
      const pub = this.#d.chains.client(chainId);
      const oracle = (await pub.readContract({ address: c.contracts.buybackBurner, abi: BuybackBurnerAbi, functionName: 'oracle' })) as Address;
      const quote = await pub.readContract({ address: oracle, abi: ORACLE_ABI, functionName: 'consult', args: [c.contracts.stable, run.amountRaw, c.contracts.token] });
      const minOut = (quote * BigInt(10_000 - cfg.buyback.slippageBps)) / 10_000n;
      if (minOut === 0n) throw new Error('TWAP oracle quotes 0: refusing to swap');
      const deadline = (await pub.getBlock()).timestamp + 600n;
      const r = await sendTx(this.#d.chains, this.#d.signer, chainId, { address: c.contracts.buybackBurner, abi: BuybackBurnerAbi, functionName: 'buyback', args: [run.amountRaw, minOut, deadline] });
      return { hash: r.hash, burned: burnedFrom(r.receipt, 'Buyback') };
    });
  }

  // ------------------------------------------------------------------ token payments -> burn

  async burnTokenPayments(chainId: number): Promise<RunOutcome | undefined> {
    const { db, cfg } = this.#d;
    if (cfg.tokenPaymentRoute !== 'burn') return undefined;
    const c = await loadChainConfig(db, chainId);
    let run = await this.#open(chainId, 'burn');
    if (!run) {
      run = await db.transaction(async (tx) => {
        const due = await tx
          .select({ ref: deposits.ref, amountRaw: deposits.amountRaw })
          .from(deposits)
          .innerJoin(assets, eq(assets.id, deposits.assetId))
          .where(and(eq(deposits.chainId, chainId), eq(assets.address, c.contracts.token.toLowerCase()), eq(deposits.status, 'credited'), isNotNull(deposits.sweptAt), isNull(deposits.burnRunId)));
        const amountRaw = due.reduce((s, d) => s + d.amountRaw, 0n);
        if (amountRaw === 0n) return undefined;
        const [ins] = await tx.insert(buybackRuns).values({ chainId, kind: 'burn', amountRaw, status: 'planned' }).onConflictDoNothing().returning();
        if (!ins) return undefined;
        await tx.update(deposits).set({ burnRunId: ins.id }).where(inArray(deposits.ref, due.map((d) => d.ref)));
        return ins;
      });
      if (!run) return undefined;
    }
    return this.#advance(c, run, async () => {
      const r = await sendTx(this.#d.chains, this.#d.signer, chainId, { address: c.contracts.buybackBurner, abi: BuybackBurnerAbi, functionName: 'burnHeld', args: [] });
      return { hash: r.hash, burned: burnedFrom(r.receipt, 'Burned') };
    });
  }

  // ------------------------------------------------------------------ shared state machine

  async #advance(c: ChainConfig, run: typeof buybackRuns.$inferSelect, exec: () => Promise<{ hash: string; burned: bigint }>): Promise<RunOutcome> {
    const { db, ledger, chains, signer } = this.#d;
    const kind = run.kind;
    const base = { runId: run.id, kind, amountRaw: run.amountRaw, amountMicro: run.amountMicro };
    const token = kind === 'buyback' ? c.contracts.stable : c.contracts.token;

    if (run.status === 'planned') {
      try {
        // Crash between "fund tx mined" and "status saved" must not fund twice: the burner already holding the
        // amount means this step happened.
        let fundTx: string | null = null;
        if ((await this.#balance(c, token, c.contracts.buybackBurner)) < run.amountRaw) {
          fundTx = (await sendTx(chains, signer, c.chainId, { address: c.contracts.treasury, abi: TreasuryAbi, functionName: kind === 'buyback' ? 'fundBuyback' : 'fundBurn', args: [run.amountRaw] })).hash;
        }
        await db.update(buybackRuns).set({ status: 'funded', fundTx, updatedAt: new Date() }).where(eq(buybackRuns.id, run.id));
        await db.insert(auditLog).values({ actor: 'system', action: `${kind}.funded`, target: run.id, diff: { chainId: c.chainId, amountRaw: run.amountRaw.toString(), fundTx } });
      } catch (e) {
        // Funding failed (cap reached, paused, no balance): nothing moved, the run is closed; the reserve stays.
        const error = String(e).slice(0, 300);
        await db.transaction(async (tx) => {
          await tx.update(buybackRuns).set({ status: 'failed', error, updatedAt: new Date() }).where(eq(buybackRuns.id, run.id));
          if (kind === 'burn') await tx.update(deposits).set({ burnRunId: null }).where(eq(deposits.burnRunId, run.id));
          await tx.insert(auditLog).values({ actor: 'system', action: `${kind}.failed`, target: run.id, diff: { chainId: c.chainId, stage: 'fund', error } });
        });
        this.#log('error', `${kind} funding failed`, { chainId: c.chainId, runId: run.id });
        return { ...base, status: 'failed', error };
      }
    }

    try {
      const { hash, burned } = await exec();
      await db.transaction(async (tx) => {
        let journalTxId: string | null = null;
        if (kind === 'buyback' && run.amountMicro > 0n) {
          journalTxId = (await ledger.transfer({ type: 'buyback', idemKey: `buyback:${run.id}`, from: { system: 'burn_reserve' }, to: { system: 'treasury' }, amount: run.amountMicro, meta: { runId: run.id, txHash: hash, burnedRaw: burned.toString() } }, tx)).txId;
        }
        await tx.update(buybackRuns).set({ status: 'done', execTx: hash, burnedRaw: burned, journalTxId, error: null, updatedAt: new Date() }).where(eq(buybackRuns.id, run.id));
        await tx.insert(auditLog).values({ actor: 'system', action: `${kind}.done`, target: run.id, diff: { chainId: c.chainId, amountRaw: run.amountRaw.toString(), burnedRaw: burned.toString(), txHash: hash } });
      });
      return { ...base, status: 'done', burnedRaw: burned };
    } catch (e) {
      // Funds sit in the burner (which can only swap-and-burn or burn them): keep the run 'funded' and retry.
      const error = String(e).slice(0, 300);
      await db.update(buybackRuns).set({ error, updatedAt: new Date() }).where(eq(buybackRuns.id, run.id));
      this.#log('warn', `${kind} execution failed; will retry`, { chainId: c.chainId, runId: run.id });
      return { ...base, status: 'funded', error };
    }
  }
}

function burnedFrom(receipt: TransactionReceipt, eventName: 'Buyback' | 'Burned'): bigint {
  const [ev] = parseEventLogs({ abi: BuybackBurnerAbi, logs: receipt.logs, eventName });
  const args = ev?.args as { amountBurned?: bigint; amount?: bigint } | undefined;
  return args?.amountBurned ?? args?.amount ?? 0n;
}
