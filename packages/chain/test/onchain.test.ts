import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, decodeEventLog, encodeFunctionData, http, keccak256, toHex, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import {
  BillingCommitmentAbi,
  creditTree,
  DepositForwarderFactoryAbi,
  forwarderAddress,
  forwarderInitCodeHash,
  MerkleCreditDistributorAbi,
  proofFor,
  receiptTree,
  type Receipt,
} from '../src/index.ts';

/**
 * Cross-language checks against the REAL compiled contracts on a local Anvil:
 * Merkle trees/proofs built in TypeScript must verify in Solidity, and CREATE2 deposit addresses predicted
 * off-chain must equal the factory's. Needs `forge build` output and an `anvil` binary (ANVIL_BIN or PATH).
 */
const here = fileURLToPath(new URL('.', import.meta.url));
const OUT = join(here, '..', '..', '..', 'contracts', 'out');
const ANVIL = process.env.ANVIL_BIN ?? 'anvil';
const haveArtifacts = existsSync(join(OUT, 'BillingCommitment.sol', 'BillingCommitment.json'));
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const; // anvil #0 (public dev key)

const artifact = (file: string, name = file) => {
  const j = JSON.parse(readFileSync(join(OUT, `${file}.sol`, `${name}.json`), 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return j;
};

let anvil: ChildProcess | undefined;
let url = '';
let started = false;

beforeAll(async () => {
  if (!haveArtifacts) return;
  const port = 19_000 + Math.floor(Math.random() * 2_000);
  url = `http://127.0.0.1:${port}`;
  anvil = spawn(ANVIL, ['--port', String(port), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
  anvil.on('error', () => {});
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if (r.ok) {
        started = true;
        break;
      }
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}, 30_000);

afterAll(() => {
  anvil?.kill();
});

describe.skipIf(!haveArtifacts)('on-chain cross-checks (Anvil + Foundry artifacts)', () => {
  const account = privateKeyToAccount(KEY);
  const clients = () => {
    if (!started) throw new Error(`anvil not available (set ANVIL_BIN); tried "${ANVIL}"`);
    const transport = http(url);
    return { pub: createPublicClient({ chain: foundry, transport }), wallet: createWalletClient({ chain: foundry, transport, account }) };
  };
  const deploy = async (file: string, args: unknown[], name = file): Promise<Address> => {
    const { pub, wallet } = clients();
    const a = artifact(file, name);
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args });
    const r = await pub.waitForTransactionReceipt({ hash });
    return r.contractAddress!;
  };

  it('billing receipts committed from a TS-built tree verify on chain', async () => {
    const { pub, wallet } = clients();
    const billing = await deploy('BillingCommitment', [account.address, account.address]);
    const receipts: Receipt[] = Array.from({ length: 9 }, (_, i) => ({
      callId: keccak256(toHex(`call-${i}`)).slice(0, 34) as Hex, // bytes16
      accountHmac: keccak256(toHex(`acct-${i % 4}`)),
      model: i % 2 ? 'anthropic/claude-opus-5-5' : 'mock/chat-small',
      costMicroUsd: 1_000n + BigInt(i) * 17n,
      ts: 1_790_000_000n + BigInt(i),
    }));
    const tree = receiptTree(receipts);
    const total = receipts.reduce((s, r) => s + r.costMicroUsd, 0n);
    await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: billing, abi: BillingCommitmentAbi, functionName: 'commit', args: [20_421n, tree.root as Hex, 9n, total] }) });
    for (const [i, r] of receipts.entries()) {
      const ok = await pub.readContract({ address: billing, abi: BillingCommitmentAbi, functionName: 'verifyReceipt', args: [20_421n, r.callId, r.accountHmac, r.model, r.costMicroUsd, r.ts, proofFor(tree, i)] });
      expect(ok).toBe(true);
    }
    const tampered = await pub.readContract({ address: billing, abi: BillingCommitmentAbi, functionName: 'verifyReceipt', args: [20_421n, receipts[0]!.callId, receipts[0]!.accountHmac, receipts[0]!.model, 1n, receipts[0]!.ts, proofFor(tree, 0)] });
    expect(tampered).toBe(false);
  });

  it('credit rewards from a TS-built tree can be claimed through the UUPS proxy', async () => {
    const { pub, wallet } = clients();
    const impl = await deploy('MerkleCreditDistributor', []);
    const init = encodeFunctionData({ abi: MerkleCreditDistributorAbi, functionName: 'initialize', args: [account.address, account.address, account.address] });
    const proxy = await deploy('ERC1967Proxy', [impl, init]);
    const rewards = Array.from({ length: 6 }, (_, i) => ({ account: privateKeyToAccount(keccak256(toHex(`k${i}`))).address, epoch: 494_123n, amountMicroUsd: 10_000n * BigInt(i + 1) }));
    const tree = creditTree(rewards);
    await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: proxy, abi: MerkleCreditDistributorAbi, functionName: 'postRoot', args: [494_123n, tree.root as Hex, 210_000n] }) });
    const r = rewards[3]!;
    const hash = await wallet.writeContract({ address: proxy, abi: MerkleCreditDistributorAbi, functionName: 'claim', args: [r.account, r.epoch, r.amountMicroUsd, proofFor(tree, 3)] });
    const rcpt = await pub.waitForTransactionReceipt({ hash });
    const ev = decodeEventLog({ abi: MerkleCreditDistributorAbi, data: rcpt.logs[0]!.data, topics: rcpt.logs[0]!.topics });
    expect(ev).toMatchObject({ eventName: 'Claimed', args: { epoch: 494_123n, account: r.account, amountMicroUsd: 40_000n } });
    expect(await pub.readContract({ address: proxy, abi: MerkleCreditDistributorAbi, functionName: 'claimed', args: [r.epoch, r.account] })).toBe(true);
  });

  it('CREATE2 deposit addresses predicted off-chain equal the factory', async () => {
    const { pub } = clients();
    const treasury = privateKeyToAccount(keccak256(toHex('treasury'))).address;
    const factory = await deploy('DepositForwarder', [account.address, treasury, account.address], 'DepositForwarderFactory');
    const onchainHash = await pub.readContract({ address: factory, abi: DepositForwarderFactoryAbi, functionName: 'initCodeHash' });
    const creation = artifact('DepositForwarder', 'DepositForwarder').bytecode.object;
    expect(forwarderInitCodeHash(creation, treasury)).toBe(onchainHash);
    for (const s of ['acct-1', 'acct-2', 'acct-3']) {
      const salt = keccak256(toHex(s));
      const predicted = forwarderAddress(factory, onchainHash, salt);
      expect(predicted).toBe(await pub.readContract({ address: factory, abi: DepositForwarderFactoryAbi, functionName: 'computeAddress', args: [salt] }));
    }
  });
});
