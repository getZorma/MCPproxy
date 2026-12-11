import { getRuntime } from '@zorma/shared';
import mysql from 'mysql2/promise';
import type { Pool, PoolOptions } from 'mysql2/promise';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    pool?: Pool;
  }
}

/** Session settings applied to every new connection before it is used. */
export const SESSION_INIT_SQL =
  "SET SESSION time_zone='+00:00', " +
  "sql_mode='STRICT_ALL_TABLES,ONLY_FULL_GROUP_BY,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', " +
  "transaction_isolation='READ-COMMITTED'";

export function poolOptions(url: string, overrides: PoolOptions = {}): PoolOptions {
  return {
    uri: url,
    timezone: 'Z',
    supportBigNumbers: true,
    charset: 'UTF8MB4_0900_AI_CI',
    connectionLimit: 10,
    enableKeepAlive: true,
    ...overrides,
  };
}

/** Creates a pool whose connections all run {@link SESSION_INIT_SQL} first. */
export function createPool(url: string, overrides?: PoolOptions): Pool {
  const pool = mysql.createPool(poolOptions(url, overrides));
  // The promise wrapper re-emits the core (callback) connection. mysql2 runs commands of a
  // connection in order, so this statement completes before any query from the caller.
  pool.pool.on('connection', (conn) => {
    conn.query(SESSION_INIT_SQL, (err) => {
      if (err) conn.destroy();
    });
  });
  return pool;
}

export function databaseUrlFromEnv(name = 'DATABASE_URL'): string {
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set`);
  return url;
}

/** Process-wide pool from `DATABASE_URL`, stored on the runtime object. */
export function getPool(): Pool {
  const runtime = getRuntime();
  return (runtime.pool ??= createPool(databaseUrlFromEnv()));
}

export async function closePool(): Promise<void> {
  const runtime = getRuntime();
  const pool = runtime.pool;
  delete runtime.pool;
  delete runtime.db;
  await pool?.end();
}
