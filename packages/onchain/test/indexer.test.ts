import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { erc20Abi, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BuybackBurnerAbi, creditTree, DepositForwarderFactoryAbi, MerkleCreditDistributorAbi, proofFor, StakingVaultAbi } from '@gw/chain';
import { accounts, auditLog, buybackEvents, creditClaims, depositAddresses, deposits, holderEpochs, holderRewards, stakes, sweeps } from '@gw/db';
import { checkInvariants } from '@gw/ledger';
import type { WebhookService } from '@gw/media';
import { usdToMicro } from '@gw/shared';
import { ChainIndexer, DepositAddressService, LocalKeySigner, PriceService, RpcWalletReputation, StaticPriceSource, Sweeper, TwapOracleSource } from '../src/index.ts';
import { haveArtifacts, KEY1, KEY2, startStack, type Stack } from './harness.ts';

const MOCK = parseAbi(['function mint(address to, uint256 amount)', 'function setRate(uint256 r)']);
let S: Stack;
let addrs: DepositAddressService;
const emitted: Array<{ accountId: string; event: string; eventId: string }> = [];
const webhooks = { emit: async (accountId: string, event: string, eventId: string) => (emitted.push({ accountId, event, eventId }), 1) } as unknown as WebhookService;
let indexer: ChainIndexer;

const prices = () =>
  new PriceService({
    onchain: new TwapOracleSource(S.registry, { 31337: { oracle: S.pricingOracle, stable: S.d.stable, stableDecimals: 6 } }),
    offchain: new StaticPriceSource({ [`31337:${S.d.token.toLowerCase()}`]: 500_000n }),
  });

beforeAll(async () => {
  if (!haveArtifacts) return;
  S = await startStack();
  addrs = new DepositAddressService(S.h.db, S.registry, S.hmac);
  indexer = new ChainIndexer({ db: S.h.db, ledger: S.ledger, hmac: S.hmac, chains: S.registry, prices: prices(), webhooks, holder: 'test-indexer' }, 31337);
}, 120_000);
afterAll(async () => {
  await S?.close();
});

const user = async () => (await S.accounts.findOrCreate(privateKeyToAccount(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as Hex).address)).id;
const depositRow = async (accountId: string) => (await S.h.db.select().from(deposits).where(eq(deposits.accountId, accountId)))[0];
const mintTo = (to: Address, amount: bigint, token: Address = S.d.stable) => S.write(token, MOCK, 'mint', [to, amount]);
const settle = async () => {
  await S.mine(2);
  return indexer.step();
};

