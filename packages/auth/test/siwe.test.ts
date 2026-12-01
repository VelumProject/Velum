import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { serializeErc6492Signature, type Hex } from 'viem';
import { MemoryNonceStore, SiweVerifier } from '../src/index.ts';
import { mockChainRegistry } from '../src/testing.ts';

const DOMAIN = 'app.test:3000';
const ORIGIN = 'https://app.test:3000';

function setup(over: { rpcDown?: boolean; now?: () => Date } = {}) {
  const smartWallets = new Map<string, Hex>();
  let down = over.rpcDown ?? false;
  const chains = mockChainRegistry({ chainIds: [31337, 8453], smartWallets, rpcDown: () => down });
  const nonces = new MemoryNonceStore();
  const siwe = new SiweVerifier({ chains, nonces, config: { domain: DOMAIN, allowedOrigins: [ORIGIN] }, ...(over.now ? { now: over.now } : {}) });
  return { siwe, smartWallets, setDown: (v: boolean) => (down = v) };
}

const msg = (address: `0x${string}`, nonce: string, over: Partial<Parameters<typeof createSiweMessage>[0]> = {}) =>
  createSiweMessage({ address, chainId: 31337, domain: DOMAIN, nonce, uri: `${ORIGIN}/login`, version: '1', issuedAt: new Date(), ...over });

describe('SIWE (EIP-4361)', () => {
  it('verifies an EOA signature once; replay is rejected', async () => {
    const { siwe } = setup();
    const acct = privateKeyToAccount(generatePrivateKey());
    const message = msg(acct.address, await siwe.issueNonce());
    const signature = await acct.signMessage({ message });
    expect(await siwe.verify(message, signature)).toEqual({ address: acct.address, chainId: 31337 });
    await expect(siwe.verify(message, signature)).rejects.toMatchObject({ code: 'siwe_nonce' });
  });

  it('accepts any enabled chain and rejects others', async () => {
    const { siwe } = setup();
    const acct = privateKeyToAccount(generatePrivateKey());
    const m1 = msg(acct.address, await siwe.issueNonce(), { chainId: 8453 });
    expect((await siwe.verify(m1, await acct.signMessage({ message: m1 }))).chainId).toBe(8453);
    const m2 = msg(acct.address, await siwe.issueNonce(), { chainId: 1 });
    await expect(siwe.verify(m2, await acct.signMessage({ message: m2 }))).rejects.toMatchObject({ code: 'siwe_chain' });
  });

  it.each([
    ['domain', { domain: 'evil.test' }, 'siwe_domain'],
    ['uri', { uri: 'https://evil.test/login' }, 'siwe_uri'],
    ['expired', { expirationTime: new Date(Date.now() - 1000) }, 'siwe_expired'],
    ['notBefore', { notBefore: new Date(Date.now() + 3600_000) }, 'siwe_not_yet_valid'],
    ['stale issuedAt', { issuedAt: new Date(Date.now() - 3600_000) }, 'siwe_stale'],
  ] as const)('rejects bad %s', async (_n, over, code) => {
    const { siwe } = setup();
    const acct = privateKeyToAccount(generatePrivateKey());
    const message = msg(acct.address, await siwe.issueNonce(), over as never);
    await expect(siwe.verify(message, await acct.signMessage({ message }))).rejects.toMatchObject({ code });
  });

  it('rejects unknown nonces and signatures from another key (nonce stays usable)', async () => {
    const { siwe } = setup();
    const acct = privateKeyToAccount(generatePrivateKey());
    const other = privateKeyToAccount(generatePrivateKey());
    const unknown = msg(acct.address, 'abcdef0123456789');
    await expect(siwe.verify(unknown, await acct.signMessage({ message: unknown }))).rejects.toMatchObject({ code: 'siwe_nonce' });
    const message = msg(acct.address, await siwe.issueNonce());
    await expect(siwe.verify(message, await other.signMessage({ message }))).rejects.toMatchObject({ code: 'siwe_signature' });
    // a forged attempt must not burn the legitimate user's nonce
    expect((await siwe.verify(message, await acct.signMessage({ message }))).address).toBe(acct.address);
  });

  it('rejects garbage input with 400s', async () => {
    const { siwe } = setup();
    await expect(siwe.verify('hello', '0x00')).rejects.toMatchObject({ status: 400 });
    await expect(siwe.verify('x'.repeat(5000), '0x00')).rejects.toMatchObject({ status: 400 });
    await expect(siwe.verify('hello', 'nothex' as Hex)).rejects.toMatchObject({ status: 400 });
  });

  it('only one of many concurrent verifications of the same message succeeds', async () => {
    const { siwe } = setup();
    const acct = privateKeyToAccount(generatePrivateKey());
    const message = msg(acct.address, await siwe.issueNonce());
    const signature = await acct.signMessage({ message });
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => siwe.verify(message, signature)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('verifies deployed smart wallets (EIP-1271) via the chain', async () => {
    const { siwe, smartWallets } = setup();
    const wallet = '0x1111111111111111111111111111111111111111' as const;
    const goodSig = `0x${'ab'.repeat(65)}` as Hex;
    smartWallets.set(wallet, goodSig);
    const message = msg(wallet, await siwe.issueNonce());
    expect((await siwe.verify(message, goodSig)).address).toBe(wallet);
    const m2 = msg(wallet, await siwe.issueNonce());
    await expect(siwe.verify(m2, `0x${'cd'.repeat(65)}`)).rejects.toMatchObject({ code: 'siwe_signature' });
  });

  it('passes counterfactual (EIP-6492 wrapped) signatures through to the validator', async () => {
    const { siwe, smartWallets } = setup();
    const wallet = '0x2222222222222222222222222222222222222222' as const;
    const inner = `0x${'ef'.repeat(65)}` as Hex;
    smartWallets.set(wallet, inner);
    const wrapped = serializeErc6492Signature({ address: '0x3333333333333333333333333333333333333333', data: '0xdeadbeef', signature: inner });
    const message = msg(wallet, await siwe.issueNonce());
    expect((await siwe.verify(message, wrapped)).address).toBe(wallet);
  });

  it('maps RPC outages to 503 for contract wallets and keeps the nonce', async () => {
    const { siwe, smartWallets, setDown } = setup();
    const wallet = '0x4444444444444444444444444444444444444444' as const;
    const sig = `0x${'aa'.repeat(65)}` as Hex;
    smartWallets.set(wallet, sig);
    const message = msg(wallet, await siwe.issueNonce());
    setDown(true);
    await expect(siwe.verify(message, sig)).rejects.toMatchObject({ status: 503 });
    setDown(false);
    expect((await siwe.verify(message, sig)).address).toBe(wallet);
  });
});
