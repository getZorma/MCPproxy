import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import mysql from 'mysql2/promise';
import { createDb } from './client.ts';
import { poolOptions, SESSION_INIT_SQL } from './pool.ts';

// Resolved at runtime (not `new URL(..., import.meta.url)`, which bundlers treat as an asset).
export const MIGRATIONS_FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..', 'drizzle');

const LOCK_NAME = 'zorma_migrate';
const LOCK_TIMEOUT_SECONDS = 60;

/**
 * Applies pending migrations and seeds required rows. Safe to run concurrently: a named lock
 * serialises runs. Uses one dedicated connection so the lock is held for the whole run.
 */
export async function runMigrations(
  url: string,
  options: { migrationsFolder?: string } = {},
): Promise<void> {
  const { uri, ...rest } = poolOptions(url);
  const conn = await mysql.createConnection({ ...rest, uri: uri! });
  try {
    await conn.query(SESSION_INIT_SQL);
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT GET_LOCK(?, ?) AS acquired', [
      LOCK_NAME,
      LOCK_TIMEOUT_SECONDS,
    ]);
    if (rows[0]?.acquired !== 1) {
      throw new Error(`Could not acquire migration lock within ${LOCK_TIMEOUT_SECONDS}s`);
    }
    try {
      const db = createDb(conn);
      await migrate(db, { migrationsFolder: options.migrationsFolder ?? MIGRATIONS_FOLDER });
      await seed(db);
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]);
    }
  } finally {
    await conn.end();
  }
}

/** Idempotent inserts of rows the application requires to exist. */
export async function seed(db: ReturnType<typeof createDb>): Promise<void> {
  await db.execute(
    sql`INSERT INTO gateway_meta (id, policy_epoch) VALUES (1, 1) ON DUPLICATE KEY UPDATE id = id`,
  );
}
