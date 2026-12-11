import { ErrorCode, Result } from '@zorma/shared';
import type { Actor } from '../actor.ts';
import type { InstanceError } from './types.ts';

export function fail(
  code: ErrorCode,
  message: string,
  extra?: Omit<InstanceError, 'code' | 'message'>,
): Result<never, InstanceError> {
  return Result.err({ code, message, ...extra });
}

export function invalid(field: string, message: string): Result<never, InstanceError> {
  return fail(ErrorCode.ValidationFailed, message, { fieldErrors: { [field]: [message] } });
}

export function isAdmin(actor: Actor): boolean {
  return actor.kind === 'system' || actor.role === 'admin';
}

export const forbidden = (): Result<never, InstanceError> =>
  fail(ErrorCode.Forbidden, 'Administrator role required');

export const reauthRequired = (what: string): Result<never, InstanceError> =>
  fail(ErrorCode.ReauthRequired, `Re-authentication required to ${what}`);

export const notFound = (): Result<never, InstanceError> =>
  fail(ErrorCode.NotFound, 'Instance not found');

/** MySQL duplicate-key error, possibly wrapped by the query layer. */
export function isDuplicateKey(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 5; depth++) {
    const err = e as { code?: unknown; errno?: unknown; cause?: unknown };
    if (err.code === 'ER_DUP_ENTRY' || err.errno === 1062) return true;
    e = err.cause;
  }
  return false;
}

/** Thrown inside a transaction to roll it back and return the error to the caller. */
export class TxAbort extends Error {
  readonly error: InstanceError;
  constructor(error: InstanceError) {
    super(error.message);
    this.name = 'TxAbort';
    this.error = error;
  }
}

/** Aborts the surrounding transaction with an expected failure. */
export function abort(result: Result<never, InstanceError>): never {
  if (result.ok) throw new Error('abort() needs a failure');
  throw new TxAbort(result.error);
}
