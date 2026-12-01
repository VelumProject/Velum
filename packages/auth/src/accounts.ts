import { eq } from 'drizzle-orm';
import { accounts, type Db } from '@gw/db';
import { openString, seal, type Hmacer, type Kms } from '@gw/crypto';

const ADDR_AAD = 'accounts.addr_enc';

export class AccountService {
  readonly #db: Db;
  readonly #kms: Kms;
  readonly #hmac: Hmacer;
  constructor(db: Db, kms: Kms, hmac: Hmacer) {
    this.#db = db;
    this.#kms = kms;
    this.#hmac = hmac;
  }

  /** Race-safe upsert keyed by HMAC(address). The clear address is only stored envelope-encrypted. */
  async findOrCreate(address: string): Promise<{ id: string; created: boolean; status: string }> {
    const addrHmac = this.#hmac.address(address);
    const [existing] = await this.#db.select({ id: accounts.id, status: accounts.status }).from(accounts).where(eq(accounts.addrHmac, addrHmac));
    if (existing) return { ...existing, created: false };
    const addrEnc = await seal(this.#kms, address.toLowerCase(), ADDR_AAD);
    const [ins] = await this.#db.insert(accounts).values({ addrHmac, addrEnc }).onConflictDoNothing().returning({ id: accounts.id, status: accounts.status });
    if (ins) return { ...ins, created: true };
    const [row] = await this.#db.select({ id: accounts.id, status: accounts.status }).from(accounts).where(eq(accounts.addrHmac, addrHmac));
    return { ...row!, created: false };
  }

  async get(id: string): Promise<{ id: string; address: string; status: string; tier: string; createdAt: Date } | undefined> {
    const [a] = await this.#db.select().from(accounts).where(eq(accounts.id, id));
    if (!a) return undefined;
    return { id: a.id, address: await openString(this.#kms, a.addrEnc, ADDR_AAD), status: a.status, tier: a.tier, createdAt: a.createdAt };
  }
}
