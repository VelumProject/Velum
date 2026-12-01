import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { accounts, auditLog, ledgerAccounts, modelCatalog, modelPrices } from '../src/index.ts';
import { createTestDb, type TestDb } from '../src/testing.ts';

let h: TestDb;
beforeAll(async () => {
  h = await createTestDb();
}, 120_000);
afterAll(async () => {
  await h?.close();
});

describe('migrations & schema', () => {
  it('applies cleanly and money columns round-trip as exact bigint', async () => {
    await h.db.insert(modelCatalog).values({ id: 'm', name: 'M', maker: 'x', kind: 'chat', context: 8192 });
    const huge = 10n ** 37n + 123n;
    await h.db.insert(modelPrices).values({ modelId: 'm', version: 1, inPer1m: huge, outPer1m: 1n });
    const [p] = await h.db.select().from(modelPrices).where(eq(modelPrices.modelId, 'm'));
    expect(p!.inPer1m).toBe(huge);
    expect(typeof p!.unitPrice).toBe('bigint');
  });

  it('requires owner_id for user ledger accounts and forbids it for system accounts', async () => {
    await expect(h.db.insert(ledgerAccounts).values({ ownerType: 'user', kind: 'available' })).rejects.toThrow();
    const [a] = await h.db.insert(accounts).values({ addrHmac: 'h1', addrEnc: 'v1.x' }).returning();
    await expect(h.db.insert(ledgerAccounts).values({ ownerType: 'fees', ownerId: a!.id, kind: 'available' })).rejects.toThrow();
  });

  it('system ledger accounts are unique even with NULL owner (NULLS NOT DISTINCT)', async () => {
    await h.db.insert(ledgerAccounts).values({ ownerType: 'treasury', kind: 'available', allowNegative: true });
    await expect(h.db.insert(ledgerAccounts).values({ ownerType: 'treasury', kind: 'available', allowNegative: true })).rejects.toThrow();
  });

  it('audit_log is append-only', async () => {
    await h.db.insert(auditLog).values({ actor: 'system', action: 'test' });
    await expect(h.db.update(auditLog).set({ action: 'tampered' })).rejects.toThrow();
    await expect(h.db.delete(auditLog)).rejects.toThrow();
    const [c] = await h.db.select({ n: sql<number>`count(*)::int` }).from(auditLog);
    expect(c!.n).toBe(1);
  });
});
