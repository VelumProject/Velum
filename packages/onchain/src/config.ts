import { eq } from 'drizzle-orm';
import { getAddress, type Address } from 'viem';
import { parseDeployment, type Deployment } from '@gw/chain';
import { assets, chains, type Db } from '@gw/db';

export interface AssetInfo {
  id: number;
  address: Address; // checksummed
  symbol: string;
  decimals: number;
  kind: 'stable' | 'token';
  priceSource: string;
  reviewThresholdUsd: bigint;
  /** Non-stable deposits are credited at price x (1 - haircut). */
  haircutBps: number;
}

export interface ChainConfig {
  chainId: number;
  confirmations: number;
  useFinality: boolean;
  blockTimeMs: number;
  contracts: Deployment;
  assets: AssetInfo[];
}

/** Loads one enabled chain that has a deployment registry. Throws if misconfigured (fail fast). */
export async function loadChainConfig(db: Db, chainId: number): Promise<ChainConfig> {
  const [c] = await db.select().from(chains).where(eq(chains.chainId, chainId));
  if (!c || !c.enabled) throw new Error(`chain ${chainId} is not enabled`);
  if (!c.contracts) throw new Error(`chain ${chainId} has no deployment registry (chains.contracts)`);
  const contracts = parseDeployment(c.contracts);
  if (contracts.chainId !== chainId) throw new Error(`chain ${chainId}: registry is for chain ${contracts.chainId}`);
  const rows = await db.select().from(assets).where(eq(assets.chainId, chainId));
  return {
    chainId,
    confirmations: c.confirmations,
    useFinality: c.useFinality,
    blockTimeMs: c.blockTimeMs,
    contracts,
    assets: rows.map((a) => ({
      id: a.id,
      address: getAddress(a.address),
      symbol: a.symbol,
      decimals: a.decimals,
      kind: a.kind,
      priceSource: a.priceSource,
      reviewThresholdUsd: a.reviewThresholdUsd,
      haircutBps: a.haircutBps,
    })),
  };
}

export async function chainsWithContracts(db: Db): Promise<number[]> {
  const rows = await db.select({ id: chains.chainId, contracts: chains.contracts, enabled: chains.enabled }).from(chains);
  return rows.filter((r) => r.enabled && r.contracts).map((r) => r.id);
}
