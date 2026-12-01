import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { LocalKms } from '@gw/crypto';
import { accounts, anonKeys, anonNullifiers } from '@gw/db';
import { createTestDb, type TestDb } from '@gw/db/testing';
import { checkInvariants, Ledger } from '@gw/ledger';
import { usdToMicro } from '@gw/shared';
import { AnonCredits, blind, blindSign, encodeToken, finalize, generateIssuerKey, nullifierOf, prepare, privateParams, publicParams, verifyToken, type AnonKey } from '../src/index.ts';

describe('RFC 9474 blind RSA (RSABSSA-SHA384-PSS-Randomized)', () => {
  const k = generateIssuerKey(2048);
  const pk = publicParams(k.publicSpki);
  const sk = privateParams(k.privatePkcs8);

  it('finalized signatures are standard RSA-PSS signatures (checked by Node, not by our code)', () => {
    for (let i = 0; i < 3; i++) {
      const msg = prepare(randomBytes(32));
      const { blinded, inv } = blind(pk, msg);
      const sig = finalize(pk, msg, blindSign(sk, blinded), inv);
      expect(verifyToken(pk, msg, sig)).toBe(true);
      expect(sig.length).toBe(256);
    }
  });

  it('the issuer sees unrelated values for the same token message (blindness), and tampering fails', () => {
    const msg = prepare(randomBytes(32));
    const a = blind(pk, msg);
    const b = blind(pk, msg);
    expect(a.blinded.equals(b.blinded)).toBe(false);
    const sig = finalize(pk, msg, blindSign(sk, a.blinded), a.inv);
    expect(verifyToken(pk, Buffer.concat([msg, Buffer.from([0])]), sig)).toBe(false);
    const bad = Buffer.from(sig);
    bad[10]! ^= 1;
    expect(verifyToken(pk, msg, bad)).toBe(false);
    expect(() => finalize(pk, msg, blindSign(sk, b.blinded), a.inv)).toThrow(/invalid signature/); // wrong unblinding factor
    const other = generateIssuerKey(2048);
    expect(verifyToken(publicParams(other.publicSpki), msg, sig)).toBe(false);
  });
});

let h: TestDb;
let ledger: Ledger;
let credits: AnonCredits;
let keyId: string;
let key: AnonKey;
let acct: string;
const kms = new LocalKms(randomBytes(32).toString('base64'));

/** Client side: mint `n` tokens through issue(), returning finalized wire tokens. */
async function mint(n: number, kid = keyId) {
  const k = (await credits.keys()).find((x) => x.id === kid)!;
  const msgs = Array.from({ length: n }, () => prepare(randomBytes(32)));
  const bl = msgs.map((m) => blind(k.pub, m));
  const { signatures } = await credits.issue(acct, kid, bl.map((b) => b.blinded));
  return msgs.map((m, i) => ({ keyId: kid, msg: m, sig: finalize(k.pub, m, signatures[i]!, bl[i]!.inv) }));
}
const header = (ts: Array<{ keyId: string; msg: Buffer; sig: Buffer }>) => ts.map(encodeToken).join(',');

beforeAll(async () => {
  h = await createTestDb();
  ledger = new Ledger(h.db);
  await ledger.ensureSystemAccounts();
  keyId = await AnonCredits.createKey(h.db, kms, usdToMicro('0.10'));
  credits = new AnonCredits({ db: h.db, ledger, kms });
  key = (await credits.keys())[0]!;
  const [a] = await h.db.insert(accounts).values({ addrHmac: 'x', addrEnc: 'y' }).returning();
  acct = a!.id;
  await ledger.deposit({ accountId: acct, amount: usdToMicro('5'), idemKey: 'd1' });
}, 120_000);
afterAll(async () => {
  await h?.close();
});

