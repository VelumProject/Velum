import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { creditTree, loadDeploymentFile, parseDeployment, receiptTree } from '../src/index.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

describe('deployment registry', () => {
  it('parses the local Anvil deployment written by Deploy.s.sol', () => {
    const d = loadDeploymentFile(join(here, '..', '..', '..', 'contracts', 'deployments', '31337.json'));
    expect(d.chainId).toBe(31337);
    expect(d.forwarderFactory).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });
  it('rejects malformed registries', () => {
    expect(() => parseDeployment({ chainId: 1, token: 'nope' })).toThrow();
  });
});

describe('merkle helpers', () => {
  it('build deterministic roots with verifiable proofs', () => {
    const t = receiptTree([{ callId: '0x0123456789abcdef0123456789abcdef', accountHmac: `0x${'ab'.repeat(32)}`, model: 'm', costMicroUsd: 5n, ts: 1n }]);
    expect(t.root).toMatch(/^0x[0-9a-f]{64}$/);
    const c = creditTree([
      { account: '0x00000000000000000000000000000000000000a1', epoch: 1n, amountMicroUsd: 2n },
      { account: '0x00000000000000000000000000000000000000b2', epoch: 1n, amountMicroUsd: 3n },
    ]);
    expect(c.verify(1, c.getProof(1))).toBe(true);
  });
});
