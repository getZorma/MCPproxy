import { getRuntime } from '@zorma/shared';
import { drizzle } from 'drizzle-orm/mysql2';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type { Connection, Pool } from 'mysql2/promise';
import { getPool } from './pool.ts';

export type Database = MySql2Database;

declare module '@zorma/shared' {
  interface ZormaRuntime {
    db?: Database;
  }
}

export function createDb(client: Pool | Connection): Database {
  return drizzle({ client });
}

/** Process-wide Drizzle instance on the pool from `DATABASE_URL`. */
export function getDb(): Database {
  const runtime = getRuntime();
  return (runtime.db ??= createDb(getPool()));
}