describe('anonymous credits', () => {
  it('issuing debits the account into anon_pool; replaying the same blinded set does not double-debit', async () => {
    const msgs = [prepare(randomBytes(32)), prepare(randomBytes(32))];
    const bl = msgs.map((m) => blind(key.pub, m));
    const a = await credits.issue(acct, keyId, bl.map((b) => b.blinded));
    const b = await credits.issue(acct, keyId, bl.map((b) => b.blinded));
    expect(a.amount).toBe(usdToMicro('0.2'));
    expect(b.signatures.map((s) => s.toString('hex'))).toEqual(a.signatures.map((s) => s.toString('hex')));
    expect((await ledger.balance(acct)).available).toBe(usdToMicro('4.8'));
    expect((await ledger.systemBalances()).anon_pool).toBe(usdToMicro('0.2'));
    await expect(credits.issue(acct, keyId, [Buffer.alloc(10)])).rejects.toThrow(/wrong size/);
  });

  it('spend: cost charged, change re-issued blind, sub-denomination dust to fees; anon_pool tracks outstanding value', async () => {
    const tokens = await mint(3); // $0.30
    const before = await ledger.systemBalances();
    const r = await credits.redeem(header(tokens));
    expect(r.value).toBe(usdToMicro('0.3'));
    const changeMsg = prepare(randomBytes(32));
    const cb = blind(key.pub, changeMsg);
    const res = await h.db.transaction((tx) => credits.settle(r, crypto.randomUUID(), usdToMicro('0.123'), { keyId, blinded: [cb.blinded, blind(key.pub, prepare(randomBytes(32))).blinded] }, tx));
    expect(res).toMatchObject({ charged: usdToMicro('0.123'), overage: 0n, dust: usdToMicro('0.077') });
    expect(res.change).toHaveLength(1); // only one whole $0.10 fits in the $0.177 left
    const changeToken = { keyId, msg: changeMsg, sig: finalize(key.pub, changeMsg, res.change[0]!, cb.inv) };
    const after = await ledger.systemBalances();
    expect(before.anon_pool - after.anon_pool).toBe(usdToMicro('0.2')); // 0.30 spent, 0.10 came back as change
    expect(after.fees - before.fees).toBe(usdToMicro('0.2'));
    // the change token is spendable like any other, exactly once
    const r2 = await credits.redeem(header([changeToken]));
    await credits.release(r2);
    expect((await checkInvariants(h.db)).ok).toBe(true);
  });

  it('a token spends once: replay, duplicates inside one request and concurrent spends are refused', async () => {
    const [t] = await mint(1);
    const r = await credits.redeem(header([t!]));
    await expect(credits.redeem(header([t!]))).rejects.toMatchObject({ status: 409 });
    await h.db.transaction((tx) => credits.settle(r, crypto.randomUUID(), usdToMicro('0.01'), undefined, tx));
    await expect(credits.redeem(header([t!]))).rejects.toMatchObject({ status: 409 });

    const [u] = await mint(1);
    await expect(credits.redeem(header([u!, u!]))).rejects.toMatchObject({ status: 409 });
    // fresh service instances (= other gateway replicas without a shared cache): Postgres decides
    const replicas = Array.from({ length: 5 }, () => new AnonCredits({ db: h.db, ledger, kms }));
    const results = await Promise.allSettled(replicas.map((c) => c.redeem(header([u!]))));
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  });

  it('a call that charged nothing releases the tokens; forged and expired-key tokens are refused', async () => {
    const [t] = await mint(1);
    const r = await credits.redeem(header([t!]));
    await credits.release(r);
    expect(await h.db.select().from(anonNullifiers).where(eq(anonNullifiers.nullifier, nullifierOf(t!.msg)))).toEqual([]);
    const again = await credits.redeem(header([t!])); // spendable again
    await credits.release(again);

    await expect(credits.redeem(header([{ ...t!, sig: Buffer.from(t!.sig).fill(7, 0, 4) }]))).rejects.toMatchObject({ status: 401 });
    await expect(credits.redeem(`${keyId}.AAAA`)).rejects.toMatchObject({ status: 400 });

    await h.db.update(anonKeys).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(anonKeys.id, keyId));
    await expect(new AnonCredits({ db: h.db, ledger, kms }).redeem(header([t!]))).rejects.toMatchObject({ status: 400 });
  });

  it('nothing in the spend path references the issuing account', async () => {
    const rows = await h.db.select().from(anonNullifiers);
    expect(JSON.stringify(rows)).not.toContain(acct);
    expect((await checkInvariants(h.db)).ok).toBe(true);
  });
});
