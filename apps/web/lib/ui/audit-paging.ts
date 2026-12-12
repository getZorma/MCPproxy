import { hrefWithParams, type SearchParams } from './search-params';

/**
 * The audit service pages in one direction (older), so "Newer" cannot be a cursor of its own.
 * Instead the URL carries the cursors of the pages already visited (`back`, comma separated,
 * `.` standing for the first page): "Older" pushes the current page, "Newer" pops it. The
 * stack is capped; beyond the cap "Newer" falls back to the first page.
 */
export const FIRST_PAGE = '.';
export const MAX_BACK = 20;

const ENTRY = /^(?:\.|[A-Za-z0-9_-]{1,128})$/;

export function parseBack(raw: string | undefined): string[] {
  if (!raw) return [];
  const entries = raw.split(',');
  return entries.length > MAX_BACK * 2 || !entries.every((e) => ENTRY.test(e)) ? [] : entries;
}

export interface PageState {
  cursor: string | null;
  back: string[];
}

export interface PagerLinks {
  newer: PageState | null;
  older: PageState | null;
}

/**
 * `current` is where the user is now, `next` the service's `nextCursor` for that page
 * (`null` on the last page).
 */
export function pagerLinks(current: PageState, next: string | null): PagerLinks {
  let newer: PageState | null = null;
  if (current.cursor !== null) {
    const previous = current.back.at(-1);
    newer =
      previous === undefined || previous === FIRST_PAGE
        ? { cursor: null, back: [] }
        : { cursor: previous, back: current.back.slice(0, -1) };
  }
  const older: PageState | null =
    next === null
      ? null
      : {
          cursor: next,
          back: [...current.back, current.cursor ?? FIRST_PAGE].slice(-MAX_BACK),
        };
  return { newer, older };
}

export function pageHref(pathname: string, params: SearchParams, state: PageState): string {
  return hrefWithParams(pathname, params, {
    cursor: state.cursor,
    back: state.back.length > 0 ? state.back.join(',') : null,
  });
}
