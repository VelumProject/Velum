import type { Address } from 'viem';
import type { ChainRegistry } from '@gw/chain';

/** On-chain signals for sybil rules. Implementations must never persist or log the address. */
export interface WalletReputation {
  /** Number of transactions the wallet has SENT (its nonce). */
  txCount(chainId: number, address: Address): Promise<number>;
  /** Time of the wallet's first outgoing transaction, or undefined if it never sent one. */
  firstActivity(chainId: number, address: Address): Promise<Date | undefined>;
}

/**
 * Plain JSON-RPC implementation: the nonce gives the tx count, and a binary search over historical nonces
 * (~log2(height) calls) finds the block of the first outgoing tx. Needs an RPC that serves historical state
 * (archive node); a receive-only wallet has no "first activity" and fails a wallet-age rule (conservative).
 */
export class RpcWalletReputation implements WalletReputation {
  readonly #chains: ChainRegistry;
  readonly #cache = new Map<string, { at: number; v: Date | undefined }>();
  constructor(chains: ChainRegistry) {
    this.#chains = chains;
  }

  async txCount(chainId: number, address: Address): Promise<number> {
    return this.#chains.client(chainId).getTransactionCount({ address, blockTag: 'latest' });
  }

  async firstActivity(chainId: number, address: Address): Promise<Date | undefined> {
    const k = `${chainId}:${address.toLowerCase()}`;
    const hit = this.#cache.get(k);
    if (hit && Date.now() - hit.at < 3_600_000) return hit.v;
    const pub = this.#chains.client(chainId);
    const head = await pub.getBlockNumber({ cacheTime: 0 }); // a cached (stale) head would miss recent activity
    let v: Date | undefined;
    if ((await pub.getTransactionCount({ address, blockNumber: head })) > 0) {
      // smallest block b with nonce(b) >= 1: the first tx was mined in b
      let lo = 0n;
      let hi = head;
      while (lo < hi) {
        const mid = (lo + hi) / 2n;
        if ((await pub.getTransactionCount({ address, blockNumber: mid })) > 0) hi = mid;
        else lo = mid + 1n;
      }
      v = new Date(Number((await pub.getBlock({ blockNumber: lo })).timestamp) * 1000);
    }
    this.#cache.set(k, { at: Date.now(), v });
    return v;
  }
}
