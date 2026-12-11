import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import type { Pool } from 'mysql2/promise';
import { createDb, type Database } from './client.ts';
import { runMigrations } from './migrate.ts';
import { createPool } from './pool.ts';

export interface TestDatabase extends AsyncDisposable {
  /** Name of the created schema. */
  name: string;
  /** Connection URL pointing at the created schema. */
  url: string;
  pool: Pool;
  db: Database;
  /** Closes the pool and drops the schema. */
  drop(): Promise<void>;
}

/** True if `TEST_DATABASE_URL` is set; use with `describe.skipIf(!hasTestDatabase())`. */
export function hasTestDatabase(): boolean {
  return Boolean(process.env.TEST_DATABASE_URL);
}

/**
 * Creates a uniquely named schema on the server from `TEST_DATABASE_URL`, applies all migrations
 * and returns a pool on it. The database name in the URL is used as prefix. Call `drop()` in
 * `afterAll` (or use `await using`).
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) throw new Error('TEST_DATABASE_URL is not set');

  const url = new URL(base);
  const prefix = (url.pathname.replace(/^\//, '') || 'zorma_test').replace(/[^A-Za-z0-9_]/g, '_');
  const name = `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`.slice(
    0,
    64,
  );

  // Server-level connection: the prefix database itself need not exist.
  const serverUrl = new URL(base);
  serverUrl.pathname = '/';
  const connectServer = () => mysql.createConnection({ uri: serverUrl.toString() });

  const admin = await connectServer();
  try {
    await admin.query(
      `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
    );
  } finally {
    await admin.end();
  }

  url.pathname = `/${name}`;
  const testUrl = url.toString();
  const dropSchema = async () => {
    const conn = await connectServer();
    try {
      await conn.query(`DROP DATABASE IF EXISTS \`${name}\``);
    } finally {
      await conn.end();
    }
  };

  try {
    await runMigrations(testUrl);
  } catch (error) {
    await dropSchema();
    throw error;
  }

  const pool = createPool(testUrl, { connectionLimit: 4 });
  const drop = async () => {
    await pool.end();
    await dropSchema();
  };
  return { name, url: testUrl, pool, db: createDb(pool), drop, [Symbol.asyncDispose]: drop };
}
