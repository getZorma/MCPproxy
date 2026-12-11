import { sql } from 'drizzle-orm';
import type { Database } from './client.ts';

/**
 * Folder name of the newest migration in `drizzle/`. The app bundle does not contain the
 * migration files, so readiness compares the database against this constant. Update it together
 * with every new migration; `migrations-manifest.test.ts` fails until you do.
 */
export const LATEST_MIGRATION = '20261211224634_audit_outcome_cancelled';

/**
 * True when the newest migration this build knows about has been applied (drizzle records applied
 * migrations by folder name in `__drizzle_migrations`). False when it has not, or when the
 * migrations table does not exist yet. Other errors (database unreachable) are thrown.
 */
export async function isSchemaCurrent(db: Database): Promise<boolean> {
  try {
    const [rows] = (await db.execute(
      sql`SELECT 1 AS applied FROM __drizzle_migrations WHERE name = ${LATEST_MIGRATION} LIMIT 1`,
    )) as unknown as [unknown[]];
    return rows.length > 0;
  } catch (error) {
    if (isNoSuchTable(error)) return false;
    throw error;
  }
}

function isNoSuchTable(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; depth++) {
    if ((e as { errno?: unknown }).errno === 1146) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
