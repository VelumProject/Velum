import { parseAbi, type Address } from 'viem';
import type { ChainRegistry } from '@gw/chain';
import { rawToMicro } from '@gw/shared';
import type { AssetInfo } from './config.ts';

/** Micro-USD per ONE whole token, or undefined when the source can't price it right now. */
export interface PriceSource {
  readonly name: string;
  price(chainId: number, asset: AssetInfo): Promise<bigint | undefined>;
}

export type PriceResult = { ok: true; usdMicro: bigint; priceMicro: bigint } | { ok: false; reason: string };

/**
 * Stablecoins are priced at the peg. Anything else needs BOTH an on-chain TWAP and an independent off-chain
 * quote that agree within `maxDeviationBps`; the lower of the two is used (never over-credit). Otherwise the
 * deposit is routed to manual review.
 */
export class PriceService {
  readonly #onchain: PriceSource | undefined;
  readonly #offchain: PriceSource | undefined;
  readonly #maxDeviationBps: bigint;

  constructor(opts: { onchain?: PriceSource; offchain?: PriceSource; maxDeviationBps?: number } = {}) {
    this.#onchain = opts.onchain;
    this.#offchain = opts.offchain;
    this.#maxDeviationBps = BigInt(opts.maxDeviationBps ?? 200);
  }

  async value(chainId: number, asset: AssetInfo, amountRaw: bigint): Promise<PriceResult> {
    if (asset.kind === 'stable') {
      return { ok: true, priceMicro: 1_000_000n, usdMicro: rawToMicro(amountRaw, asset.decimals, 1_000_000n) };
    }
    const [a, b] = await Promise.all([
      this.#onchain?.price(chainId, asset).catch(() => undefined),
      this.#offchain?.price(chainId, asset).catch(() => undefined),
    ]);
    if (!a || !b) return { ok: false, reason: `unpriced (${!a ? 'no on-chain TWAP' : 'no off-chain quote'})` };
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    if ((hi - lo) * 10_000n > lo * this.#maxDeviationBps) return { ok: false, reason: `price sources disagree (${a} vs ${b} micro-USD)` };
    return { ok: true, priceMicro: lo, usdMicro: rawToMicro(amountRaw, asset.decimals, lo) };
  }
}

const ORACLE_ABI = parseAbi(['function consult(address tokenIn, uint256 amountIn, address tokenOut) view returns (uint256)']);

/** Asks the chain's TWAP oracle (same ITwapOracle the BuybackBurner uses) how much stablecoin 1 token is worth. */
export class TwapOracleSource implements PriceSource {
  readonly name = 'twap';
  private readonly chains: ChainRegistry;
  private readonly oracles: Record<number, { oracle: Address; stable: Address; stableDecimals: number }>;

  constructor(chains: ChainRegistry, oracles: Record<number, { oracle: Address; stable: Address; stableDecimals: number }>) {
    this.chains = chains;
    this.oracles = oracles;
  }

  async price(chainId: number, asset: AssetInfo): Promise<bigint | undefined> {
    const o = this.oracles[chainId];
    if (!o) return undefined;
    const out = await this.chains.client(chainId).readContract({ address: o.oracle, abi: ORACLE_ABI, functionName: 'consult', args: [asset.address, 10n ** BigInt(asset.decimals), o.stable] });
    return out === 0n ? undefined : rawToMicro(out, o.stableDecimals, 1_000_000n);
  }
}

/** Fixed quotes (tests, or an operator-maintained fallback). A real off-chain feed implements PriceSource too. */
export class StaticPriceSource implements PriceSource {
  readonly name = 'static';
  private readonly prices: Record<string, bigint>;
  constructor(prices: Record<string, bigint>) {
    this.prices = prices;
  }
  async price(chainId: number, asset: AssetInfo): Promise<bigint | undefined> {
    return this.prices[`${chainId}:${asset.address.toLowerCase()}`];
  }
}
