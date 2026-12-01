import { and, eq } from 'drizzle-orm';
import { getAddress, keccak256, toHex, type Address, type Hex } from 'viem';
import { DepositForwarderFactoryAbi, forwarderAddress, type ChainRegistry } from '@gw/chain';
import type { Hmacer } from '@gw/crypto';
import { depositAddresses, type Db } from '@gw/db';
import { loadChainConfig } from './config.ts';

/**
 * Deposit addresses: CREATE2 forwarders computed off-chain, so a user can deposit immediately; the contract is
 * only deployed (by the sweeper) once funds arrive. The salt is keccak256(HMAC('forwarder', accountId)): stable,
 * unguessable from the account id alone, and the same on every chain where the factory has the same address.
 */
export class DepositAddressService {
  readonly #initCodeHash = new Map<number, Hex>();
  private readonly db: Db;
  private readonly chains: ChainRegistry;
  private readonly hmac: Hmacer;

  constructor(db: Db, chains: ChainRegistry, hmac: Hmacer) {
    this.db = db;
    this.chains = chains;
    this.hmac = hmac;
  }

  saltFor(accountId: string): Hex {
    return keccak256(toHex(this.hmac.hex('forwarder', accountId)));
  }

  async #hash(chainId: number, factory: Address): Promise<Hex> {
    let h = this.#initCodeHash.get(chainId);
    if (!h) {
      h = await this.chains.client(chainId).readContract({ address: factory, abi: DepositForwarderFactoryAbi, functionName: 'initCodeHash' });
      this.#initCodeHash.set(chainId, h);
    }
    return h;
  }

  /** Idempotent: returns the account's forwarder on `chainId`, creating the DB mapping on first call. */
  async assign(accountId: string, chainId: number): Promise<{ address: Address; salt: Hex }> {
    const [existing] = await this.db
      .select()
      .from(depositAddresses)
      .where(and(eq(depositAddresses.accountId, accountId), eq(depositAddresses.chainId, chainId)));
    if (existing) return { address: getAddress(existing.address), salt: existing.salt as Hex };
    const cfg = await loadChainConfig(this.db, chainId);
    const salt = this.saltFor(accountId);
    const address = forwarderAddress(cfg.contracts.forwarderFactory, await this.#hash(chainId, cfg.contracts.forwarderFactory), salt);
    await this.db.insert(depositAddresses).values({ accountId, chainId, address: address.toLowerCase(), salt }).onConflictDoNothing();
    return { address, salt };
  }

  async list(accountId: string) {
    return this.db.select().from(depositAddresses).where(eq(depositAddresses.accountId, accountId));
  }
}
