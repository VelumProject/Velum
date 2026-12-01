export * from './abis.ts';
export * from './contracts.ts';
import { eq } from 'drizzle-orm';
import { createPublicClient, defineChain, fallback, http, type PublicClient, type Transport } from 'viem';
import { chains, type Db } from '@gw/db';

export interface ChainInfo {
  chainId: number;
  name: string;
  rpcUrls: string[];
  confirmations: number;
}

/**
 * Registry of enabled chains, loaded from the `chains` table, with one lazily-created viem PublicClient each.
 * `transportFactory` lets tests inject a mock transport.
 */
export class ChainRegistry {
  readonly #clients = new Map<number, PublicClient>();
  #chains = new Map<number, ChainInfo>();
  readonly #transportFactory: (c: ChainInfo) => Transport;

  constructor(opts: { transportFactory?: (c: ChainInfo) => Transport } = {}) {
    this.#transportFactory =
      opts.transportFactory ?? ((c) => fallback(c.rpcUrls.map((u) => http(u, { timeout: 10_000, retryCount: 1 }))));
  }

  static async fromDb(db: Db, opts: { transportFactory?: (c: ChainInfo) => Transport } = {}): Promise<ChainRegistry> {
    const r = new ChainRegistry(opts);
    await r.reload(db);
    return r;
  }

  async reload(db: Db): Promise<void> {
    const rows = await db.select().from(chains).where(eq(chains.enabled, true));
    this.set(rows.map((c) => ({ chainId: c.chainId, name: c.name, rpcUrls: c.rpcUrls, confirmations: c.confirmations })));
  }

  set(list: ChainInfo[]): void {
    this.#chains = new Map(list.map((c) => [c.chainId, c]));
    this.#clients.clear();
  }

  isEnabled(chainId: number): boolean {
    return this.#chains.has(chainId);
  }

  enabledIds(): number[] {
    return [...this.#chains.keys()];
  }

  client(chainId: number): PublicClient {
    const info = this.#chains.get(chainId);
    if (!info) throw new Error(`chain ${chainId} is not enabled`);
    let c = this.#clients.get(chainId);
    if (!c) {
      const chain = defineChain({
        id: info.chainId,
        name: info.name,
        nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
        rpcUrls: { default: { http: info.rpcUrls } },
      });
      c = createPublicClient({ chain, transport: this.#transportFactory(info) }) as PublicClient;
      this.#clients.set(chainId, c);
    }
    return c;
  }
}
