import { getRuntime } from '@zorma/shared';
import mysql from 'mysql2/promise';
import type { Pool, PoolOptions } from 'mysql2/promise';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    pool?: Pool;
  }
}

/**
 * Seconds a statement waits for a row lock before failing with error 1205 (MySQL's default is 50).
 * Row locks in this application are held for milliseconds; a long wait only ever means a stuck
 * transaction, and a short limit turns that into an error instead of a stalled pool.
 */
export const LOCK_WAIT_TIMEOUT_SECONDS = 5;

/** Session settings applied to every new connection before it is used. */
export const SESSION_INIT_SQL =
  "SET SESSION time_zone='+00:00', " +
  "sql_mode='STRICT_ALL_TABLES,ONLY_FULL_GROUP_BY,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', " +
  "transaction_isolation='READ-COMMITTED', " +
  `innodb_lock_wait_timeout=${LOCK_WAIT_TIMEOUT_SECONDS}`;

/** Requests waiting for a free connection; beyond it `getConnection` fails at once. */
export const POOL_QUEUE_LIMIT = 500;
/** Longest wait for a free pool connection before the request fails (mysql2 has no option). */
export const POOL_ACQUIRE_TIMEOUT_MS = 10_000;

/** Error code of a pool acquire timeout. */
export const POOL_ACQUIRE_TIMEOUT = 'POOL_ACQUIRE_TIMEOUT';

export function poolOptions(url: string, overrides: PoolOptions = {}): PoolOptions {
  return {
    uri: url,
    timezone: 'Z',
    supportBigNumbers: true,
    charset: 'UTF8MB4_0900_AI_CI',
    connectionLimit: 10,
    queueLimit: POOL_QUEUE_LIMIT,
    enableKeepAlive: true,
    ...overrides,
  };
}

type ConnectionCallback = (error: Error | null, connection?: { release(): void }) => void;

/**
 * Makes every wait for a pool connection (`getConnection`, and `query`/`execute`, which use it)
 * fail with {@link POOL_ACQUIRE_TIMEOUT} after `timeoutMs`. A connection that arrives after the
 * timeout is handed straight back to the pool.
 */
function addAcquireTimeout(pool: Pool, timeoutMs: number): void {
  const core = pool.pool as unknown as { getConnection(cb: ConnectionCallback): void };
  const getConnection = core.getConnection.bind(core);
  core.getConnection = (cb) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const error = Object.assign(
        new Error(`Timed out after ${timeoutMs} ms waiting for a database connection`),
        { code: POOL_ACQUIRE_TIMEOUT },
      );
      cb(error);
    }, timeoutMs);
    timer.unref();
    getConnection((error, connection) => {
      if (settled) {
        connection?.release();
        return;
      }
      settled = true;
      clearTimeout(timer);
      cb(error, connection);
    });
  };
}

/**
 * Creates a pool whose connections all run {@link SESSION_INIT_SQL} first, with a bounded wait
 * queue ({@link POOL_QUEUE_LIMIT}) and acquire timeout ({@link POOL_ACQUIRE_TIMEOUT_MS}), so a
 * saturated pool degrades into errors instead of an unbounded stall.
 */
export function createPool(
  url: string,
  overrides?: PoolOptions,
  options: { acquireTimeoutMs?: number } = {},
): Pool {
  const pool = mysql.createPool(poolOptions(url, overrides));
  addAcquireTimeout(pool, options.acquireTimeoutMs ?? POOL_ACQUIRE_TIMEOUT_MS);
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
