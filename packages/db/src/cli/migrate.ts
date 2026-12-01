import { dbEnv, loadEnv } from '@gw/shared';
import { migratePgDb } from '../client.ts';

const env = loadEnv(dbEnv);
await migratePgDb(env.DATABASE_URL);
console.log('migrations applied');
