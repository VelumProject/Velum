import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { erc20Abi, parseAbi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BillingCommitmentAbi, MerkleCreditDistributorAbi, StakingVaultAbi, TreasuryAbi } from '@gw/chain';
import { assets, auditLog, billingReceipts, buybackRuns, calls, deposits, holderEpochs, holderRewards, journalTx } from '@gw/db';
import { checkInvariants } from '@gw/ledger';
import { ChainIndexer, DepositAddressService, LocalKeySigner, PriceService, StaticPriceSource, Sweeper, TwapOracleSource } from '@gw/onchain';
import { haveArtifacts, KEY0, KEY1, startStack, type Stack } from '@gw/onchain/testing';
import { usdToMicro } from '@gw/shared';
import {
  BillingCommitter,
  BuybackKeeper,
  callIdHex,
  DAY,
  economyEnv,
  epochOf,
  HolderEpochs,
  HOUR,
  keeperTick,
  RevenueSplitter,
  splitRevenue,
  toDate,
  windowOf,
  type EconomyConfig,
} from '../src/index.ts';

const MOCK = parseAbi(['function mint(address to, uint256 amount)', 'function setRate(uint256 r)']);
const TKN = 10n ** 18n;

describe('revenue split (pure)', () => {
  it('buckets always sum to revenue, are non-negative, and cover the actual provider cost', () => {
    const bpsArb = fc.tuple(fc.nat(10_000), fc.nat(10_000), fc.nat(10_000)).map(([a, b, c]) => {
      const [x, y, z] = [a, b, c].sort((m, n) => m - n) as [number, number, number];
      return { provider: x, treasury: y - x, buyback: z - y, holder: 10_000 - z };
    });
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 12n), max: 10n ** 15n }), fc.bigInt({ min: 0n, max: 10n ** 15n }), bpsArb, (rev, actual, bps) => {
        const b = splitRevenue(rev, actual, bps);
        const sum = b.provider + b.treasury + b.buyback + b.holder;
        expect(sum).toBe(rev > 0n ? rev : 0n);
        for (const v of Object.values(b)) expect(v >= 0n).toBe(true);
        if (rev > 0n) expect(b.provider >= (actual < rev ? actual : rev)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it('env config validates the split and money amounts', () => {
    const ok = economyEnv.parse({ ECONOMY_HOME_CHAIN_ID: '31337' });
    expect(ok.REVENUE_SPLIT_BPS).toEqual({ provider: 5000, treasury: 2500, buyback: 1250, holder: 1250 });
    expect(ok.HOLDER_POOL_MAX_USD).toBe(usdToMicro('1000'));
    expect(() => economyEnv.parse({ ECONOMY_HOME_CHAIN_ID: '1', REVENUE_SPLIT_BPS: 'provider:5000,treasury:5000,buyback:1,holder:0' })).toThrow(/sum to 10000/);
    expect(() => economyEnv.parse({ ECONOMY_HOME_CHAIN_ID: '1', BUYBACK_THRESHOLD_USD: '1.5e3' })).toThrow();
  });
});

let S: Stack;
let indexer: ChainIndexer;
let cfg: EconomyConfig;
let splitter: RevenueSplitter;
let holders: HolderEpochs;
let billing: BillingCommitter;
let keeper: BuybackKeeper;
const signer = new LocalKeySigner(KEY0); // dev account #0 holds POSTER / COMMITTER / KEEPER / BUYBACK roles here

const newWallet = async () => {
  const key = generatePrivateKey();
  const a = privateKeyToAccount(key);
  await S.test.setBalance({ address: a.address, value: 10n ** 20n });
  const { id } = await S.accounts.findOrCreate(a.address);
  return { key, address: a.address, id };
};
const sys = async () => S.ledger.systemBalances();
const chainTime = async () => (await S.pub.getBlock()).timestamp;
const at = async (ts: bigint) => S.test.setNextBlockTimestamp({ timestamp: ts });

beforeAll(async () => {
  if (!haveArtifacts) return;
  S = await startStack();
  cfg = {
    homeChainId: 31337,
    split: { provider: 5000, treasury: 2000, buyback: 1500, holder: 1500 },
    graceMs: 0,
    holder: { maxPoolUsdMicro: usdToMicro('1000'), minWeightRaw: TKN, minWeightUsdMicro: 0n, autoClaimMaxUsdMicro: usdToMicro('0.5'), relayBatch: 50 },
    buyback: { thresholdUsdMicro: usdToMicro('1'), maxPerRunUsdMicro: usdToMicro('50'), slippageBps: 100 },
    tokenPaymentRoute: 'burn',
  };
  const prices = new PriceService({
    onchain: new TwapOracleSource(S.registry, { 31337: { oracle: S.pricingOracle, stable: S.d.stable, stableDecimals: 6 } }),
    offchain: new StaticPriceSource({ [`31337:${S.d.token.toLowerCase()}`]: 500_000n }),
  });
  indexer = new ChainIndexer({ db: S.h.db, ledger: S.ledger, hmac: S.hmac, chains: S.registry, prices, holder: 'econ-test' }, 31337);
  splitter = new RevenueSplitter(S.h.db, S.ledger, cfg);
  holders = new HolderEpochs({ db: S.h.db, ledger: S.ledger, kms: S.kms, chains: S.registry, cfg, prices, signer });
  billing = new BillingCommitter({ db: S.h.db, hmac: S.hmac, chains: S.registry, cfg, signer });
  keeper = new BuybackKeeper({ db: S.h.db, ledger: S.ledger, chains: S.registry, cfg, signer });

  // Safe (= dev account #0 here) wires the treasury fast paths and gives the keeper its role.
  const BUYBACK_ROLE = (await S.pub.readContract({ address: S.d.treasury, abi: TreasuryAbi, functionName: 'BUYBACK_ROLE' })) as Hex;
  await S.write(S.d.treasury, TreasuryAbi, 'grantRole', [BUYBACK_ROLE, S.deployer]);
  await S.write(S.d.treasury, TreasuryAbi, 'configureBuyback', [S.d.buybackBurner, S.d.stable, 1_000_000n * 10n ** 6n]);
  await S.write(S.d.treasury, TreasuryAbi, 'configureBurn', [S.d.token, 1_000_000n * TKN]);
  await S.write(S.d.stable, MOCK, 'mint', [S.d.treasury, 1_000n * 10n ** 6n]);
  // DEX + TWAP oracle used by the burner: 1 mUSD = 2 TKN; the router is pre-funded with TKN.
  await S.write(S.router, MOCK, 'setRate', [2n * 10n ** 30n]);
  await S.write(S.oracle, MOCK, 'setRate', [2n * 10n ** 30n]);
  await S.write(S.d.token, erc20Abi, 'transfer', [S.router, 1_000_000n * TKN]);
}, 180_000);
afterAll(async () => {
  await S?.close();
});

describe.skipIf(!haveArtifacts)('token economy (Anvil)', () => {
  let revenueEpoch: bigint;

  it('splits an hour of revenue in one balanced, idempotent posting; provider bucket covers actual cost', async () => {
    const u = await newWallet();
    await S.ledger.deposit({ accountId: u.id, amount: usdToMicro('20'), idemKey: `dep-${u.id}` });
    const h = await S.ledger.hold({ accountId: u.id, amount: usdToMicro('12'), idemKey: `call-${u.id}` });
    await S.ledger.settle({ holdId: h.holdId, cost: usdToMicro('10') });
    const [settled] = await S.h.db.select({ at: journalTx.createdAt }).from(journalTx).where(eq(journalTx.idemKey, `close:${h.holdId}`));
    revenueEpoch = epochOf(BigInt(Math.floor(settled!.at.getTime() / 1000)), HOUR);
    const { start, end } = windowOf(revenueEpoch, HOUR);
    await S.h.db.insert(calls).values({ id: randomUUID(), accountId: u.id, modelId: 'm', kind: 'chat', cost: usdToMicro('10'), providerCost: usdToMicro('6'), priceVersion: 1, status: 'ok', source: 'key', createdAt: toDate(start + 1n) });

    expect((await splitter.split(revenueEpoch, toDate(end - 1n))).status).toBe('not_ready'); // hour still open
    const before = await sys();
    const r = await splitter.split(revenueEpoch, toDate(end + 1n));
    // provider = max(50% of 10, actual 6) = 6; rest 4 split 2000:1500:1500
    expect(r).toMatchObject({ status: 'done', replayed: false, revenue: usdToMicro('10'), buckets: { provider: usdToMicro('6'), treasury: usdToMicro('1.6'), buyback: usdToMicro('1.2'), holder: usdToMicro('1.2') } });
    const after = await sys();
    expect(after.fees - before.fees).toBe(-usdToMicro('10'));
    expect(after.holder_pool - before.holder_pool).toBe(usdToMicro('1.2'));
    expect(after.burn_reserve - before.burn_reserve).toBe(usdToMicro('1.2'));
    expect(await splitter.split(revenueEpoch, toDate(end + 1n))).toMatchObject({ status: 'done', replayed: true });
    expect(await sys()).toEqual(after);
    expect((await checkInvariants(S.h.db)).ok).toBe(true);
  });

  it('hourly holder epoch: TWAB x lock multiplier, flash stake earns nothing, root posted, claims credited once', async () => {
    const [A, B, C] = [await newWallet(), await newWallet(), await newWallet()];
    for (const w of [A, B, C]) {
      await S.write(S.d.token, erc20Abi, 'transfer', [w.address, 2_000n * TKN]);
      await S.write(S.d.token, erc20Abi, 'approve', [S.d.stakingVault, 2n ** 255n], w.key);
    }
    const F = epochOf(await chainTime(), HOUR) + 2n;
    const { start, end } = windowOf(F, HOUR);
    await at(start - 100n);
    await S.write(S.d.stakingVault, StakingVaultAbi, 'stake', [100n * TKN, 0], A.key); // whole hour, x1.0
    await at(start + 3_000n);
    await S.write(S.d.stakingVault, StakingVaultAbi, 'stake', [100n * TKN, 3], B.key); // last 10 min, x2.0
    await at(end - 2n);
    await S.write(S.d.stakingVault, StakingVaultAbi, 'stake', [1_000n * TKN, 0], C.key); // 2 s before the end
    expect((await holders.build(F)).status).toBe('not_ready'); // split for F not closed yet
    await splitter.split(F, toDate(end + 1n)); // no revenue in F; the pool comes from holder_pool (epoch above)
    expect(await holders.build(F)).toMatchObject({ status: 'not_ready' }); // chain / indexer not past the end yet
    await at(end + 10n);
    await S.mine(3);
    await indexer.step();

    const pool = (await sys()).holder_pool;
    const built = await holders.build(F);
    expect(built).toMatchObject({ status: 'built', eligible: 2, pool });
    const rw = await S.h.db.select().from(holderRewards).where(eq(holderRewards.epoch, F));
    const amt = (id: string) => rw.find((r) => r.accountId === id)?.amount;
    // A: 100 x 3600 s, B: 200 x 600 s  ->  3 : 1
    expect(amt(A.id)).toBe((pool * 3n) / 4n);
    expect(amt(B.id)).toBe(pool / 4n);
    expect(amt(C.id)).toBeUndefined();
    expect(rw.reduce((s, r) => s + r.amount, 0n) <= pool).toBe(true);
    const [ep] = await S.h.db.select().from(holderEpochs).where(eq(holderEpochs.epoch, F));
    expect(ep!.treeEnc).not.toContain(A.address.slice(2).toLowerCase()); // tree with addresses is encrypted at rest
    expect(ep!.treeEnc).not.toContain(A.address.slice(2));

    expect(await holders.post(F)).toBe('posted');
    const [root] = (await S.pub.readContract({ address: S.d.creditDistributor, abi: MerkleCreditDistributorAbi, functionName: 'epochs', args: [F] })) as readonly [Hex, bigint, bigint];
    expect(root).toBe(ep!.merkleRoot);
    expect(await holders.post(F)).toBe('posted'); // idempotent

    // A is above the auto-claim limit and claims itself; B's small reward is claimed by the gasless relayer.
    const cd = (await holders.claimData(A.id, F))!;
    expect(cd).toMatchObject({ account: A.address, amountMicroUsd: amt(A.id) });
    await S.write(S.d.creditDistributor, MerkleCreditDistributorAbi, 'claim', [cd.account, F, cd.amountMicroUsd, cd.proof], A.key);
    expect(await holders.relay()).toBe(1);
    expect(await holders.relay()).toBe(0);
    const a0 = (await S.ledger.balance(A.id)).available;
    const b0 = (await S.ledger.balance(B.id)).available;
    await S.mine(3);
    await indexer.step();
    expect((await S.ledger.balance(A.id)).available - a0).toBe(amt(A.id));
    expect((await S.ledger.balance(B.id)).available - b0).toBe(amt(B.id));
    expect((await S.h.db.select().from(holderRewards).where(and(eq(holderRewards.epoch, F), eq(holderRewards.claimed, false)))).length).toBe(0);
    await S.mine(3);
    await indexer.step();
    expect((await S.ledger.balance(A.id)).available - a0).toBe(amt(A.id)); // exactly once
    expect(await holders.build(F)).toMatchObject({ status: 'posted', replayed: true });
    expect((await checkInvariants(S.h.db)).ok).toBe(true);
  });

  it('a later epoch can only allocate what holder_pool still has after UNCLAIMED rewards', async () => {
    const close = async () => {
      const F = epochOf(await chainTime(), HOUR) + 1n;
      const { end } = windowOf(F, HOUR);
      await splitter.split(F, toDate(end + 1n));
      await at(end + 5n);
      await S.mine(3);
      await indexer.step();
      return F;
    };
    expect((await sys()).holder_pool).toBe(0n); // everything above was claimed
    await S.ledger.transfer({ type: 'adjustment', idemKey: 'pool-topup', from: { system: 'treasury' }, to: { system: 'holder_pool' }, amount: usdToMicro('1') });
    const G = await close();
    expect(await holders.build(G)).toMatchObject({ status: 'built', pool: usdToMicro('1'), allocated: usdToMicro('1') - 1n }); // floor dust stays
    // nobody claims G; the ledger still holds $1 for it, so G+1 has only the dust to promise
    const H = await close();
    expect(await holders.build(H)).toMatchObject({ status: 'empty', pool: 1n });
    expect((await sys()).holder_pool).toBe(usdToMicro('1'));
  });

  it('daily billing commitment: root on chain, owner-only proofs that verify on chain and survive call purges', async () => {
    const [U, V] = [await newWallet(), await newWallet()];
    const D = epochOf(BigInt(Math.floor(Date.now() / 1000)), DAY) - 3n;
    const { start, end } = windowOf(D, DAY);
    const mk = (accountId: string | null, cost: string, status: 'ok' | 'failed_free' | 'client_aborted' = 'ok') => ({
      id: randomUUID(),
      accountId,
      modelId: 'mock/chat-small',
      kind: 'chat' as const,
      cost: usdToMicro(cost),
      priceVersion: 1,
      status,
      source: accountId ? ('key' as const) : ('trial' as const),
      createdAt: toDate(start + 3_600n),
    });
    const rows = [mk(U.id, '0.25'), mk(U.id, '1.5', 'client_aborted'), mk(V.id, '0.75'), mk(V.id, '0', 'failed_free'), mk(null, '0')];
    await S.h.db.insert(calls).values(rows);

    expect(await billing.build(D, toDate(end - 1n))).toBe('not_ready');
    expect(await billing.build(D, toDate(end + 1n))).toBe('built');
    expect(await billing.build(D, toDate(end + 1n))).toBe('built'); // idempotent
    expect(await billing.commit(D)).toBe('committed');
    const [root, totalCalls, totalUsd] = (await S.pub.readContract({ address: S.d.billingCommitment, abi: BillingCommitmentAbi, functionName: 'commitments', args: [D] })) as readonly [Hex, bigint, bigint, bigint];
    expect(totalCalls).toBe(3n); // failed-free and trial calls are not billed receipts
    expect(totalUsd).toBe(usdToMicro('2.5'));

    const p = (await billing.proof(U.id, rows[0]!.id))!;
    expect(p).toMatchObject({ status: 'committed', root, chain_id: 31337, epoch: D.toString() });
    expect(p.receipt.call_id).toBe(callIdHex(rows[0]!.id));
    const verify = (x: typeof p) =>
      S.pub.readContract({ address: S.d.billingCommitment, abi: BillingCommitmentAbi, functionName: 'verifyReceipt', args: [D, x.receipt.call_id, x.receipt.account_hmac, x.receipt.model, BigInt(x.receipt.cost_micro_usd), BigInt(x.receipt.ts), x.proof] });
    expect(await verify(p)).toBe(true);
    expect(await verify({ ...p, receipt: { ...p.receipt, cost_micro_usd: '1' } })).toBe(false); // tampered cost fails

    expect(await billing.proof(V.id, rows[0]!.id)).toBeUndefined(); // not V's call
    expect(await billing.proof(U.id, rows[3]!.id)).toBeUndefined(); // free-failed: never a receipt
    // receipts rotate the account HMAC per day: nothing links U's days on chain
    expect(billing.accountHmac(U.id, D)).not.toBe(billing.accountHmac(U.id, D + 1n));
    const stored = await S.h.db.select().from(billingReceipts).where(eq(billingReceipts.epoch, D));
    expect(stored).toHaveLength(3);
    expect(JSON.stringify(stored, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(U.id);

    await S.h.db.delete(calls).where(eq(calls.accountId, U.id)); // 30-day retention purge
    expect(await verify((await new BillingCommitter({ db: S.h.db, hmac: S.hmac, chains: S.registry, cfg }).proof(U.id, rows[1]!.id))!)).toBe(true);
  });

  it('buyback: reserve above threshold -> treasury funds burner -> TWAP-guarded swap -> burned; ledger moves once', async () => {
    const reserve = (await sys()).burn_reserve;
    expect(reserve).toBe(usdToMicro('1.2'));
    const supply0 = await S.pub.readContract({ address: S.d.token, abi: erc20Abi, functionName: 'totalSupply' });
    const r = (await keeper.buyback(31337))!;
    expect(r).toMatchObject({ kind: 'buyback', status: 'done', amountMicro: usdToMicro('1.2'), amountRaw: 1_200_000n, burnedRaw: 24n * 10n ** 17n });
    expect(supply0 - (await S.pub.readContract({ address: S.d.token, abi: erc20Abi, functionName: 'totalSupply' }))).toBe(24n * 10n ** 17n);
    expect((await sys()).burn_reserve).toBe(0n);
    expect(await keeper.buyback(31337)).toBeUndefined(); // below threshold now
    const acts = (await S.h.db.select().from(auditLog).where(eq(auditLog.target, r.runId))).map((a) => a.action);
    expect(acts).toEqual(expect.arrayContaining(['buyback.funded', 'buyback.done']));
  });

  it('buyback resumes after a crash without double-funding, and retries a failed swap instead of losing funds', async () => {
    await S.ledger.transfer({ type: 'adjustment', idemKey: 'reserve-topup', from: { system: 'treasury' }, to: { system: 'burn_reserve' }, amount: usdToMicro('3') });
    const treasuryStable = () => S.pub.readContract({ address: S.d.stable, abi: erc20Abi, functionName: 'balanceOf', args: [S.d.treasury] });
    // crash simulation: the run was planned and the fund tx mined, but the process died before saving 'funded'
    const [run] = await S.h.db.insert(buybackRuns).values({ chainId: 31337, kind: 'buyback', amountMicro: usdToMicro('3'), amountRaw: 3_000_000n, status: 'planned' }).returning();
    await S.write(S.d.treasury, TreasuryAbi, 'fundBuyback', [3_000_000n]);
    const t0 = await treasuryStable();
    // and the oracle is broken this tick
    await S.write(S.oracle, MOCK, 'setRate', [0n]);
    const first = (await keeper.buyback(31337))!;
    expect(first).toMatchObject({ runId: run!.id, status: 'funded' });
    expect(first.error).toMatch(/quotes 0/);
    expect(await treasuryStable()).toBe(t0); // not funded twice
    expect((await sys()).burn_reserve).toBe(usdToMicro('3')); // ledger untouched until the burn happened
    await S.write(S.oracle, MOCK, 'setRate', [2n * 10n ** 30n]);
    const second = (await keeper.buyback(31337))!;
    expect(second).toMatchObject({ runId: run!.id, status: 'done', burnedRaw: 6n * TKN });
    expect((await sys()).burn_reserve).toBe(0n);
    expect(await treasuryStable()).toBe(t0);
  });

  it('pay with the token: credited at TWAP minus haircut, swept, then burned via the capped treasury path', async () => {
    await S.h.db.update(assets).set({ haircutBps: 1_000 }).where(eq(assets.address, S.d.token.toLowerCase()));
    await S.write(S.pricingOracle, MOCK, 'setRate', [500_000n]); // 1 TKN = $0.50 on chain; off-chain agrees
    const u = await newWallet();
    const { address } = await new DepositAddressService(S.h.db, S.registry, S.hmac).assign(u.id, 31337);
    await S.write(S.d.token, erc20Abi, 'transfer', [address, 10n * TKN]);
    await indexer.step();
    await S.mine(3);
    await indexer.step();
    const [dep] = await S.h.db.select().from(deposits).where(eq(deposits.accountId, u.id));
    expect(dep).toMatchObject({ status: 'credited', usdMicro: usdToMicro('4.5') }); // $5 - 10%
    expect((await S.ledger.balance(u.id)).available).toBe(usdToMicro('4.5'));

    expect(await keeper.burnTokenPayments(31337)).toBeUndefined(); // not swept yet: nothing in the treasury to burn
    const sweeper = new Sweeper({ db: S.h.db, chains: S.registry, signer: new LocalKeySigner(S.sweeperKey), gasFunder: new LocalKeySigner(KEY1), topUpWei: 10n ** 18n });
    expect((await sweeper.run(31337)).some((x) => x.status === 'confirmed')).toBe(true);

    const supply0 = await S.pub.readContract({ address: S.d.token, abi: erc20Abi, functionName: 'totalSupply' });
    const r = (await keeper.burnTokenPayments(31337))!;
    expect(r).toMatchObject({ kind: 'burn', status: 'done', amountRaw: 10n * TKN, burnedRaw: 10n * TKN });
    expect(supply0 - (await S.pub.readContract({ address: S.d.token, abi: erc20Abi, functionName: 'totalSupply' }))).toBe(10n * TKN);
    expect((await S.h.db.select().from(deposits).where(eq(deposits.ref, dep!.ref)))[0]!.burnRunId).toBe(r.runId);
    expect(await keeper.burnTokenPayments(31337)).toBeUndefined(); // each payment burned once

    const keep = new BuybackKeeper({ db: S.h.db, ledger: S.ledger, chains: S.registry, cfg: { ...cfg, tokenPaymentRoute: 'treasury' }, signer });
    expect(await keep.burnTokenPayments(31337)).toBeUndefined(); // 'treasury' route never burns
  });

  it('keeper tick is idempotent and safe to repeat', async () => {
    const parts = { db: S.h.db, splitter, holders, billing, buyback: keeper, homeChainId: 31337 };
    const a = await keeperTick(parts);
    const b = await keeperTick(parts);
    expect(b.relayed).toBe(0);
    expect(b.runs).toEqual([]);
    expect(a.daily.every((d) => ['empty', 'built', 'committed'].includes(d.status))).toBe(true);
    expect((await checkInvariants(S.h.db)).ok).toBe(true);
    expect(await checkInvariants(S.h.db)).toMatchObject({ globalSum: 0n });
  });
});
