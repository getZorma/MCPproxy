import { ErrorCode, Result, type UserId } from '@zorma/shared';
import type { Database } from '@zorma/db';
import type { Actor } from '../actor.ts';

/** Expected failure of a service operation. Services return these instead of throwing. */
export interface IdentityError {
  code: ErrorCode;
  message: string;
  /** Safe-to-show details (never secrets). */
  details?: Record<string, unknown>;
}

export type IdentityResult<T> = Result<T, IdentityError>;

export function fail(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): Result<never, IdentityError> {
  return Result.err(details === undefined ? { code, message } : { code, message, details });
}

export const notFound = (what: string) => fail(ErrorCode.NotFound, `${what} not found`);

/** The transaction handle passed to `db.transaction` callbacks. */
export type DbTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Thrown inside a transaction callback to roll back and return a `IdentityError`. */
class Abort extends Error {
  readonly failure: Result<never, IdentityError>;
  constructor(failure: Result<never, IdentityError>) {
    super('transaction aborted');
    this.failure = failure;
  }
}

/** Rolls the surrounding {@link transact} back and makes it return `failure`. */
export function abort(failure: Result<never, IdentityError>): never {
  throw new Abort(failure);
}

/** Walks the `cause` chain for the MySQL error number (Drizzle wraps driver errors). */
function mysqlError(error: unknown): { errno?: number; message: string } | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const e = current as { errno?: unknown; sqlMessage?: unknown; cause?: unknown };
    if (typeof e.errno === 'number') {
      return {
        errno: e.errno,
        message: typeof e.sqlMessage === 'string' ? e.sqlMessage : current.message,
      };
    }
    current = e.cause;
  }
  return undefined;
}

/** True for MySQL error 1062 (duplicate key), optionally restricted to one key name. */
export function isDuplicateKey(error: unknown, keyName?: string): boolean {
  const e = mysqlError(error);
  if (e?.errno !== 1062) return false;
  return keyName === undefined || e.message.includes(`'${keyName}'`) || e.message.includes(keyName);
}

/** True for MySQL error 1452 (foreign key violation on insert/update). */
export function isForeignKeyViolation(error: unknown): boolean {
  return mysqlError(error)?.errno === 1452;
}

function isRetryable(error: unknown): boolean {
  const errno = mysqlError(error)?.errno;
  // 1213 deadlock, 1205 lock wait timeout
  return errno === 1213 || errno === 1205;
}

/**
 * Runs `fn` in one transaction. A failure raised with {@link abort} rolls the transaction back and
 * is returned as an error result; deadlocks are retried. Anything else is a bug or an
 * infrastructure failure and is rethrown.
 */
export async function transact<T>(
  db: Database,
  fn: (tx: DbTransaction) => Promise<IdentityResult<T>>,
): Promise<IdentityResult<T>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const result = await fn(tx);
        // Expected failures roll back too, so a half-done operation never commits.
        if (!result.ok) throw new Abort(result);
        return result;
      });
    } catch (error) {
      if (error instanceof Abort) return error.failure;
      if (attempt < 3 && isRetryable(error)) continue;
      throw error;
    }
  }
}

/** Administration needs a signed-in user with the admin role; system actors are not admins. */
export function requireAdmin(actor: Actor): Result<void, IdentityError> {
  if (actor.kind === 'user' && actor.role === 'admin') return Result.ok(undefined);
  return fail(ErrorCode.Forbidden, 'Administrator role required');
}

export function requireReauth(reauthenticated: boolean): Result<void, IdentityError> {
  if (reauthenticated) return Result.ok(undefined);
  return fail(ErrorCode.ReauthRequired, 'Re-authentication required');
}

export function actorUserId(actor: Actor): UserId | null {
  return actor.kind === 'user' ? actor.userId : null;
}

/** Changed fields only: `{ before: { role: 'user' }, after: { role: 'admin' } }`. */
export function diffOf<T extends Record<string, unknown>>(
  before: T | null,
  after: T | null,
): { before: Partial<T> | null; after: Partial<T> | null } {
  if (before === null || after === null) return { before, after };
  const b: Partial<T> = {};
  const a: Partial<T> = {};
  for (const key of Object.keys(after) as (keyof T)[]) {
    const from = before[key];
    const to = after[key];
    const same =
      from instanceof Date && to instanceof Date ? from.getTime() === to.getTime() : from === to;
    if (!same) {
      b[key] = from;
      a[key] = to;
    }
  }
  return { before: b, after: a };
}
