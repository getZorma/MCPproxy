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

function serverConnection(base: string) {
  // Server-level connection: the prefix database itself need not exist.
  const serverUrl = new URL(base);
  serverUrl.pathname = '/';
  return mysql.createConnection({ uri: serverUrl.toString() });
}

function testServerUrl(): string {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) throw new Error('TEST_DATABASE_URL is not set');
  return base;
}

function checkName(name: string): void {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) throw new Error(`Invalid database name: ${name}`);
}

/** URL of the database `name` on the `TEST_DATABASE_URL` server (same user and options). */
export function testDatabaseUrl(name: string): string {
  checkName(name);
  const url = new URL(testServerUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

/** A fresh, unique database name with the `TEST_DATABASE_URL` database name as prefix. */
export function uniqueTestDatabaseName(): string {
  const url = new URL(testServerUrl());
  const prefix = (url.pathname.replace(/^\//, '') || 'zorma_test').replace(/[^A-Za-z0-9_]/g, '_');
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`.slice(0, 64);
}

/**
 * Creates the database `name` on the `TEST_DATABASE_URL` server (if missing) and applies all
 * migrations. Returns its URL. For processes that need a known name, e.g. the browser tests.
 */
export async function createMigratedDatabase(name: string): Promise<string> {
  checkName(name);
  const admin = await serverConnection(testServerUrl());
  try {
    await admin.query(
      `CREATE DATABASE IF NOT EXISTS \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`,
    );
  } finally {
    await admin.end();
  }
  const url = testDatabaseUrl(name);
  await runMigrations(url);
  return url;
}

/** Drops the database `name` on the `TEST_DATABASE_URL` server, if it exists. */
export async function dropTestDatabase(name: string): Promise<void> {
  checkName(name);
  const conn = await serverConnection(testServerUrl());
  try {
    await conn.query(`DROP DATABASE IF EXISTS \`${name}\``);
  } finally {
    await conn.end();
  }
}

/**
 * Creates a uniquely named schema on the server from `TEST_DATABASE_URL`, applies all migrations
 * and returns a pool on it. The database name in the URL is used as prefix. Call `drop()` in
 * `afterAll` (or use `await using`).
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const name = uniqueTestDatabaseName();
  let testUrl: string;
  try {
    testUrl = await createMigratedDatabase(name);
  } catch (error) {
    await dropTestDatabase(name);
    throw error;
  }
  const pool = createPool(testUrl, { connectionLimit: 4 });
  const drop = async () => {
    await pool.end();
    await dropTestDatabase(name);
  };
  return { name, url: testUrl, pool, db: createDb(pool), drop, [Symbol.asyncDispose]: drop };
}
