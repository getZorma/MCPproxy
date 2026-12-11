import { z } from 'zod';

/**
 * Keyset pagination cursors. Lists are ordered newest first by a strictly monotonic key
 * (for example `audit_tool_calls.id`). A cursor names a direction and the key of the boundary row:
 *
 * - `older:K` → rows with key < K, newest first
 * - `newer:K` → rows with key > K (query ascending, `sliceKeysetPage` restores the order)
 *
 * The UI treats the encoded string as opaque. It is not a credential and is validated on decode.
 */
export type CursorDirection = 'older' | 'newer';

export interface KeysetCursor {
  dir: CursorDirection;
  /** Boundary key, always a string so BIGINT ids survive JSON. */
  key: string;
}

const cursorSchema = z.object({
  d: z.enum(['older', 'newer']),
  k: z.string().min(1).max(200),
});

export function encodeCursor(cursor: KeysetCursor): string {
  return Buffer.from(JSON.stringify({ d: cursor.dir, k: cursor.key }), 'utf8').toString(
    'base64url',
  );
}

/** Returns `null` for a missing or malformed cursor, which callers treat as "first page". */
export function decodeCursor(raw: string | null | undefined): KeysetCursor | null {
  if (!raw || raw.length > 400) return null;
  try {
    const json: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const parsed = cursorSchema.safeParse(json);
    return parsed.success ? { dir: parsed.data.d, key: parsed.data.k } : null;
  } catch {
    return null;
  }
}

export interface KeysetPage<T> {
  rows: T[];
  /** Cursor for the "Newer" link, or `null` when there is nothing newer. */
  newer: string | null;
  /** Cursor for the "Older" link, or `null` when there is nothing older. */
  older: string | null;
}

/**
 * Turns the rows a service fetched with `limit + 1` into one page plus both link cursors.
 * For an `older` (or absent) cursor the rows must be in display order (newest first); for a
 * `newer` cursor they must be ascending (oldest first) and are reversed here.
 */
export function sliceKeysetPage<T>(
  fetched: readonly T[],
  options: { limit: number; cursor: KeysetCursor | null; keyOf: (row: T) => string },
): KeysetPage<T> {
  const { limit, cursor, keyOf } = options;
  const hasMore = fetched.length > limit;
  const window = fetched.slice(0, limit);

  if (cursor?.dir === 'newer') {
    const rows = window.reverse();
    if (rows.length === 0) return { rows, newer: null, older: null };
    return {
      rows,
      newer: hasMore ? encodeCursor({ dir: 'newer', key: keyOf(rows[0]!) }) : null,
      older: encodeCursor({ dir: 'older', key: keyOf(rows[rows.length - 1]!) }),
    };
  }

  const rows = window;
  if (rows.length === 0) return { rows, newer: null, older: null };
  return {
    rows,
    newer: cursor ? encodeCursor({ dir: 'newer', key: keyOf(rows[0]!) }) : null,
    older: hasMore ? encodeCursor({ dir: 'older', key: keyOf(rows[rows.length - 1]!) }) : null,
  };
}
