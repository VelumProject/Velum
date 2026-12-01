import { custom, type Hex } from 'viem';
import { ChainRegistry } from '@gw/chain';

/**
 * Test-only chain registry with a mock JSON-RPC transport.
 * `smartWallets` simulates contract accounts: address -> the one signature its isValidSignature accepts.
 * viem's verifyMessage sends a deployless ERC-6492 validator eth_call whose calldata embeds (address, hash, signature);
 * the mock answers `true` only if both the wallet address and its accepted signature appear in that calldata.
 * EOAs get `false` from eth_call, so viem falls back to ecrecover exactly as on a real chain.
 */
export function mockChainRegistry(opts: { chainIds?: number[]; smartWallets?: Map<string, Hex>; rpcDown?: () => boolean } = {}): ChainRegistry {
  const wallets = opts.smartWallets ?? new Map<string, Hex>();
  const reg = new ChainRegistry({
    transportFactory: (c) =>
      custom({
        async request({ method, params }: { method: string; params?: unknown }) {
          if (opts.rpcDown?.()) throw new Error('rpc down');
          if (method === 'eth_chainId') return `0x${c.chainId.toString(16)}`;
          if (method === 'eth_getCode') {
            const addr = String((params as unknown[])[0]).toLowerCase();
            return wallets.has(addr) ? '0x6080604052' : '0x';
          }
          if (method === 'eth_call') {
            const data = String(((params as unknown[])[0] as { data?: string }).data ?? '').toLowerCase();
            for (const [addr, sig] of wallets) {
              if (data.includes(addr.slice(2)) && data.includes(sig.slice(2).toLowerCase())) return `0x${'0'.repeat(63)}1`;
            }
            return `0x${'0'.repeat(64)}`;
          }
          throw new Error(`mock rpc: unsupported ${method}`);
        },
      }),
  });
  reg.set((opts.chainIds ?? [31337]).map((chainId) => ({ chainId, name: `test-${chainId}`, rpcUrls: ['http://mock'], confirmations: 1 })));
  return reg;
}
