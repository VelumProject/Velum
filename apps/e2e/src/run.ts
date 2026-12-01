import { createWalletClient, custom, erc20Abi, parseAbi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { BillingCommitmentAbi, StakingVaultAbi } from '@gw/chain';
import { DAY, epochOf, HOUR, toDate, unixNow, windowOf } from '@gw/economy';
import { checkInvariants } from '@gw/ledger';
import { usdToMicro } from '@gw/shared';
import { startLocalStack } from './stack.ts';

const ORIGIN = 'http://localhost:3000';
const DOMAIN = 'localhost:3000';
const MOCK = parseAbi(['function mint(address to, uint256 amount)']);
const TKN = 10n ** 18n;

export interface E2EResult {
  steps: string[];
  depositUsd: string;
  chatCharged: string;
  mediaCharged: string;
  rewardMicro: string;
  receiptVerified: boolean;
  invariantsOk: boolean;
}

class StepError extends Error {}
const must = (cond: unknown, msg: string): void => {
  if (!cond) throw new StepError(msg);
};

/**
 * The whole product, end to end, on local infrastructure (Anvil + PGlite + the mock provider) through the REAL
 * HTTP APIs: sign in -> deposit on chain -> indexer credits -> API key -> streamed chat -> settle -> media job
 * -> one-time download -> stake -> hourly epoch -> claim credit from the wallet -> billing commitment proof
 * verified by the contract. Services that run as separate processes in production (worker, indexer, keeper)
 * are driven step by step here.
 */
export async function runE2E(log: (s: string) => void = () => {}): Promise<E2EResult> {
  const steps: string[] = [];
  const step = (s: string) => {
    steps.push(s);
    log(`✓ ${s}`);
  };
  const L = await startLocalStack({ origin: ORIGIN, domain: DOMAIN });
  const { S, indexer, queue, store, holders, billing, splitter } = L;
  const closers: Array<() => Promise<unknown> | unknown> = [() => L.close()];

  try {
    const db = S.h.db;
    const G = L.gatewayUrl;
    const A = L.apiUrl;

    // ---- 1. sign in with a fresh wallet (SIWE)
    const key = generatePrivateKey();
    const wallet = privateKeyToAccount(key);
    await S.test.setBalance({ address: wallet.address, value: 10n ** 20n });
    let cookie = '';
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`${A}${path}`, { method, headers: { origin: ORIGIN, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await r.text();
      return { status: r.status, json: text ? JSON.parse(text) : undefined, headers: r.headers };
    };
    const { nonce } = (await call('POST', '/api/auth/nonce', {})).json;
    const message = createSiweMessage({ address: wallet.address, chainId: 31337, domain: DOMAIN, nonce, uri: ORIGIN, version: '1', issuedAt: new Date() });
    const login = await fetch(`${A}/api/auth/verify`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ message, signature: await wallet.signMessage({ message }) }) });
    must(login.status === 200, `sign-in failed (${login.status})`);
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    step('signed in with SIWE (EOA on Anvil)');

    // ---- 2. deposit stablecoin to the CREATE2 forwarder; indexer credits after confirmations
    const addr = (await call('GET', '/api/deposits/addresses')).json.data.find((x: { chain_id: number }) => x.chain_id === 31337).address as Hex;
    await S.write(S.d.stable, MOCK, 'mint', [addr, 20_000_000n]);
    await indexer.step();
    await S.mine(3);
    await indexer.step();
    const me1 = (await call('GET', '/api/me')).json;
    must(me1.balance.available_usd === '20.000000', `deposit not credited: ${JSON.stringify(me1.balance)}`);
    step('mock deposit on Anvil credited by the indexer ($20)');

    // ---- 3. API key
    const created = (await call('POST', '/api/keys', { name: 'e2e', cap_usd: '10.00' })).json;
    must(typeof created.key === 'string', 'key creation failed');
    const auth = { authorization: `Bearer ${created.key}`, 'content-type': 'application/json' };
    step('API key created (shown once)');

    // ---- 4. streamed chat, settled exactly
    const chat = await fetch(`${G}/v1/chat/completions`, { method: 'POST', headers: auth, body: JSON.stringify({ model: 'mock/chat-small', stream: true, messages: [{ role: 'user', content: 'end to end, please' }], max_tokens: 32 }) });
    must(chat.status === 200, `chat failed (${chat.status})`);
    const sse = await chat.text();
    const receiptLine = sse.split('\n\n').find((e) => e.startsWith(': receipt '));
    must(receiptLine && sse.includes('data: [DONE]'), 'stream did not end with a receipt and [DONE]');
    const receipt = JSON.parse(receiptLine!.slice(10)) as { call_id: string; charged_usd: string; status: string };
    must(receipt.status === 'ok', `call status ${receipt.status}`);
    step(`streamed chat settled (charged $${receipt.charged_usd})`);

    // ---- 5. media job, result downloadable exactly once
    const job = await fetch(`${G}/v1/jobs`, { method: 'POST', headers: auth, body: JSON.stringify({ model: 'mock/image', prompt: 'a lighthouse', n: 1 }) });
    must(job.status === 202, `job create failed (${job.status})`);
    const { id: jobId } = (await job.json()) as { id: string };
    await queue.drain();
    const done = (await (await fetch(`${G}/v1/jobs/${jobId}`, { headers: auth })).json()) as { status: string; charged_usd: string };
    must(done.status === 'succeeded', `job ${done.status}`);
    must((await fetch(`${G}/v1/jobs/${jobId}/content`, { headers: auth })).status === 200, 'first download failed');
    must((await fetch(`${G}/v1/jobs/${jobId}/content`, { headers: auth })).status === 410, 'second download must be gone');
    must(store.objects.size === 0, 'result object was not deleted after download');
    step(`media job done, downloaded once, object deleted (charged $${done.charged_usd})`);

    // ---- 6. stake the platform token from the same wallet
    await S.write(S.d.token, erc20Abi, 'transfer', [wallet.address, 1_000n * TKN]);
    await S.write(S.d.token, erc20Abi, 'approve', [S.d.stakingVault, 2n ** 255n], key);
    await S.write(S.d.stakingVault, StakingVaultAbi, 'stake', [100n * TKN, 1], key);
    const stakeTs = (await S.pub.getBlock()).timestamp;
    await indexer.step();
    step('staked 100 TKN (30-day lock, x1.25)');

    // ---- 7. close the hour: revenue split -> holder epoch (TWAB) -> root posted on chain
    const E = epochOf(stakeTs, HOUR);
    const { end } = windowOf(E, HOUR);
    for (const e of [epochOf(unixNow(new Date()), HOUR) - 1n, epochOf(unixNow(new Date()), HOUR), E]) await splitter.split(e, toDate(end + 3_600n + 1n));
    await S.test.setNextBlockTimestamp({ timestamp: end + 10n });
    await S.mine(3);
    await indexer.step();
    const built = await holders.build(E);
    must(built.status === 'built', `holder epoch: ${JSON.stringify(built, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    must((await holders.post(E)) === 'posted', 'root not posted');
    step(`hourly epoch ${E} built from on-chain TWAB and posted`);

    // ---- 8. claim from the wallet with the API's calldata; indexer turns Claimed into credit
    const before = usdToMicro((await call('GET', '/api/me')).json.balance.available_usd);
    const claim = (await call('GET', `/api/rewards/${E}/claim`)).json;
    must(claim.calldata, `no claim data: ${JSON.stringify(claim)}`);
    const w = createWalletClient({ account: wallet, chain: S.pub.chain, transport: custom(S.pub) });
    const tx = await w.sendTransaction({ to: claim.contract, data: claim.calldata, chain: S.pub.chain });
    must((await S.pub.waitForTransactionReceipt({ hash: tx })).status === 'success', 'claim tx reverted');
    await S.mine(3);
    await indexer.step();
    const after = usdToMicro((await call('GET', '/api/me')).json.balance.available_usd);
    must(after - before === BigInt(claim.amount_micro_usd) && after > before, `claim credited ${after - before}, expected ${claim.amount_micro_usd}`);
    step(`reward claimed on chain and credited ($${(Number(after - before) / 1e6).toFixed(6)})`); // lint-allow-number (display)

    // ---- 9. daily billing commitment; the user's receipt proof verifies ON CHAIN
    const D = epochOf(unixNow(new Date()), DAY);
    must((await billing.build(D, toDate(windowOf(D, DAY).end + 1n))) === 'built', 'billing day not built');
    must((await billing.commit(D)) === 'committed', 'billing root not committed');
    const proof = (await call('GET', `/api/receipts/${receipt.call_id}/proof`)).json;
    const verified = (await S.pub.readContract({
      address: proof.contract,
      abi: BillingCommitmentAbi,
      functionName: 'verifyReceipt',
      args: [BigInt(proof.epoch), proof.receipt.call_id, proof.receipt.account_hmac, proof.receipt.model, BigInt(proof.receipt.cost_micro_usd), BigInt(proof.receipt.ts), proof.proof],
    })) as boolean;
    must(verified, 'receipt proof did not verify on chain');
    step('billing commitment posted; receipt inclusion proof verified by the contract');

    const inv = await checkInvariants(db);
    must(inv.ok && inv.globalSum === 0n, 'ledger invariants violated');
    step('ledger invariants hold (journals balance, caches match, no negative floors)');

    return { steps, depositUsd: me1.balance.available_usd, chatCharged: receipt.charged_usd, mediaCharged: done.charged_usd, rewardMicro: (after - before).toString(), receiptVerified: verified, invariantsOk: inv.ok };
  } finally {
    for (const c of closers) await Promise.resolve(c()).catch(() => {});
  }
}
