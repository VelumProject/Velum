import { fileURLToPath } from 'node:url';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from './schema/index.ts';

export type Schema = typeof schema;
/** Driver-agnostic handle (node-postgres in services, PGlite in fast tests). */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;
export type Tx = PgTransaction<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;
/** Anything that can run queries: the root handle or an open transaction. */
export type Executor = Db | Tx;

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

export interface DbHandle {
  db: Db;
  close(): Promise<void>;
  ping(): Promise<void>;
}

export function createPgDb(url: string, opts: { max?: number; applicationName?: string } = {}): DbHandle {
  const pool = new pg.Pool({
    connectionString: url,
    max: opts.max ?? 20,
    application_name: opts.applicationName ?? 'gw',
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
  });
  // An idle pooled connection that the server closes (Postgres restart, failover, DROP DATABASE ... FORCE in tests)
  // is reported as a pool 'error' event; unhandled, it would crash the process. The pool drops that client by itself
  // and the next query opens a new one, so a note on stderr is all that's needed here.
  pool.on('error', (err) => {
    process.stderr.write(`postgres pool: idle connection closed (${(err as { code?: string }).code ?? err.message})\n`);
  });
  const db = drizzlePg(pool, { schema }) as unknown as Db;
  return {
    db,
    close: () => pool.end(),
    ping: async () => {
      await pool.query('select 1');
    },
  };
}

export async function migratePgDb(url: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await migratePg(drizzlePg(pool), { migrationsFolder: MIGRATIONS_DIR });
  } finally {
    await pool.end();
  }
}
