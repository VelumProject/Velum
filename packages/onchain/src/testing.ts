import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createTestClient, createWalletClient, encodeFunctionData, http, type Abi, type Address, type Hex, type PublicClient } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { AccountService } from '@gw/auth';
import { ChainRegistry, MerkleCreditDistributorAbi, StakingVaultAbi, type Deployment } from '@gw/chain';
import { Hmacer, LocalKms } from '@gw/crypto';
import { assets, chains } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { Ledger } from '@gw/ledger';
import { usdToMicro } from '@gw/shared';

/** Test-only: spawns Anvil and deploys the full contract set from contracts/out (run `pnpm contracts:build`). */
const here = fileURLToPath(new URL('.', import.meta.url));
export const OUT = join(here, '..', '..', '..', 'contracts', 'out');
export const ANVIL = process.env.ANVIL_BIN ?? 'anvil';
export const haveArtifacts = existsSync(join(OUT, 'Mocks.sol', 'MockStable.json'));

// Anvil's well-known dev keys (public; local chains only)
export const KEY0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const; // deployer / safe / keeper / poster
export const KEY1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const; // gas funder
export const KEY2 = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as const; // a staker wallet

const art = (file: string, name = file) => JSON.parse(readFileSync(join(OUT, `${file}.sol`, `${name}.json`), 'utf8')) as { abi: Abi; bytecode: { object: Hex } };

export interface Stack {
  url: string;
  pub: PublicClient;
  test: ReturnType<typeof createTestClient>;
  wallet: ReturnType<typeof createWalletClient>;
  deployer: Address;
  sweeperKey: Hex;
  d: Deployment;
  otherToken: Address;
  pricingOracle: Address;
  /** The BuybackBurner's mock DEX router and TWAP oracle (rate 0 until a test sets it). */
  router: Address;
  oracle: Address;
  h: TestDb;
  ledger: Ledger;
  hmac: Hmacer;
  kms: LocalKms;
  accounts: AccountService;
  registry: ChainRegistry;
  write(address: Address, abi: Abi, functionName: string, args: unknown[], key?: Hex): Promise<Hex>;
  mine(n: number): Promise<void>;
  close(): Promise<void>;
}

async function waitRpc(url: string) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if (r.ok) return;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`anvil did not start (ANVIL_BIN=${ANVIL})`);
}

export async function startStack(): Promise<Stack> {
  // ANVIL_PORT pins the port (e.g. so a reverse proxy can reach it); tests keep a random one
  const port = Number(process.env.ANVIL_PORT) || 21_000 + Math.floor(Math.random() * 2_000);
  const url = `http://127.0.0.1:${port}`;
  const proc: ChildProcess = spawn(ANVIL, ['--port', String(port), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
  proc.on('error', () => {});
  await waitRpc(url);

  const transport = http(url);
  const pub = createPublicClient({ chain: foundry, transport }) as PublicClient;
  const test = createTestClient({ chain: foundry, mode: 'anvil', transport });
  const acct0 = privateKeyToAccount(KEY0);
  const wallet = createWalletClient({ chain: foundry, transport, account: acct0 });
  const deploy = async (file: string, args: unknown[], name = file): Promise<Address> => {
    const a = art(file, name);
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
    return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
  };
  const write = async (address: Address, abi: Abi, functionName: string, args: unknown[], key: Hex = KEY0): Promise<Hex> => {
    const w = createWalletClient({ chain: foundry, transport, account: privateKeyToAccount(key) });
    const hash = await w.writeContract({ address, abi, functionName, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Error(`${functionName} reverted`);
    return hash;
  };

  const me = acct0.address;
  const sweeperKey = generatePrivateKey(); // fresh: starts with 0 ETH, exercises gas top-up
  const stable = await deploy('Mocks', [], 'MockStable');
  const otherToken = await deploy('Mocks', [], 'MockStable');
  const token = await deploy('PlatformToken', ['Velum', 'VELUM', 1_000_000_000n * 10n ** 18n, me]);
  const treasury = await deploy('Treasury', [me, 86_400n]);
  const factory = await deploy('DepositForwarder', [me, treasury, privateKeyToAccount(sweeperKey).address], 'DepositForwarderFactory');
  const timelock = me;
  const vaultImpl = await deploy('StakingVault', []);
  const vault = await deploy('ERC1967Proxy', [vaultImpl, encodeFunctionData({ abi: StakingVaultAbi, functionName: 'initialize', args: [token, me, timelock, 0n] })]);
  const distImpl = await deploy('MerkleCreditDistributor', []);
  const dist = await deploy('ERC1967Proxy', [distImpl, encodeFunctionData({ abi: MerkleCreditDistributorAbi, functionName: 'initialize', args: [me, me, timelock] })]);
  const router = await deploy('Mocks', [], 'MockRouter');
  const oracle = await deploy('Mocks', [], 'MockOracle');
  const pricingOracle = await deploy('Mocks', [], 'MockOracle');
  const burner = await deploy('BuybackBurner', [me, me, stable, token, router, oracle, 300n]);
  const billing = await deploy('BillingCommitment', [me, me]);
  const pay = await deploy('PaymentRouter402', [me, me, treasury]);
  const d: Deployment = {
    chainId: 31337,
    safe: me,
    timelock,
    token,
    treasury,
    forwarderFactory: factory,
    stakingVault: vault,
    creditDistributor: dist,
    buybackBurner: burner,
    billingCommitment: billing,
    paymentRouter402: pay,
    stable,
    deployedAt: 0,
    startBlock: 0,
  };

  const h = await createTestDb();
  await h.db.insert(chains).values({ chainId: 31337, name: 'anvil', rpcUrls: [url], confirmations: 2, blockTimeMs: 1000, contracts: d as unknown as Record<string, unknown> });
  await h.db.insert(assets).values([
    { chainId: 31337, address: stable.toLowerCase(), symbol: 'mUSD', decimals: 6, kind: 'stable', priceSource: 'peg', reviewThresholdUsd: usdToMicro('10000') },
    { chainId: 31337, address: token.toLowerCase(), symbol: 'VELUM', decimals: 18, kind: 'token', priceSource: 'twap', reviewThresholdUsd: usdToMicro('10000') },
  ]);
  const hmac = new Hmacer(randomBytes(32).toString('base64'));
  const kms = new LocalKms(randomBytes(32).toString('base64'));
  const ledger = new Ledger(h.db);
  await ledger.ensureSystemAccounts();
  return {
    url,
    pub,
    test,
    wallet,
    deployer: me,
    sweeperKey,
    d,
    otherToken,
    pricingOracle,
    router,
    oracle,
    h,
    ledger,
    hmac,
    kms,
    accounts: new AccountService(h.db, kms, hmac),
    registry: await ChainRegistry.fromDb(h.db),
    write,
    mine: async (n) => {
      await test.mine({ blocks: n });
    },
    close: async () => {
      proc.kill();
      await h.close();
    },
  };
}
