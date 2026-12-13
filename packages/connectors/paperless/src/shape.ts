import { z } from 'zod';

/** Approximate size limit of one tool result (characters of the JSON text). */
export const RESULT_BUDGET = 25_000;
export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

export const pageArgs = {
  page: z
    .number()
    .int()
    .min(1)
    .max(100_000)
    .optional()
    .describe('Page number, starting at 1 (default 1). Use `next_page` from the previous result.'),
  page_size: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .optional()
    .describe(`Items per page (default ${DEFAULT_PAGE_SIZE}, max ${MAX_PAGE_SIZE}).`),
};

export interface PageArgs {
  page?: number | undefined;
  page_size?: number | undefined;
}

const size = (v: unknown) => JSON.stringify(v, null, 2)?.length ?? 0;

export interface ListPage {
  items: unknown[];
  /** Items on this page. */
  count: number;
  /** Items matching the filters across all pages. */
  total: number;
  page: number;
  next_page?: number;
  truncated?: boolean;
}

/**
 * Builds a list result from one upstream page. If the page does not fit the result budget, items
 * are dropped from the end (`truncated: true`) and `next_page` is omitted; the caller should ask
 * for a smaller `page_size`.
 */
export function pageResult(
  items: unknown[],
  info: { page: number; total: number; pageSize: number; hasNext: boolean },
  extra: Record<string, unknown> = {},
): ListPage & Record<string, unknown> {
  let shown = items;
  let truncated = false;
  const build = (): ListPage & Record<string, unknown> => ({
    ...extra,
    items: shown,
    count: shown.length,
    total: info.total,
    page: info.page,
    ...(info.hasNext && !truncated ? { next_page: info.page + 1 } : {}),
    ...(truncated
      ? {
          truncated: true,
          hint: `The page was cut to fit the size limit; repeat with a smaller page_size (for example ${Math.max(1, shown.length)}).`,
        }
      : {}),
  });
  let result = build();
  while (shown.length > 1 && size(result) > RESULT_BUDGET) {
    truncated = true;
    const ratio = RESULT_BUDGET / size(result);
    shown = shown.slice(
      0,
      Math.max(1, Math.min(shown.length - 1, Math.floor(shown.length * ratio))),
    );
    result = build();
  }
  return result;
}

/**
 * Shrinks an arbitrary result until its JSON fits the budget by repeatedly halving the largest
 * array or string inside it. Adds `truncated: true` when anything was cut.
 */
export function fitToBudget<T>(value: T, budget = RESULT_BUDGET): T {
  if (size(value) <= budget) return value;
  const copy = structuredClone(value) as unknown;
  const cuttable = (child: unknown) =>
    Array.isArray(child) ? child.length > 1 : typeof child === 'string' && child.length > 64;
  for (let i = 0; i < 200 && size(copy) > budget; i++) {
    let best:
      { parent: Record<string | number, unknown>; key: string | number; len: number } | undefined;
    const consider = (parent: unknown, key: string | number, child: unknown) => {
      const len = size(child);
      if (cuttable(child) && (!best || len > best.len)) {
        best = { parent: parent as Record<string | number, unknown>, key, len };
      }
    };
    const visit = (node: unknown) => {
      if (Array.isArray(node)) {
        node.forEach((child, idx) => {
          consider(node, idx, child);
          visit(child);
        });
      } else if (node && typeof node === 'object') {
        for (const [k, child] of Object.entries(node)) {
          consider(node, k, child);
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

/** Drops `undefined` members (keeps results compact). */
export function compact<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

/** Removes the `<span class="match">` markup Paperless puts around search hits. */
export function stripMarkup(html: unknown): string | undefined {
  if (typeof html !== 'string') return undefined;
  const text = html
    .replace(/<span[^>]*>(.*?)<\/span>/gs, '**$1**')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return text || undefined;
}
