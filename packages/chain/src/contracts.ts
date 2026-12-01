import { readFileSync } from 'node:fs';
import { StandardMerkleTree } from '@openzeppelin/merkle-tree';
import { encodeAbiParameters, getContractAddress, isAddress, keccak256, type Address, type Hex } from 'viem';
import { z } from 'zod';

// ---------------------------------------------------------------- deployment registry

const addr = z.string().refine((s) => isAddress(s), 'invalid address') as unknown as z.ZodType<Address>;

/** Shape written by contracts/script/Deploy.s.sol to contracts/deployments/<chainId>.json. */
export const deploymentSchema = z.object({
  chainId: z.number().int(),
  safe: addr,
  timelock: addr,
  token: addr,
  treasury: addr,
  forwarderFactory: addr,
  stakingVault: addr,
  creditDistributor: addr,
  buybackBurner: addr,
  billingCommitment: addr,
  paymentRouter402: addr,
  stable: addr,
  deployedAt: z.number().int(),
  startBlock: z.number().int(),
});
export type Deployment = z.infer<typeof deploymentSchema>;

export function parseDeployment(json: unknown): Deployment {
  return deploymentSchema.parse(json);
}

export function loadDeploymentFile(path: string): Deployment {
  return parseDeployment(JSON.parse(readFileSync(path, 'utf8')));
}

// ---------------------------------------------------------------- deposit forwarders (CREATE2)

/** keccak256(creationCode ++ abi.encode(treasury)): equals DepositForwarderFactory.initCodeHash(). */
export function forwarderInitCodeHash(creationCode: Hex, treasury: Address): Hex {
  return keccak256(`${creationCode}${encodeAbiParameters([{ type: 'address' }], [treasury]).slice(2)}` as Hex);
}

/** Deposit address for `salt`, computable before the forwarder exists (same as factory.computeAddress). */
export function forwarderAddress(factory: Address, initCodeHash: Hex, salt: Hex): Address {
  return getContractAddress({ opcode: 'CREATE2', from: factory, salt, bytecodeHash: initCodeHash });
}

// ---------------------------------------------------------------- Merkle trees (OZ StandardMerkleTree)

/** Billing receipt: matches BillingCommitment.receiptLeaf. */
export interface Receipt {
  callId: Hex; // bytes16
  accountHmac: Hex; // bytes32
  model: string;
  costMicroUsd: bigint;
  ts: bigint; // unix seconds (uint64)
}
const RECEIPT_TYPES = ['bytes16', 'bytes32', 'string', 'uint256', 'uint64'];

export function receiptTree(receipts: Receipt[]) {
  return StandardMerkleTree.of(
    receipts.map((r) => [r.callId, r.accountHmac, r.model, r.costMicroUsd.toString(), r.ts.toString()]),
    RECEIPT_TYPES,
  );
}

/** Platform-credit reward: matches MerkleCreditDistributor.leaf(account, epoch, amountMicroUsd). */
export interface CreditReward {
  account: Address;
  epoch: bigint;
  amountMicroUsd: bigint;
}
const CREDIT_TYPES = ['address', 'uint256', 'uint256'];

export function creditTree(rewards: CreditReward[]) {
  return StandardMerkleTree.of(
    rewards.map((r) => [r.account, r.epoch.toString(), r.amountMicroUsd.toString()]),
    CREDIT_TYPES,
  );
}

export function proofFor<T extends unknown[]>(tree: StandardMerkleTree<T>, index: number): Hex[] {
  return tree.getProof(index) as Hex[];
}
