import { createHash } from 'node:crypto';
import { canonicalJson } from '@zorma/connector-sdk';
import { z } from 'zod';
import { PveError } from './errors.ts';

/** Approximate size limit of one tool result (characters of the JSON text). */
export const RESULT_BUDGET = 25_000;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

export const verboseArg = z
  .boolean()
  .optional()
  .describe('Return the raw Proxmox data instead of the compact projection (default false).');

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
    };
    if (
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
  throw new PveError(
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
      : `${String(current).slice(0, Math.ceil(String(current).length / 2))}…`;
  }
  if (copy && typeof copy === 'object' && !Array.isArray(copy)) {
    (copy as Record<string, unknown>).truncated = true;
  }
  if (size(copy) > budget) {
    return { truncated: true, preview: JSON.stringify(copy).slice(0, budget - 200) } as T;
  }
  return copy as T;
}

/** Epoch seconds → ISO 8601, or undefined. */
export function iso(epochSeconds: unknown): string | undefined {
  return typeof epochSeconds === 'number' && epochSeconds > 0
    ? new Date(epochSeconds * 1000).toISOString()
    : undefined;
}

/** Fraction (0..1) → percentage with one decimal. */
export function pct(fraction: unknown): number | undefined {
  return typeof fraction === 'number' ? Math.round(fraction * 1000) / 10 : undefined;
}

/** Drops `undefined` members (keeps results compact). */
export function compact<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

/** PVE booleans arrive as 0/1, "0"/"1" or true/false. */
export function bool(v: unknown): boolean | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  return v === true || v === 1 || v === '1';
}

/** Splits PVE tag lists (`a;b`, `a,b` or `a b`). */
export function tags(v: unknown): string[] | undefined {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  return v.split(/[;,\s]+/).filter(Boolean);
}

const SECRET_KEY = /pass(word|wd)?|secret|token|private|credential|^env$/i;

/** Redacts `cipassword` and any secret-looking config keys. Returns the redacted key names. */
export function redactConfig(config: Record<string, unknown>): {
  config: Record<string, unknown>;
  redacted: string[];
} {
  const out: Record<string, unknown> = {};
  const redacted: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (SECRET_KEY.test(key)) {
      out[key] = '[redacted]';
      redacted.push(key);
    } else {
      out[key] = value;
    }
  }
  return { config: out, redacted };
}
