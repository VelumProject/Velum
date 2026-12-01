import { randomBytes } from 'node:crypto';
import { accounts, type Db } from '@gw/db';

export async function newUser(db: Db): Promise<string> {
  const [row] = await db
    .insert(accounts)
    .values({ addrHmac: randomBytes(32).toString('hex'), addrEnc: 'v1.test' })
    .returning({ id: accounts.id });
  return row!.id;
}

export const rid = () => randomBytes(6).toString('hex');