describe.skipIf(!haveArtifacts)('chain indexer (Anvil)', () => {
  it('deposit addresses are deterministic and match the factory', async () => {
    const u = await user();
    const a = await addrs.assign(u, 31337);
    expect(await addrs.assign(u, 31337)).toEqual(a);
    const onchain = await S.pub.readContract({ address: S.d.forwarderFactory, abi: DepositForwarderFactoryAbi, functionName: 'computeAddress', args: [a.salt] });
    expect(a.address).toBe(onchain);
  });

  it('credits a confirmed stablecoin deposit exactly once; ignores unrelated transfers', async () => {
    const u = await user();
    const { address } = await addrs.assign(u, 31337);
    await mintTo(address, 25_000_000n);
    const first = await indexer.step();
    expect(first.to).toBeDefined();
    expect(await depositRow(u)).toMatchObject({ status: 'pending', amountRaw: 25_000_000n }); // 0 confirmations yet
    expect(await S.ledger.balance(u)).toEqual({ available: 0n, held: 0n });
    await mintTo(privateKeyToAccount(KEY1).address, 99_000_000n); // not ours
    await mintTo(address, 7_000_000n, S.otherToken); // untracked token

    const r = await settle();
    expect(r.credited).toBeGreaterThanOrEqual(1);
    expect(await depositRow(u)).toMatchObject({ status: 'credited', usdMicro: 25_000_000n });
    expect(await S.ledger.balance(u)).toEqual({ available: 25_000_000n, held: 0n });
    expect(emitted.some((e) => e.accountId === u && e.event === 'deposit.credited')).toBe(true);

    await settle();
    expect(await S.ledger.balance(u)).toEqual({ available: 25_000_000n, held: 0n });
    expect((await S.h.db.select().from(deposits).where(eq(deposits.accountId, u))).length).toBe(1);
  });

  it('large deposits go to review; an audited admin approval credits them', async () => {
    const u = await user();
    const { address } = await addrs.assign(u, 31337);
    await mintTo(address, 20_000_000_000n); // $20k > $10k threshold
    await indexer.step();
    await settle();
    const dep = (await depositRow(u))!;
    expect(dep).toMatchObject({ status: 'review', usdMicro: 20_000_000_000n });
    expect(await S.ledger.balance(u)).toEqual({ available: 0n, held: 0n });
    await indexer.approveDeposit(dep.ref, 'admin-1');
    expect(await S.ledger.balance(u)).toEqual({ available: 20_000_000_000n, held: 0n });
    const acts = (await S.h.db.select().from(auditLog).where(eq(auditLog.target, dep.ref))).map((a) => a.action);
    expect(acts).toEqual(expect.arrayContaining(['deposit.review', 'deposit.approve']));
  });

  it('prices non-stable deposits from TWAP + off-chain quote; disagreement goes to review', async () => {
    await S.write(S.pricingOracle, MOCK, 'setRate', [500_000n]); // 1 TKN = 0.5 mUSD on-chain
    const u = await user();
    const { address } = await addrs.assign(u, 31337);
    await S.write(S.d.token, erc20Abi, 'transfer', [address, 10n * 10n ** 18n]);
    await indexer.step();
    await settle();
    expect(await depositRow(u)).toMatchObject({ status: 'credited', usdMicro: 5_000_000n });

    await S.write(S.pricingOracle, MOCK, 'setRate', [800_000n]); // on-chain now 60% above the off-chain quote
    const u2 = await user();
    const a2 = await addrs.assign(u2, 31337);
    await S.write(S.d.token, erc20Abi, 'transfer', [a2.address, 10n ** 18n]);
    await indexer.step();
    await settle();
    expect((await depositRow(u2))!.status).toBe('review');
    expect((await depositRow(u2))!.note).toMatch(/disagree/);
  });

  it('reorg before confirmation: the deposit is dropped and never credited', async () => {
    const u = await user();
    const { address } = await addrs.assign(u, 31337);
    const snap = await S.test.snapshot();
    await mintTo(address, 3_000_000n);
    await indexer.step();
    expect((await depositRow(u))!.status).toBe('pending');
    await S.test.revert({ id: snap });
    await S.mine(5);
    const r = await indexer.step();
    expect(r.reorgDepth).toBeGreaterThan(0n);
    await settle();
    expect((await depositRow(u))!.status).toBe('reorged');
    expect(await S.ledger.balance(u)).toEqual({ available: 0n, held: 0n });
  });

  it('reorg after crediting: compensating entries reverse the credit', async () => {
    const u = await user();
    const { address } = await addrs.assign(u, 31337);
    const snap = await S.test.snapshot();
    await mintTo(address, 4_000_000n);
    await indexer.step();
    await settle();
    expect(await S.ledger.balance(u)).toEqual({ available: 4_000_000n, held: 0n });
    await S.test.revert({ id: snap });
    await S.mine(6);
    await indexer.step();
    const dep = (await depositRow(u))!;
    expect(dep).toMatchObject({ status: 'reorged' });
    expect(dep.reversalTxId).not.toBeNull();
    expect(await S.ledger.balance(u)).toEqual({ available: 0n, held: 0n });
    expect((await checkInvariants(S.h.db)).ok).toBe(true);
  });

  it('a transaction re-mined after a reorg is credited again exactly once', async () => {
    const u = await user();
    const { address } = await addrs.assign(u, 31337);
    const signer = privateKeyToAccount(KEY1);
    const nonce = await S.pub.getTransactionCount({ address: signer.address });
    const fees = await S.pub.estimateFeesPerGas();
    const raw = await signer.signTransaction({
      chainId: 31337,
      to: S.d.stable,
      data: (await import('viem')).encodeFunctionData({ abi: MOCK, functionName: 'mint', args: [address, 6_000_000n] }),
      nonce,
      gas: 100_000n,
      maxFeePerGas: fees.maxFeePerGas! * 2n,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas!,
      type: 'eip1559',
    });
    const snap = await S.test.snapshot();
    await S.pub.waitForTransactionReceipt({ hash: await S.pub.sendRawTransaction({ serializedTransaction: raw }) });
    await indexer.step();
    await settle();
    expect(await S.ledger.balance(u)).toEqual({ available: 6_000_000n, held: 0n });
    await S.test.revert({ id: snap });
    await S.mine(1);
    await S.pub.waitForTransactionReceipt({ hash: await S.pub.sendRawTransaction({ serializedTransaction: raw }) }); // same tx, new block
    await indexer.step(); // rollback + re-ingest
    await settle();
    await settle();
    expect(await depositRow(u)).toMatchObject({ status: 'credited' });
    expect(await S.ledger.balance(u)).toEqual({ available: 6_000_000n, held: 0n });
    expect((await checkInvariants(S.h.db)).ok).toBe(true);
  });

  it('reorg of a credit that was already spent suspends the account (keys and sessions stop working)', async () => {
    const u = await user();
    const { address } = await addrs.assign(u, 31337);
    const snap = await S.test.snapshot();
    await mintTo(address, 2_000_000n);
    await indexer.step();
    await settle();
    await S.ledger.hold({ accountId: u, amount: 2_000_000n, idemKey: `spend-${u}` });
    await S.test.revert({ id: snap });
    await S.mine(6);
    await indexer.step();
    expect((await depositRow(u))!.note).toMatch(/account suspended/);
    expect((await S.h.db.select().from(accounts).where(eq(accounts.id, u)))[0]!.status).toBe('suspended');
    expect((await checkInvariants(S.h.db)).ok).toBe(true);
  });

  it('mirrors staking events with the owner resolved via HMAC (no clear addresses stored)', async () => {
    const staker = privateKeyToAccount(KEY2);
    const { id: acct } = await S.accounts.findOrCreate(staker.address);
    await S.write(S.d.token, erc20Abi, 'transfer', [staker.address, 1_000n * 10n ** 18n]);
    await S.write(S.d.token, erc20Abi, 'approve', [S.d.stakingVault, 2n ** 255n], KEY2);
    await S.write(S.d.stakingVault, StakingVaultAbi, 'stake', [100n * 10n ** 18n, 2], KEY2);
    await indexer.step();
    const [p] = await S.h.db.select().from(stakes).where(eq(stakes.accountId, acct));
    expect(p).toMatchObject({ state: 'active', amountRaw: 100n * 10n ** 18n, weight: 150n * 10n ** 18n, tier: 2 });
    expect(JSON.stringify(p, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)).toLowerCase()).not.toContain(staker.address.slice(2).toLowerCase());
  });

  it('turns Merkle claims into platform credit; an unfunded holder pool goes to review', async () => {
    const staker = privateKeyToAccount(KEY2);
    const { id: acct } = await S.accounts.findOrCreate(staker.address);
    const record = async (epoch: bigint, amount: bigint) => {
      await S.h.db.insert(holderEpochs).values({ epoch, chainId: 31337, startTs: 0n, endTs: 0n, poolUsdMicro: amount, allocated: amount, totalWeight: 1n, eligible: 1, status: 'posted' });
      await S.h.db.insert(holderRewards).values({ epoch, accountId: acct, weight: 1n, amount });
    };
    await record(1n, 300_000n);
    await record(2n, 250_000n);
    const tree = creditTree([{ account: staker.address, epoch: 1n, amountMicroUsd: 300_000n }, { account: S.deployer, epoch: 1n, amountMicroUsd: 1n }]);
    await S.write(S.d.creditDistributor, MerkleCreditDistributorAbi, 'postRoot', [1n, tree.root as Hex, 300_001n]);
    await S.write(S.d.creditDistributor, MerkleCreditDistributorAbi, 'claim', [staker.address, 1n, 300_000n, proofFor(tree, 0)]);
    await indexer.step();
    await settle();
    expect((await S.h.db.select().from(creditClaims).where(eq(creditClaims.accountId, acct)))[0]).toMatchObject({ status: 'review', note: 'holder pool underfunded' });

    await S.ledger.transfer({ type: 'adjustment', idemKey: 'fund-pool', from: { system: 'treasury' }, to: { system: 'holder_pool' }, amount: 1_000_000n });
    const t2 = creditTree([{ account: staker.address, epoch: 2n, amountMicroUsd: 250_000n }, { account: S.deployer, epoch: 2n, amountMicroUsd: 1n }]);
    await S.write(S.d.creditDistributor, MerkleCreditDistributorAbi, 'postRoot', [2n, t2.root as Hex, 250_001n]);
    await S.write(S.d.creditDistributor, MerkleCreditDistributorAbi, 'claim', [staker.address, 2n, 250_000n, proofFor(t2, 0)]);
    const before = (await S.ledger.balance(acct)).available;
    await indexer.step();
    await settle();
    expect((await S.ledger.balance(acct)).available - before).toBe(250_000n);
    expect((await S.h.db.select().from(holderRewards).where(and(eq(holderRewards.epoch, 2n), eq(holderRewards.accountId, acct))))[0]!.claimed).toBe(true);

    // a root posted on chain that our records don't know about pays nothing
    const t3 = creditTree([{ account: staker.address, epoch: 3n, amountMicroUsd: 9_000n }, { account: S.deployer, epoch: 3n, amountMicroUsd: 1n }]);
    await S.write(S.d.creditDistributor, MerkleCreditDistributorAbi, 'postRoot', [3n, t3.root as Hex, 9_001n]);
    await S.write(S.d.creditDistributor, MerkleCreditDistributorAbi, 'claim', [staker.address, 3n, 9_000n, proofFor(t3, 0)]);
    const mid = (await S.ledger.balance(acct)).available;
    await indexer.step();
    await settle();
    expect((await S.ledger.balance(acct)).available).toBe(mid);
    expect((await S.h.db.select().from(creditClaims).where(eq(creditClaims.epoch, 3n)))[0]).toMatchObject({ status: 'review', note: 'unknown or unposted epoch' });
  });

  it('records buybacks for public transparency', async () => {
    await S.write((await import('./harness.ts')).haveArtifacts ? S.d.stable : S.d.stable, MOCK, 'mint', [S.d.buybackBurner, 100_000_000n]);
    // burner's router/oracle are unconfigured mocks (rate 0): use burnHeld on directly received tokens instead
    await S.write(S.d.token, erc20Abi, 'transfer', [S.d.buybackBurner, 5n * 10n ** 18n]);
    await S.write(S.d.buybackBurner, BuybackBurnerAbi, 'burnHeld', []);
    await indexer.step();
    const ev = await S.h.db.select().from(buybackEvents).where(eq(buybackEvents.kind, 'burned'));
    expect(ev.at(-1)).toMatchObject({ amountBurnedRaw: 5n * 10n ** 18n, removed: false });
  });

  it('wallet reputation: tx count from the nonce, first activity by binary search over history', async () => {
    const rep = new RpcWalletReputation(S.registry);
    const key = `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as Hex;
    const w = privateKeyToAccount(key);
    await S.test.setBalance({ address: w.address, value: 10n ** 18n });
    expect(await rep.txCount(31337, w.address)).toBe(0);
    expect(await rep.firstActivity(31337, w.address)).toBeUndefined(); // receive-only wallet: no age
    await S.mine(7);
    const hash = await S.write(S.d.stable, MOCK, 'mint', [w.address, 1n], key);
    const block = await S.pub.getBlock({ blockNumber: (await S.pub.getTransactionReceipt({ hash })).blockNumber });
    await S.mine(5);
    await S.write(S.d.stable, MOCK, 'mint', [w.address, 1n], key);
    expect(await rep.txCount(31337, w.address)).toBe(2);
    expect((await new RpcWalletReputation(S.registry).firstActivity(31337, w.address))!.getTime()).toBe(Number(block.timestamp) * 1000);
  });

  it('pause switch: deposits are detected but not credited while deposit_crediting is paused', async () => {
    let paused = true;
    const gated = new ChainIndexer({ db: S.h.db, ledger: S.ledger, hmac: S.hmac, chains: S.registry, prices: prices(), holder: 'test-indexer', pauses: { isPaused: async () => paused } }, 31337);
    const u = await user();
    const { address } = await addrs.assign(u, 31337);
    await mintTo(address, 1_500_000n);
    await S.mine(3);
    await gated.step();
    expect((await depositRow(u))!.status).toBe('pending');
    paused = false;
    await gated.step();
    expect((await depositRow(u))!.status).toBe('credited');
  });

  it('a second indexer for the same chain is fenced out by the lease', async () => {
    const other = new ChainIndexer({ db: S.h.db, ledger: S.ledger, hmac: S.hmac, chains: S.registry, prices: prices(), holder: 'other' }, 31337);
    expect((await other.step()).skipped).toBe('lease');
  });
});

describe.skipIf(!haveArtifacts)('sweeper (Anvil)', () => {
  it('dry run plans without touching the chain; real run deploys forwarders, sweeps to treasury, tops up gas', async () => {
    const u = await user();
    const { address } = await addrs.assign(u, 31337);
    await mintTo(address, 12_000_000n);
    await indexer.step();
    await settle();

    const dry = new Sweeper({ db: S.h.db, chains: S.registry, signer: new LocalKeySigner(S.sweeperKey), gasFunder: new LocalKeySigner(KEY1), dryRun: true });
    const planned = await dry.run(31337);
    expect(planned.length).toBeGreaterThan(0);
    expect(planned.every((p) => p.status === 'dry_run')).toBe(true);
    expect(await S.pub.getCode({ address })).toBeUndefined();

    const treasuryBefore = await S.pub.readContract({ address: S.d.stable, abi: erc20Abi, functionName: 'balanceOf', args: [S.d.treasury] });
    const real = new Sweeper({ db: S.h.db, chains: S.registry, signer: new LocalKeySigner(S.sweeperKey), gasFunder: new LocalKeySigner(KEY1), topUpWei: 10n ** 18n });
    const done = await real.run(31337);
    const stableSweep = done.find((x) => x.forwarders.includes(address.toLowerCase()))!;
    expect(stableSweep.status).toBe('confirmed');
    const treasuryAfter = await S.pub.readContract({ address: S.d.stable, abi: erc20Abi, functionName: 'balanceOf', args: [S.d.treasury] });
    expect(treasuryAfter - treasuryBefore).toBeGreaterThanOrEqual(12_000_000n);
    expect(await S.pub.getCode({ address })).toBeDefined();
    expect((await S.h.db.select().from(depositAddresses).where(and(eq(depositAddresses.accountId, u))))[0]!.deployed).toBe(true);
    expect((await depositRow(u))!.sweptAt).not.toBeNull();
    const acts = (await S.h.db.select().from(auditLog)).map((a) => a.action);
    expect(acts).toEqual(expect.arrayContaining(['sweep.dry_run', 'sweep.confirmed', 'sweep.gas_topup']));
    expect((await S.h.db.select().from(sweeps).where(eq(sweeps.status, 'confirmed'))).length).toBeGreaterThan(0);

    // nothing left to sweep
    expect((await real.run(31337)).filter((x) => x.forwarders.includes(address.toLowerCase()))).toEqual([]);
  });

  it('ledger stays balanced across everything above', async () => {
    expect(await checkInvariants(S.h.db)).toMatchObject({ ok: true, globalSum: 0n });
    expect(usdToMicro('1')).toBe(1_000_000n);
  });
});
