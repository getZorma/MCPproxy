import { createHash } from 'node:crypto';
import { canonicalJson } from '@zorma/connector-sdk';
import { z } from 'zod';
import { EmailError } from './errors.ts';
import { DEFAULT_LIMIT, MAX_LIMIT, RESULT_BUDGET } from './limits.ts';

export const pageArgs = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(`Maximum number of items to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`),
  cursor: z
    .string()
    .max(500)
    .optional()
    .describe(
      'Opaque `next_cursor` from a previous call with the same filters, to get the next page.',
    ),
};

export interface PageArgs {
  limit?: number | undefined;
  cursor?: string | undefined;
}

function scopeHash(scope: unknown): string {
  return createHash('sha256').update(canonicalJson(scope)).digest('base64url').slice(0, 12);
}

export function encodeCursor(offset: number, scope: unknown): string {
  return Buffer.from(JSON.stringify({ o: offset, s: scopeHash(scope) })).toString('base64url');
}

/** Offset encoded in `cursor`; the cursor must belong to the same query (`scope`). */
export function decodeCursor(cursor: string | undefined, scope: unknown): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      o?: unknown;
      s?: unknown;
    } | null;
    if (
      parsed &&
      typeof parsed.o === 'number' &&
      Number.isInteger(parsed.o) &&
      parsed.o >= 0 &&
      parsed.s === scopeHash(scope)
    ) {
      return parsed.o;
    }
  } catch {
    // fall through
  }
  throw new EmailError(
    'invalid_argument',
    'Invalid cursor: it must be the next_cursor of a previous call with the same filters.',
    { details: { fields: { cursor: 'invalid or from a different query' } } },
  );
}

/** Pagination scope: the call arguments without cursor/limit. */
export function scopeOf(args: Record<string, unknown>): Record<string, unknown> {
  const { cursor: _c, limit: _l, ...rest } = args;
  return rest;
}

const size = (v: unknown) => JSON.stringify(v, null, 2)?.length ?? 0;

/** `text.slice(0, end)` that never leaves half of a surrogate pair at the end. */
function sliceText(text: string, end: number): string {
  if (end >= text.length) return text;
  if (end <= 0) return '';
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

export interface ListPage<T> {
  items: T[];
  /** Items on this page. */
  count: number;
  /** Items matching the filters across all pages. */
  total: number;
  next_cursor?: string;
  truncated?: boolean;
}

/**
 * Slices `items` by limit/cursor and fits the page into the result budget, dropping items from
 * the end if needed (`truncated: true`, `next_cursor` continues after the last returned item).
 */
export function paginate(
  items: readonly unknown[],
  args: PageArgs & Record<string, unknown>,
  extra: Record<string, unknown> = {},
): ListPage<unknown> & Record<string, unknown> {
  const scope = scopeOf(args);
  const offset = decodeCursor(args.cursor, scope);
  const limit = args.limit ?? DEFAULT_LIMIT;
  let page = items.slice(offset, offset + limit);
  let truncated = false;
  const build = () => {
    const end = offset + page.length;
    return {
      ...extra,
      items: page,
      count: page.length,
      total: items.length,
      ...(end < items.length ? { next_cursor: encodeCursor(end, scope) } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  };
  let result = build();
  while (page.length > 1 && size(result) > RESULT_BUDGET) {
    truncated = true;
    const ratio = RESULT_BUDGET / size(result);
    page = page.slice(0, Math.max(1, Math.min(page.length - 1, Math.floor(page.length * ratio))));
    result = build();
  }
  if (size(result) > RESULT_BUDGET) return fitToBudget(result) as typeof result;
  return result;
}

export interface PageSlice<T> {
  /** The items of the requested page. */
  page: T[];
  /** Position of the first item of `page` in `items`. */
  offset: number;
  /** Length of `items`. */
  total: number;
  /** Cursor continuing after the first `returned` items of `page`; undefined at the end. */
  nextCursor(returned: number): string | undefined;
}

/**
 * Slices one page out of a cheap list (e.g. message UIDs, newest first) so that the caller can
 * fetch details for that page only and build the result itself. The cursor is bound to the call
 * arguments and to `extraScope` (tools pass the folder's `uid_validity`: a cursor dies when the
 * folder is recreated).
 */
export function pageSlice<T>(
  items: readonly T[],
  args: PageArgs & Record<string, unknown>,
  extraScope?: unknown,
): PageSlice<T> {
  const scope = [scopeOf(args), extraScope ?? null];
  const offset = decodeCursor(args.cursor, scope);
  const limit = args.limit ?? DEFAULT_LIMIT;
  return {
    page: items.slice(offset, offset + limit),
    offset,
    total: items.length,
    nextCursor(returned) {
      const end = offset + Math.max(0, returned);
      return end < items.length ? encodeCursor(end, scope) : undefined;
    },
  };
}

/**
 * Shrinks an arbitrary result until its JSON fits the budget by repeatedly halving the largest
 * array or string inside it. Adds `truncated: true` when anything was cut.
 */
export function fitToBudget<T>(value: T, budget = RESULT_BUDGET): T {
  if (size(value) <= budget) return value;
  const copy = structuredClone(value) as unknown;
  for (let i = 0; i < 200 && size(copy) > budget; i++) {
    let best:
      | { parent: Record<string, unknown> | unknown[]; key: string | number; len: number }
      | undefined;
    const visit = (node: unknown) => {
      if (Array.isArray(node)) {
        node.forEach((child, idx) => {
          const len = size(child);
          if (
            (Array.isArray(child)
              ? child.length > 1
              : typeof child === 'string' && child.length > 64) &&
            (!best || len > best.len)
          ) {
            best = { parent: node, key: idx, len };
          }
          visit(child);
        });
      } else if (node && typeof node === 'object') {
        for (const [k, child] of Object.entries(node)) {
          const len = size(child);
          if (
            (Array.isArray(child)
              ? child.length > 1
              : typeof child === 'string' && child.length > 64) &&
            (!best || len > best.len)
          ) {
            best = { parent: node as Record<string, unknown>, key: k, len };
          }
          visit(child);
        }
      }
    };
    visit(copy);
    const target = best as
      { parent: Record<string | number, unknown>; key: string | number } | undefined;
    if (!target) break;
    const current = target.parent[target.key];
    target.parent[target.key] = Array.isArray(current)
      ? current.slice(0, Math.ceil(current.length / 2))
      : `${sliceText(String(current), Math.ceil(String(current).length / 2))}…`;
  }
  if (copy && typeof copy === 'object' && !Array.isArray(copy)) {
    (copy as Record<string, unknown>).truncated = true;
  }
  if (size(copy) > budget) {
    return {
      truncated: true,
      preview: sliceText(JSON.stringify(copy), Math.max(0, budget - 200)),
    } as T;
  }
  return copy as T;
}

/** Date, ISO string or epoch milliseconds → ISO 8601; undefined for missing or invalid values. */
export function isoDate(value: Date | string | number | undefined | null): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Cuts `text` to at most `maxChars` UTF-16 units including the trailing `…`; text that already
 * fits is returned unchanged. Never splits a surrogate pair.
 */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  return `${sliceText(text, maxChars - 1)}…`;
}

/** Drops `undefined` members (keeps results compact). */
export function compact<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}
