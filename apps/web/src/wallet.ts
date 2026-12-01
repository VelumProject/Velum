import { createWalletClient, encodeFunctionData, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { api, BRAND } from './lib.ts';

/** What the console needs from a wallet. The server only ever sees signatures, never keys. */
export interface Wallet {
  kind: 'injected' | 'dev';
  address: Address;
  chainId: number;
  signMessage(message: string): Promise<Hex>;
  sendTransaction(tx: { to: Address; data: Hex }): Promise<Hex>;
}

interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}
const injected = () => (window as unknown as { ethereum?: Eip1193 }).ethereum;
export const hasInjectedWallet = () => Boolean(injected());

export async function connectInjected(): Promise<Wallet> {
  const eth = injected();
  if (!eth) throw new Error('No browser wallet found. Install one (any EIP-1193 wallet) and reload.');
  const [address] = (await eth.request({ method: 'eth_requestAccounts' })) as Address[];
  if (!address) throw new Error('The wallet did not share an account.');
  const chainId = Number.parseInt((await eth.request({ method: 'eth_chainId' })) as string, 16);
  return {
    kind: 'injected',
    address,
    chainId,
    signMessage: async (message) => (await eth.request({ method: 'personal_sign', params: [message, address] })) as Hex,
    sendTransaction: async (tx) => (await eth.request({ method: 'eth_sendTransaction', params: [{ from: address, to: tx.to, data: tx.data }] })) as Hex,
  };
}

// ---------------------------------------------------------------- DEV wallet (local Anvil only)
export interface DevStack {
  rpcUrl: string;
  chainId: number;
  stable: Address;
  token: Address;
  stakingVault: Address;
  creditDistributor: Address;
  /** Public Anvil dev keys: #1 is the local stack's bootstrap admin, #0 holds the test token supply. */
  adminKey?: Hex;
  faucetKey?: Hex;
}

/** Present only while `pnpm dev:stack` runs (it writes /devstack.json). Never in a production build. */
export async function loadDevStack(): Promise<DevStack | undefined> {
  if (!import.meta.env.DEV) return undefined;
  try {
    const r = await fetch('/devstack.json', { cache: 'no-store' });
    return r.ok ? ((await r.json()) as DevStack) : undefined;
  } catch {
    return undefined;
  }
}

const DEV_KEY = 'devwallet.key';
export async function connectDev(stack: DevStack): Promise<Wallet> {
  let key = sessionStorage.getItem(DEV_KEY) as Hex | null;
  if (!key) {
    key = generatePrivateKey();
    sessionStorage.setItem(DEV_KEY, key);
  }
  const account = privateKeyToAccount(key);
  const chain = { id: stack.chainId, name: 'Local', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [stack.rpcUrl] } } } as const;
  const client = createWalletClient({ account, chain, transport: http(stack.rpcUrl) });
  // fund the burner with gas on the local chain
  await fetch(stack.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'anvil_setBalance', params: [account.address, '0x56BC75E2D63100000'] }) });
  return {
    kind: 'dev',
    address: account.address,
    chainId: stack.chainId,
    signMessage: (message) => account.signMessage({ message }),
    sendTransaction: (tx) => client.sendTransaction({ to: tx.to, data: tx.data }),
  };
}

/** DEV: anyone can mint the local mock stablecoin; send some to the deposit address. */
export async function devMint(stack: DevStack, w: Wallet, to: Address, usd: number): Promise<Hex> {
  const data = encodeFunctionData({ abi: parseAbi(['function mint(address to, uint256 amount)']), functionName: 'mint', args: [to, BigInt(Math.round(usd * 1e6))] });
  return w.sendTransaction({ to: stack.stable, data });
}

// ---------------------------------------------------------------- Sign-In with Ethereum
/** SIWE against `/api/auth` (users) or `/api/admin/auth` (allow-listed admins; TOTP follows). */
export async function signIn<T = unknown>(w: Wallet, base = '/api/auth'): Promise<T> {
  const { nonce } = await api<{ nonce: string }>(`${base}/nonce`, { method: 'POST', body: {} });
  const message = createSiweMessage({
    domain: location.host,
    address: w.address,
    statement: `Sign in to ${BRAND}. This signature proves you own this wallet; it costs nothing and moves no funds.`,
    uri: location.origin,
    version: '1',
    chainId: w.chainId,
    nonce,
    issuedAt: new Date(),
    expirationTime: new Date(Date.now() + 10 * 60_000),
  });
  const signature = await w.signMessage(message);
  return api<T>(`${base}/verify`, { method: 'POST', body: { message, signature } });
}

/** DEV: a wallet for a known local key (e.g. the local stack's bootstrap admin, Anvil #1). */
export async function connectDevKey(stack: DevStack, key: Hex): Promise<Wallet> {
  const account = privateKeyToAccount(key);
  const chain = { id: stack.chainId, name: 'Local', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [stack.rpcUrl] } } } as const;
  const client = createWalletClient({ account, chain, transport: http(stack.rpcUrl) });
  return { kind: 'dev', address: account.address, chainId: stack.chainId, signMessage: (message) => account.signMessage({ message }), sendTransaction: (tx) => client.sendTransaction({ to: tx.to, data: tx.data }) };
}
