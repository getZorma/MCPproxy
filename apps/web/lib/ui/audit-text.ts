/**
 * Display helpers for audit data. Every value in the audit log is untrusted (it may originate
 * from an upstream system or an attacker), so it is only ever rendered as text, with characters
 * that could spoof or hide content removed first.
 */

/* eslint-disable no-control-regex -- the point of these patterns is to match control characters */
/** C0/C1 controls (except tab and newline), DEL, zero-width characters and bidi overrides. */
const UNSAFE =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const UNSAFE_SINGLE_LINE =
  /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
/* eslint-enable no-control-regex */

const REPLACEMENT = '\uFFFD';

/**
 * Makes `value` safe to show: unsafe characters become U+FFFD and the text is cut at `max`
 * characters (with an ellipsis). `multiline` keeps tabs and line feeds, for `<pre>` blocks.
 */
export function safeText(value: string, max = 300, options: { multiline?: boolean } = {}): string {
  const cleaned = value.replace(options.multiline ? UNSAFE : UNSAFE_SINGLE_LINE, REPLACEMENT);
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

/** `2026-12-11 14:03:22` in UTC; the column headers say "UTC". */
export function formatUtc(date: Date): string {
  if (Number.isNaN(date.getTime())) return '—';
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

const DENY_REASONS: Record<string, string> = {
  token_invalid: 'Token not valid',
  instance_unavailable: 'Server unavailable',
  token_instance_not_allowed: 'Token not allowed for this server',
  unknown_tool: 'Unknown tool',
  tool_disabled: 'Tool switched off on the server',
  instance_max_risk: 'Above the server’s risk cap',
  token_max_risk: 'Above the token’s risk cap',
  no_grant: 'No matching grant',
  rate_limited: 'Rate limited',
};

/** Readable form of a stored deny reason; unknown values are shown as sanitized text. */
export function denyReasonLabel(reason: string | null): string | null {
  if (reason === null) return null;
  return DENY_REASONS[reason] ?? safeText(reason, 80);
}

const OUTCOMES: Record<string, string> = {
  ok: 'OK',
  tool_error: 'Tool error',
  upstream_error: 'Upstream error',
  timeout: 'Timed out',
  not_executed: 'Not executed',
  cancelled: 'Cancelled',
};

export function outcomeLabel(outcome: string): string {
  return OUTCOMES[outcome] ?? safeText(outcome, 40);
}

/** Pretty JSON for a `<pre>` block; never throws and never returns more than `max` characters. */
export function prettyJson(value: unknown, max = 20_000): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    text = '[unserializable value]';
  }
  return safeText(text, max, { multiline: true });
}
