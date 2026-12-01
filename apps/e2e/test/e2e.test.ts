import { describe, expect, it } from 'vitest';
import { haveArtifacts } from '@gw/onchain/testing';
import { runE2E } from '../src/run.ts';

describe.skipIf(!haveArtifacts)('end to end (Anvil + real HTTP APIs)', () => {
  it('sign in -> deposit -> credit -> key -> stream -> media once -> stake -> epoch -> claim -> billing proof', async () => {
    const r = await runE2E();
    expect(r.steps).toHaveLength(10);
    expect(r.depositUsd).toBe('20.000000');
    expect(BigInt(r.rewardMicro)).toBeGreaterThan(0n);
    expect(r.receiptVerified).toBe(true);
    expect(r.invariantsOk).toBe(true);
  }, 180_000);
});
