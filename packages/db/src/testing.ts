import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import pg from 'pg';
import { createPgDb, MIGRATIONS_DIR, migratePgDb, type DbHandle } from './client.ts';
import * as schema from './schema/index.ts';
import type { Db } from './client.ts';

export interface TestDb extends DbHandle {
  driver: 'postgres' | 'pglite';
  /** true when the driver gives real parallel connections (needed for meaningful race tests). */
  concurrent: boolean;
}

/**
 * Fresh, fully migrated database for a test file.
 *  - TEST_DATABASE_URL set (CI / docker): creates a throwaway database on that server -> real concurrency.
 *  - otherwise: in-process PGlite (real Postgres compiled to WASM, single connection; transactions serialize).
 */
export async function createTestDb(): Promise<TestDb> {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    const name = `gw_test_${randomBytes(6).toString('hex')}`;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    const u = new URL(url);
    u.pathname = `/${name}`;
    await migratePgDb(u.toString());
    const h = createPgDb(u.toString(), { max: 32 });
    return {
      ...h,
      driver: 'postgres',
      concurrent: true,
      close: async () => {
        await h.close();
        const a = new pg.Client({ connectionString: url });
        await a.connect();
        await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        await a.end();
      },
    };
  }
  const client = new PGlite();
  const db = drizzlePglite(client, { schema });
  await migratePglite(db, { migrationsFolder: MIGRATIONS_DIR });
  return {
    db: db as unknown as Db,
    driver: 'pglite',
    concurrent: false,
    close: () => client.close(),
    ping: async () => {
      await client.query('select 1');
    },
  };
}
