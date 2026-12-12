import type { AdminEventFilter, ToolCallFilter } from '@zorma/core';
import {
  RISKS,
  TOOL_CALL_OUTCOMES,
  type InstanceId,
  type Risk,
  type ToolCallOutcome,
} from '@zorma/shared';
import { firstParam, type SearchParams } from './search-params';

export type AuditTab = 'tool-calls' | 'admin-events';

export const AUDIT_TABS: { id: AuditTab; label: string }[] = [
  { id: 'tool-calls', label: 'Tool calls' },
  { id: 'admin-events', label: 'Admin events' },
];

const HOUR = 3_600_000;

/** Relative time ranges; `custom` uses the `from` and `to` parameters. */
export const RANGE_PRESETS = [
  { value: '1h', label: 'Last hour', ms: HOUR },
  { value: '24h', label: 'Last 24 hours', ms: 24 * HOUR },
  { value: '7d', label: 'Last 7 days', ms: 7 * 24 * HOUR },
  { value: '30d', label: 'Last 30 days', ms: 30 * 24 * HOUR },
] as const;

export const CUSTOM_RANGE = 'custom';

/** Raw filter values as they appear in the URL (and in the form fields). */
export interface AuditFilterValues {
  user: string;
  server: string;
  tool: string;
  risk: string;
  decision: string;
  outcome: string;
  action: string;
  range: string;
  from: string;
  to: string;
}

export interface AuditQuery {
  tab: AuditTab;
  /** Normalised values: unknown enum values and malformed dates are already dropped. */
  values: AuditFilterValues;
  /** `from` inclusive, `to` exclusive; both UTC. */
  range: { from?: Date; to?: Date };
  /** Opaque service cursor of the current page; `null` for the first page. */
  cursor: string | null;
  /** Raw `back` parameter (see audit-paging.ts). */
  back: string | undefined;
  /** Things in the URL that were ignored, in plain words. */
  notices: string[];
}

const DATETIME_LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const MAX_TEXT = 128;
const CURSOR = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Reads a `datetime-local` value (`2026-12-11T14:30`) as UTC. Returns `null` when it is not a real
 * date and time (the regex alone would accept `2026-02-31`).
 */
export function parseUtcDateTime(text: string): Date | null {
  const match = DATETIME_LOCAL.exec(text);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  const date = new Date(Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, s ? +s : 0));
  const same =
    date.getUTCFullYear() === +y! &&
    date.getUTCMonth() === +mo! - 1 &&
    date.getUTCDate() === +d! &&
    date.getUTCHours() === +h! &&
    date.getUTCMinutes() === +mi!;
  return same ? date : null;
}

function text(params: SearchParams, name: string): string {
  return (firstParam(params, name) ?? '').trim().slice(0, MAX_TEXT);
}

function oneOf<T extends string>(
  params: SearchParams,
  name: string,
  allowed: readonly T[],
  notices: string[],
): T | '' {
  const value = text(params, name);
  if (value === '') return '';
  if ((allowed as readonly string[]).includes(value)) return value as T;
  notices.push(`Ignored unknown ${name} “${value.slice(0, 40)}”.`);
  return '';
}

/**
 * Parses the audit page's search parameters. Never throws: anything unusable is dropped and
 * mentioned in `notices`, so a hand-edited URL still shows a page.
 */
export function parseAuditQuery(params: SearchParams, now: Date = new Date()): AuditQuery {
  const notices: string[] = [];
  const tabParam = firstParam(params, 'tab');
  const tab: AuditTab = tabParam === 'admin-events' ? 'admin-events' : 'tool-calls';

  const presetValues = RANGE_PRESETS.map((p) => p.value);
  const rangeParam = text(params, 'range');
  const range =
    rangeParam === CUSTOM_RANGE || (presetValues as string[]).includes(rangeParam)
      ? rangeParam
      : '';
  if (rangeParam !== '' && range === '') notices.push('Ignored unknown time range.');

  const values: AuditFilterValues = {
    user: text(params, 'user'),
    server: text(params, 'server'),
    tool: text(params, 'tool'),
    risk: oneOf<Risk>(params, 'risk', RISKS, notices),
    decision: oneOf(params, 'decision', ['allow', 'deny'] as const, notices),
    outcome: oneOf<ToolCallOutcome>(params, 'outcome', TOOL_CALL_OUTCOMES, notices),
    action: text(params, 'action'),
    range,
    from: '',
    to: '',
  };

  let resolved: AuditQuery['range'] = {};
  const preset = RANGE_PRESETS.find((p) => p.value === range);
  if (preset) {
    resolved = { from: new Date(now.getTime() - preset.ms) };
  } else if (range === CUSTOM_RANGE) {
    const fromText = text(params, 'from');
    const toText = text(params, 'to');
    const from = fromText ? parseUtcDateTime(fromText) : null;
    const to = toText ? parseUtcDateTime(toText) : null;
    if (fromText && !from)
      notices.push('Ignored the “From” date: it is not a valid date and time.');
    if (toText && !to) notices.push('Ignored the “To” date: it is not a valid date and time.');
    if (from) {
      values.from = fromText;
      resolved.from = from;
    }
    if (to) {
      values.to = toText;
      // The form has minute resolution: "to 12:00" includes everything within that minute.
      resolved.to = new Date(to.getTime() + (toText.length === 16 ? 60_000 : 0));
    }
    if (resolved.from && resolved.to && resolved.from >= resolved.to) {
      notices.push('“From” is not before “To”: no rows can match.');
    }
  }

  const cursor = firstParam(params, 'cursor');
  return {
    tab,
    values,
    range: resolved,
    cursor: cursor && CURSOR.test(cursor) ? cursor : null,
    back: firstParam(params, 'back'),
    notices,
  };
}

/**
 * The filter parameters of `query` for the current tab, as URL parameters (used for the CSV
 * export link, so the export contains exactly what the page shows). Empty values are omitted.
 */
export function filterParams(query: AuditQuery): Record<string, string> {
  const v = query.values;
  const common = { tab: query.tab, user: v.user, range: v.range, from: v.from, to: v.to };
  const own =
    query.tab === 'tool-calls'
      ? {
          server: v.server,
          tool: v.tool,
          risk: v.risk,
          decision: v.decision,
          outcome: v.outcome,
        }
      : { action: v.action };
  return Object.fromEntries(
    Object.entries({ ...common, ...own }).filter(([, value]) => value !== ''),
  );
}

/**
 * Service filter for the tool-call tab. `instanceId` is the id the `server` slug resolved to
 * (the caller looks it up); a slug that resolves to nothing must be handled by the caller as
 * "no rows", never by dropping the filter.
 */
export function toolCallFilter(query: AuditQuery, instanceId?: InstanceId): ToolCallFilter {
  const v = query.values;
  return {
    ...(v.user && { username: v.user }),
    ...(instanceId && { instanceId }),
    ...(v.tool && { toolName: v.tool }),
    ...(v.risk && { risk: v.risk as Risk }),
    ...(v.decision && { decision: v.decision as 'allow' | 'deny' }),
    ...(v.outcome && { outcome: v.outcome as ToolCallOutcome }),
    ...query.range,
  };
}

export function adminEventFilter(query: AuditQuery): AdminEventFilter {
  const v = query.values;
  return {
    ...(v.user && { actorUsername: v.user }),
    ...(v.action && { action: v.action }),
    ...query.range,
  };
}
