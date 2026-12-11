import { Result } from '@zorma/shared';

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

export interface PageRequest {
  /** Rows per page, 1..200 (default 50). */
  limit?: number;
  /** Opaque `nextCursor` of the previous page. */
  cursor?: string | null;
}

export interface Page<T> {
  items: T[];
  /** Pass as `cursor` to get the next (older) page; `null` on the last page. */
  nextCursor: string | null;
}

/** Position of the last row of a page: `(ts, id)` in descending order. */
export interface KeysetPosition {
  tsMs: number;
  id: number;
}

export interface AuditFailure {
  code: 'forbidden' | 'validation_failed';
  message: string;
}

export function failure(code: AuditFailure['code'], message: string): Result<never, AuditFailure> {
  return Result.err({ code, message });
}

export function clampLimit(limit: number | undefined, fallback = DEFAULT_PAGE_SIZE): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(limit)));
}

export function encodeCursor(position: KeysetPosition): string {
  return Buffer.from(JSON.stringify([position.tsMs, position.id])).toString('base64url');
}

export function decodeCursor(cursor: string): Result<KeysetPosition, AuditFailure> {
  const invalid = () => failure('validation_failed', 'Invalid cursor');
  if (cursor.length > 128 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return invalid();
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) return invalid();
    const [tsMs, id] = parsed as unknown[];
    if (!Number.isSafeInteger(tsMs) || !Number.isSafeInteger(id) || (id as number) < 0) {
      return invalid();
    }
    return Result.ok({ tsMs: tsMs as number, id: id as number });
  } catch {
    return invalid();
  }
}
