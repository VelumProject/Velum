import { createWalletClient, custom, type Abi, type Address, type Hex, type PublicClient, type TransactionReceipt } from 'viem';
import type { ChainRegistry } from '@gw/chain';
import type { TxSignerProvider } from '@gw/onchain';

/** Sends one contract call with the keeper signer and waits for the receipt; throws on revert. */
export async function sendTx(
  chains: ChainRegistry,
  signer: TxSignerProvider,
  chainId: number,
  call: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] },
): Promise<{ hash: Hex; receipt: TransactionReceipt; pub: PublicClient }> {
  const pub = chains.client(chainId);
  const account = await signer.account(chainId);
  const wallet = createWalletClient({ account, chain: pub.chain, transport: custom(pub) });
  const hash = await wallet.writeContract({ ...call, chain: pub.chain, account } as Parameters<typeof wallet.writeContract>[0]);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${call.functionName} reverted (${hash})`);
  return { hash, receipt, pub };
}

export type Log = (level: 'info' | 'warn' | 'error', msg: string, data: Record<string, unknown>) => void;
