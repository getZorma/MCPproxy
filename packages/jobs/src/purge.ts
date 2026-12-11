import {
  auditAdminEvents,
  auditToolCalls,
  rateCounters,
  sessions,
  userInvites,
  type Database,
} from '@zorma/db';
import { and, isNotNull, lt, lte, max, or } from 'drizzle-orm';
import { sleep } from './runner.ts';

export const DEFAULT_BATCH_SIZE = 5000;
export const DEFAULT_PAUSE_MS = 200;
const DAY_MS = 86_400_000;

export interface BatchOptions {
  /** Rows per `DELETE` (default 5000). Every batch is its own auto-committed statement. */
  batchSize?: number;
  /** Pause between full batches so replication and other queries can breathe (default 200 ms). */
  pauseMs?: number;
  /** Aborting finishes the running batch and stops before the next one. */
  signal?: AbortSignal;
  now?: () => Date;
}

export interface PurgeCount {
  deleted: number;
  batches: number;
}

/**
 * Repeats `deleteBatch(limit)` until a batch comes back short, or the signal aborts.
 * `deleteBatch` returns the number of rows it deleted.
 */
export async function deleteInBatches(
  deleteBatch: (limit: number) => Promise<number>,
  options: BatchOptions = {},
): Promise<PurgeCount> {
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_BATCH_SIZE));
  const pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
  let deleted = 0;
  let batches = 0;
  while (!options.signal?.aborted) {
    const n = await deleteBatch(batchSize);
    if (n > 0) batches++;
    deleted += n;
    if (n < batchSize) break;
    await sleep(pauseMs, options.signal);
  }
  return { deleted, batches };
}

const affected = (result: readonly [{ affectedRows: number }, ...unknown[]]) =>
  Number(result[0].affectedRows);

export interface AuditPurgeResult {
  cutoff: Date;
  toolCalls: PurgeCount;
  adminEvents: PurgeCount;
}

/**
 * Deletes audit rows older than `retentionDays`. Per table the highest id with `ts` before the
 * cutoff is looked up once, then `DELETE … WHERE id <= ? AND ts < ? ORDER BY id LIMIT n` runs in
 * a loop: short transactions on the primary key, and never a row younger than the cutoff.
 */
export async function purgeAuditLog(
  db: Database,
  retentionDays: number,
  options: BatchOptions = {},
): Promise<AuditPurgeResult> {
  const now = (options.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);

  const toolCalls = await (async () => {
    const [row] = await db
      .select({ id: max(auditToolCalls.id) })
      .from(auditToolCalls)
      .where(lt(auditToolCalls.ts, cutoff));
    const maxId = row?.id;
    if (maxId === null || maxId === undefined) return { deleted: 0, batches: 0 };
    return deleteInBatches(
      async (limit) =>
        affected(
          await db
            .delete(auditToolCalls)
            .where(and(lte(auditToolCalls.id, Number(maxId)), lt(auditToolCalls.ts, cutoff)))
            .orderBy(auditToolCalls.id)
            .limit(limit),
        ),
      options,
    );
  })();

  const adminEvents = await (async () => {
    const [row] = await db
      .select({ id: max(auditAdminEvents.id) })
      .from(auditAdminEvents)
      .where(lt(auditAdminEvents.ts, cutoff));
    const maxId = row?.id;
    if (maxId === null || maxId === undefined) return { deleted: 0, batches: 0 };
    return deleteInBatches(
      async (limit) =>
        affected(
          await db
            .delete(auditAdminEvents)
            .where(and(lte(auditAdminEvents.id, Number(maxId)), lt(auditAdminEvents.ts, cutoff)))
            .orderBy(auditAdminEvents.id)
            .limit(limit),
        ),
      options,
    );
  })();

  return { cutoff, toolCalls, adminEvents };
}

export interface HousekeepingOptions extends BatchOptions {
  /** Counter windows older than this are dropped (default 24 h). */
  rateCounterMaxAgeMs?: number;
}

export interface HousekeepingResult {
  sessions: PurgeCount;
  invites: PurgeCount;
  rateCounters: PurgeCount;
}

/** Hourly cleanup: expired sessions, expired or used invites, old rate-limit windows. */
export async function purgeExpired(
  db: Database,
  options: HousekeepingOptions = {},
): Promise<HousekeepingResult> {
  const now = (options.now ?? (() => new Date()))();
  const windowCutoff = new Date(now.getTime() - (options.rateCounterMaxAgeMs ?? DAY_MS));

  const expiredSessions = await deleteInBatches(
    async (limit) =>
      affected(await db.delete(sessions).where(lt(sessions.expiresAt, now)).limit(limit)),
    options,
  );
  const invites = await deleteInBatches(
    async (limit) =>
      affected(
        await db
          .delete(userInvites)
          .where(or(lt(userInvites.expiresAt, now), isNotNull(userInvites.usedAt)))
          .limit(limit),
      ),
    options,
  );
  const counters = await deleteInBatches(
    async (limit) =>
      affected(
        await db
          .delete(rateCounters)
          .where(lt(rateCounters.windowStart, windowCutoff))
          .limit(limit),
      ),
    options,
  );
  return { sessions: expiredSessions, invites, rateCounters: counters };
}
