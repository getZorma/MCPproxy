import { safeText } from './audit-text';

/** One changed (or listed) value of an admin event, ready to render as text. */
export interface DiffRow {
  field: string;
  /** `undefined` when the field did not exist before (or the event has no before/after). */
  before: string | undefined;
  after: string | undefined;
}

const MAX_ROWS = 100;
const MAX_VALUE = 500;
const MAX_DEPTH = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function show(value: unknown): string {
  if (typeof value === 'string') return safeText(JSON.stringify(value), MAX_VALUE);
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  return safeText(text ?? String(value), MAX_VALUE);
}

/** `{a: {b: 1}}` → `[['a.b', 1]]`; arrays and deep values stay whole. */
function flatten(value: unknown, prefix: string, depth = 0): [string, unknown][] {
  if (isRecord(value) && depth < MAX_DEPTH && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([key, inner]) =>
      flatten(inner, prefix ? `${prefix}.${key}` : key, depth + 1),
    );
  }
  return [[prefix, value]];
}

/**
 * Turns the `diff` of an admin event into rows. The usual shape is `{ before, after }`; each
 * changed leaf becomes one row (`before` or `after` is `undefined` for added or removed
 * fields, and unchanged leaves are left out). Any other shape is listed as plain values.
 * Returns `[]` when there is nothing to show.
 */
export function diffRows(diff: unknown): DiffRow[] {
  if (diff === null || diff === undefined) return [];

  if (isRecord(diff) && ('before' in diff || 'after' in diff)) {
    const before = new Map(flatten(diff.before, ''));
    const after = new Map(flatten(diff.after, ''));
    const fields = [...new Set([...before.keys(), ...after.keys()])];
    const rows: DiffRow[] = [];
    for (const field of fields) {
      const hasBefore = before.has(field) && before.get(field) !== undefined;
      const hasAfter = after.has(field) && after.get(field) !== undefined;
      const b = before.get(field);
      const a = after.get(field);
      if (hasBefore && hasAfter && JSON.stringify(b) === JSON.stringify(a)) continue;
      rows.push({
        field: field === '' ? 'value' : safeText(field, 120),
        before: hasBefore ? show(b) : undefined,
        after: hasAfter ? show(a) : undefined,
      });
    }
    return rows.slice(0, MAX_ROWS);
  }

  return flatten(diff, '')
    .slice(0, MAX_ROWS)
    .map(([field, value]) => ({
      field: field === '' ? 'value' : safeText(field, 120),
      before: undefined,
      after: show(value),
    }));
}
