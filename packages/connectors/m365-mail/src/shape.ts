/** Approximate size limit of one tool result (characters of the JSON text). */
export const RESULT_BUDGET = 40_000;

const size = (v: unknown) => JSON.stringify(v, null, 2)?.length ?? 0;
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
export function compact<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

// --- text -------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * Plain text from mail HTML (fallback when Graph did not convert): drops head, style and script,
 * turns block ends and `<br>` into line breaks, keeps link targets as `text (url)`.
 */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(
      /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi,
      (_m, href: string, inner: string) => {
        const label = inner.replace(/<[^>]+>/g, '').trim();
        return href.startsWith('mailto:') || label === href || label === ''
          ? label || href
          : `${label} (${href})`;
      },
    )
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)\s*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<\/t[dh]\s*>/gi, '\t')
    .replace(/<[^>]+>/g, '');
  return normalizeText(decodeEntities(text));
}

/** Collapses runs of blank lines and trailing spaces, removes control characters. */
export function normalizeText(text: string): string {
  return (
    text
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/[ \t\u00a0]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

/** Cuts `text` at `max` characters. */
export function truncate(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}…`, truncated: true };
}

// --- paging -----------------------------------------------------------------------------------

/**
 * Opaque paging cursor: the `$skip` / `$skiptoken` of Graph's `@odata.nextLink`. The next page is
 * requested by the tool itself with the same arguments; the caller never hands in a URL.
 */
export function cursorFromNextLink(nextLink: unknown): string | undefined {
  if (typeof nextLink !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(nextLink);
  } catch {
    return undefined;
  }
  const skip = url.searchParams.get('$skip');
  const skiptoken = url.searchParams.get('$skiptoken');
  const state: { s?: number; t?: string } = {};
  if (skip !== null && /^\d{1,7}$/.test(skip)) state.s = Number(skip);
  if (skiptoken !== null && /^[A-Za-z0-9+/=_.%-]{1,2048}$/.test(skiptoken)) state.t = skiptoken;
  if (state.s === undefined && state.t === undefined) return undefined;
  return Buffer.from(JSON.stringify(state)).toString('base64url');
}

export function cursorQuery(cursor: string | undefined): { $skip?: number; $skiptoken?: string } {
  if (!cursor) return {};
  try {
    const state = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      s?: unknown;
      t?: unknown;
    };
    const out: { $skip?: number; $skiptoken?: string } = {};
    if (typeof state.s === 'number' && Number.isInteger(state.s) && state.s >= 0 && state.s < 1e7) {
      out.$skip = state.s;
    }
    if (typeof state.t === 'string' && /^[A-Za-z0-9+/=_.%-]{1,2048}$/.test(state.t)) {
      out.$skiptoken = state.t;
    }
    if (out.$skip !== undefined || out.$skiptoken !== undefined) return out;
  } catch {
    // fall through
  }
  throw new TypeError('invalid cursor');
}
