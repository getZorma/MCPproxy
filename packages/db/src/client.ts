import { getRuntime } from '@zorma/shared';
import { drizzle } from 'drizzle-orm/mysql2';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import type { Connection, Pool } from 'mysql2/promise';
import { getPool } from './pool.ts';
import { assertNoOpenTransaction, guardPool, runInOpenTransaction } from './transaction-guard.ts';

export type Database = MySql2Database;

declare module '@zorma/shared' {
  interface ZormaRuntime {
    db?: Database;
  }
}

/**
 * Drizzle on a pool or a single connection. On a pool, every `db.transaction()` callback runs
 * with the "transaction open" marker, and the pool refuses to be used from inside it (see
 * `transaction-guard.ts`): queries in a transaction must go through `tx`.
 */
export function createDb(client: Pool | Connection): Database {
  const db = drizzle({ client });
  if (!('getConnection' in client)) return db;
  guardPool(client);
  const transaction = db.transaction.bind(db);
  db.transaction = ((fn, config) => {
    // A pool-level transaction inside another one needs a second connection as well.
    assertNoOpenTransaction(client, 'db.transaction()');
    return transaction((tx) => runInOpenTransaction(client, () => fn(tx)), config);
  }) as Database['transaction'];
  return db;
}

/** Process-wide Drizzle instance on the pool from `DATABASE_URL`. */
export function getDb(): Database {
  const runtime = getRuntime();
  return (runtime.db ??= createDb(getPool()));
}
