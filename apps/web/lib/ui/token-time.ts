import { toDateInput } from './access.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A token with fewer days left than this gets a warning. */
export const EXPIRY_WARNING_DAYS = 14;

export interface ExpiryInfo {
  /** "in 42 days", "in 5 hours", "expired 3 days ago" */
  text: string;
  state: 'ok' | 'soon' | 'expired';
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

function span(ms: number): string {
  if (ms >= DAY) return plural(Math.floor(ms / DAY), 'day');
  if (ms >= HOUR) return plural(Math.floor(ms / HOUR), 'hour');
  return plural(Math.max(1, Math.floor(ms / MINUTE)), 'minute');
}

/** The expiry as a countdown, flagged `soon` under {@link EXPIRY_WARNING_DAYS} days. */
export function describeExpiry(expiresAt: Date | null, now: Date): ExpiryInfo {
  if (expiresAt === null) return { text: 'never', state: 'ok' };
  const left = expiresAt.getTime() - now.getTime();
  if (left <= 0) return { text: `expired ${span(-left)} ago`, state: 'expired' };
  return {
    text: `in ${span(left)}`,
    state: left < EXPIRY_WARNING_DAYS * DAY ? 'soon' : 'ok',
  };
}

/** "5 minutes ago", "2 days ago"; "just now" under a minute. */
export function describeAgo(at: Date, now: Date): string {
  const ms = now.getTime() - at.getTime();
  if (ms < MINUTE) return 'just now';
  return `${span(ms)} ago`;
}

export interface ExpiryChoice {
  /** Preselected date, `YYYY-MM-DD`. */
  defaultOn: string;
  /** Latest selectable date. */
  maxOn: string;
  /** Earliest selectable date (tomorrow). */
  minOn: string;
}

/** The date range the token form offers, from the settings in days. */
export function expiryChoice(
  settings: { defaultLifetimeDays: number; maxLifetimeDays: number },
  now: Date,
): ExpiryChoice {
  const at = (days: number) => toDateInput(new Date(now.getTime() + days * DAY));
  return {
    defaultOn: at(Math.min(settings.defaultLifetimeDays, settings.maxLifetimeDays)),
    maxOn: at(settings.maxLifetimeDays),
    minOn: at(1),
  };
}

/**
 * The end of the chosen UTC day, but never later than the longest allowed lifetime, so choosing
 * the last selectable date does not trip the limit. `null` for a missing or malformed date.
 */
export function expiryFromDate(
  value: string | null | undefined,
  maxLifetimeDays: number,
  now: Date,
): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const end = new Date(`${value}T23:59:59.000Z`);
  if (Number.isNaN(end.getTime())) return null;
  const latest = new Date(now.getTime() + maxLifetimeDays * DAY);
  return end.getTime() > latest.getTime() ? latest : end;
}
