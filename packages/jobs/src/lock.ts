import type { getPool } from '@zorma/db';

/** The shared pool type, without importing the driver (only `@zorma/db` does that). */
export type JobPool = ReturnType<typeof getPool>;

/** MySQL limits lock names to 64 characters. */
const MAX_LOCK_NAME = 64;

export function jobLockName(jobName: string): string {
  const name = `zorma:job:${jobName}`;
  if (name.length > MAX_LOCK_NAME) throw new Error(`Job name too long for a lock: ${jobName}`);
  return name;
}

export type LockedRun<T> = { ran: true; value: T } | { ran: false };

/**
 * Runs `fn` while holding the named MySQL advisory lock, or returns `{ ran: false }` at once if
 * another session (another replica, or a run that has not finished) holds it.
 *
 * The lock lives on a dedicated pooled connection that is kept out of the way of `fn` and is
 * released at the end. If the lock cannot be released cleanly the connection is destroyed, which
 * releases it on the server.
 */
export async function withJobLock<T>(
  pool: JobPool,
  jobName: string,
  fn: () => Promise<T>,
): Promise<LockedRun<T>> {
  const lockName = jobLockName(jobName);
  const conn = await pool.getConnection();
  // A connection whose lock state is unknown is destroyed instead of returned to the pool;
  // closing the session releases the lock on the server.
  let destroy = false;
  let held = false;
  try {
    try {
      const [rows] = await conn.query('SELECT GET_LOCK(?, 0) AS got', [lockName]);
      held = Number((rows as { got: unknown }[])[0]?.got) === 1;
    } catch (error) {
      destroy = true;
      throw error;
    }
    if (!held) return { ran: false };
    return { ran: true, value: await fn() };
  } finally {
    if (held) {
      try {
        await conn.query('SELECT RELEASE_LOCK(?)', [lockName]);
      } catch {
        destroy = true;
      }
    }
    if (destroy) conn.destroy();
    else conn.release();
  }
}
