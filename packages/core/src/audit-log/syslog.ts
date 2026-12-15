import { createSocket, type Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { SYSLOG_FACILITIES, type SyslogConfig } from '@zorma/shared';
import type { AdminEvent, AuditExecutor, AuditSink, ToolCallEvent } from '../audit.ts';
import { redact } from './redact.ts';

/**
 * Upper bound of one datagram in bytes. RFC 5426 asks receivers to take at least 2048; Graylog,
 * rsyslog (8 KiB default) and syslog-ng take this much. Only the optional arguments make a message
 * come anywhere near it; they are cut first.
 */
export const SYSLOG_MAX_MESSAGE_BYTES = 8192;

/** SD-ID of the structured data element (`name@<private enterprise number>`, RFC 5424 7.2.2). */
export const SYSLOG_SD_ID = 'mcp@32473';

/** RFC 5424 MSGID of a tool call message. */
export const SYSLOG_TOOL_CALL_MSGID = 'tool_call';

/** RFC 5424 severities used here. */
const SEVERITY = { warning: 4, notice: 5, info: 6 } as const;

export interface SyslogFormatOptions {
  facility: SyslogConfig['facility'];
  appName: string;
  /** RFC 5424 HOSTNAME: who sends (the public host of the deployment). */
  hostname: string;
  /** Default `process.pid`. */
  procId?: string | number;
  /** Default: now. */
  timestamp?: Date;
  /** Default {@link SYSLOG_MAX_MESSAGE_BYTES}. */
  maxBytes?: number;
}

/**
 * Control characters (including the line breaks some receivers split messages on) cannot reach
 * the log server: a tool name or client name chosen by a caller must not forge a second line.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function clean(text: string): string {
  return text.replace(CONTROL, '\uFFFD');
}

/** RFC 5424 header field: printable US-ASCII without space, `-` when empty. */
function headerField(text: string, maxLength: number): string {
  const ascii = text.replace(/[^\x21-\x7e]/g, '_').slice(0, maxLength);
  return ascii === '' ? '-' : ascii;
}

/** PARAM-VALUE: `"`, `\` and `]` escaped with a backslash (RFC 5424 6.3.3). */
function paramValue(text: string): string {
  return clean(text).replace(/["\\\]]/g, (c) => `\\${c}`);
}

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/** Cuts `text` to at most `maxBytes` UTF-8 bytes without splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (byteLength(text) <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = byteLength(char);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/** The longest escaped PARAM-VALUE prefix of `text` within `maxBytes`; never splits an escape. */
function escapedPrefix(text: string, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const char of text) {
    const piece = paramValue(char);
    const size = byteLength(piece);
    if (bytes + size > maxBytes) break;
    out += piece;
    bytes += size;
  }
  return out;
}

function severityOf(event: ToolCallEvent): number {
  if (event.decision === 'deny') return SEVERITY.warning;
  return event.outcome === 'ok' ? SEVERITY.info : SEVERITY.notice;
}

/** Short human-readable line; the structured data carries every field. */
function summary(event: ToolCallEvent): string {
  const who = event.username === '' ? 'unauthenticated caller' : event.username;
  const target = `${event.instanceSlug ?? '?'}/${event.toolName ?? '?'}`;
  const from = event.sourceIp ? ` from ${event.sourceIp}` : '';
  const result =
    event.decision === 'deny'
      ? `denied (${event.denyReason ?? 'unknown'})`
      : `${event.outcome}${event.durationMs === null ? '' : ` in ${event.durationMs} ms`}`;
  return clean(`tools/call ${target} by ${who}${from}: ${result}`);
}

/**
 * One tool call as an RFC 5424 message: `<PRI>1 TIMESTAMP HOST APP PROCID tool_call [mcp@32473
 * …] summary`. Every audit field is a structured data parameter (absent when `null`), so Graylog
 * and other receivers that parse RFC 5424 get them as separate fields. Severity: `warning` for a
 * denied call, `notice` for an allowed call that did not succeed, `info` otherwise. The arguments
 * (redacted, as JSON) are added when the event has them (`audit.record_tool_arguments` removes
 * them before) and cut to fit {@link SYSLOG_MAX_MESSAGE_BYTES}; the SHA-256 of the full arguments
 * is always there.
 */
export function formatToolCallSyslog(event: ToolCallEvent, options: SyslogFormatOptions): string {
  const maxBytes = options.maxBytes ?? SYSLOG_MAX_MESSAGE_BYTES;
  const pri = SYSLOG_FACILITIES[options.facility] * 8 + severityOf(event);
  const header = [
    `<${pri}>1`,
    (options.timestamp ?? new Date()).toISOString(),
    headerField(options.hostname, 255),
    headerField(options.appName, 48),
    headerField(String(options.procId ?? process.pid), 128),
    SYSLOG_TOOL_CALL_MSGID,
  ].join(' ');

  const params: [string, string | number | null][] = [
    ['requestId', event.requestId],
    ['decision', event.decision],
    ['denyReason', event.denyReason],
    ['outcome', event.outcome],
    ['user', event.username === '' ? null : event.username],
    ['userId', event.userId],
    ['tokenId', event.tokenId],
    ['sourceIp', event.sourceIp],
    ['client', event.clientName],
    ['instance', event.instanceSlug],
    ['instanceId', event.instanceId],
    ['instanceOwnerId', event.instanceId === null ? null : event.instanceOwnerId],
    ['tool', event.toolName],
    ['risk', event.risk],
    ['matchedGrantIds', event.matchedGrantIds.length > 0 ? event.matchedGrantIds.join(',') : null],
    ['upstreamStatus', event.upstreamStatus],
    ['durationMs', event.durationMs],
    ['resultBytes', event.resultBytes],
    ['argsSha256', event.argsSha256 ? event.argsSha256.toString('hex') : null],
  ];
  const fields = params
    .filter((entry): entry is [string, string | number] => entry[1] !== null)
    .map(([name, value]) => `${name}="${paramValue(String(value))}"`);

  const msg = summary(event);
  const build = (extra: string[]) =>
    `${header} [${SYSLOG_SD_ID} ${[...fields, ...extra].join(' ')}] ${msg}`;
  let line = build([]);

  if (event.argsRedacted !== undefined && event.argsRedacted !== null) {
    let json: string;
    try {
      // Callers redact already; this is the last line of defence, as for the database.
      json = JSON.stringify(redact(event.argsRedacted)) ?? 'null';
    } catch {
      json = '"[unserializable]"';
    }
    const full = build([`args="${paramValue(json)}"`]);
    if (byteLength(full) <= maxBytes) {
      line = full;
    } else {
      const marker = ' argsTruncated="true"';
      const room = maxBytes - byteLength(build([`args=""`])) - byteLength(marker);
      line = build([`args="${escapedPrefix(json, room)}"`, 'argsTruncated="true"']);
    }
  }
  // Without arguments a message is far below the limit; this only guards odd inputs.
  return byteLength(line) <= maxBytes ? line : truncateUtf8(line, maxBytes);
}

export interface SyslogLogger {
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface UdpSyslogSenderOptions {
  host: string;
  port: number;
  logger?: SyslogLogger;
  /** How long a resolved address is reused, in milliseconds. Default 60 000. */
  dnsTtlMs?: number;
  /** At most one warning per this many milliseconds. Default 60 000. */
  warnIntervalMs?: number;
  now?: () => number;
}

/**
 * Sends datagrams to one syslog receiver. Fire and forget: `send` never throws and never waits,
 * so a slow or missing log server cannot hold up a tool call. A host name is resolved at most once
 * per `dnsTtlMs`; the sockets are unref'd and do not keep the process alive. Failures are counted
 * and reported through `logger.warn`, at most once per `warnIntervalMs`.
 */
export class UdpSyslogSender {
  readonly #host: string;
  readonly #port: number;
  readonly #logger: SyslogLogger | undefined;
  readonly #dnsTtlMs: number;
  readonly #warnIntervalMs: number;
  readonly #now: () => number;
  readonly #sockets = new Map<4 | 6, Socket>();
  #resolved: { address: string; family: 4 | 6; expiresAt: number } | null = null;
  #resolving: Promise<{ address: string; family: 4 | 6 }> | null = null;
  #lastWarnAt = -Infinity;
  #sent = 0;
  #failed = 0;
  #closed = false;

  constructor(options: UdpSyslogSenderOptions) {
    this.#host = options.host;
    this.#port = options.port;
    this.#logger = options.logger;
    this.#dnsTtlMs = options.dnsTtlMs ?? 60_000;
    this.#warnIntervalMs = options.warnIntervalMs ?? 60_000;
    this.#now = options.now ?? Date.now;
  }

  /** Datagrams handed to the operating system since start. */
  get sent(): number {
    return this.#sent;
  }

  /** Datagrams that could not be sent (resolution or socket error) since start. */
  get failed(): number {
    return this.#failed;
  }

  send(message: string): void {
    if (this.#closed) return;
    void this.#send(Buffer.from(message, 'utf8')).catch((error: unknown) => this.#fail(error));
  }

  /** Closes the sockets; later `send` calls are dropped. */
  close(): void {
    this.#closed = true;
    for (const socket of this.#sockets.values()) {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    }
    this.#sockets.clear();
  }

  async #send(data: Buffer): Promise<void> {
    const target = await this.#target();
    if (this.#closed) return;
    const socket = this.#socket(target.family);
    await new Promise<void>((resolve, reject) => {
      socket.send(data, this.#port, target.address, (error) => (error ? reject(error) : resolve()));
    });
    this.#sent++;
  }

  async #target(): Promise<{ address: string; family: 4 | 6 }> {
    const literal = isIP(this.#host);
    if (literal === 4 || literal === 6) return { address: this.#host, family: literal };
    if (this.#resolved && this.#resolved.expiresAt > this.#now()) return this.#resolved;
    // One lookup at a time; concurrent sends wait for it.
    this.#resolving ??= lookup(this.#host)
      .then(({ address, family }) => {
        const resolved = { address, family: family === 6 ? (6 as const) : (4 as const) };
        this.#resolved = { ...resolved, expiresAt: this.#now() + this.#dnsTtlMs };
        return resolved;
      })
      .finally(() => {
        this.#resolving = null;
      });
    return this.#resolving;
  }

  #socket(family: 4 | 6): Socket {
    let socket = this.#sockets.get(family);
    if (!socket) {
      const created = createSocket(family === 6 ? 'udp6' : 'udp4');
      // An unhandled 'error' event would end the process.
      created.on('error', (error) => {
        this.#fail(error);
        if (this.#sockets.get(family) === created) this.#sockets.delete(family);
        try {
          created.close();
        } catch {
          // Already closed.
        }
      });
      created.unref();
      this.#sockets.set(family, created);
      socket = created;
    }
    return socket;
  }

  #fail(error: unknown): void {
    this.#failed++;
    const now = this.#now();
    if (now - this.#lastWarnAt < this.#warnIntervalMs) return;
    this.#lastWarnAt = now;
    try {
      const { code } = (error ?? {}) as { code?: unknown };
      this.#logger?.warn('syslog send failed', {
        host: this.#host,
        port: this.#port,
        error: error instanceof Error ? error.name : typeof error,
        ...(typeof code === 'string' && { code }),
        failed: this.#failed,
      });
    } catch {
      // A broken logger must not break the caller.
    }
  }
}

/** Where formatted messages go; {@link UdpSyslogSender} in production. */
export interface SyslogTransport {
  send(message: string): void;
}

/**
 * Wraps the audit sink and mirrors every tool call (allowed or denied, any connector type) to a
 * syslog receiver before the database row is written. The mirror never throws and never waits;
 * the database stays the record of truth. Admin events are not mirrored: they are written inside
 * the caller's transaction, which may still roll back.
 */
export class SyslogMirrorAuditSink implements AuditSink {
  readonly #inner: AuditSink;
  readonly #transport: SyslogTransport;
  readonly #format: Omit<SyslogFormatOptions, 'timestamp'>;

  constructor(
    inner: AuditSink,
    transport: SyslogTransport,
    format: Omit<SyslogFormatOptions, 'timestamp'>,
  ) {
    this.#inner = inner;
    this.#transport = transport;
    this.#format = format;
  }

  async recordToolCall(event: ToolCallEvent): Promise<void> {
    try {
      this.#transport.send(formatToolCallSyslog(event, this.#format));
    } catch {
      // The log server is a copy; the gateway must not fail on it.
    }
    await this.#inner.recordToolCall(event);
  }

  recordAdminEvent(event: AdminEvent, tx?: AuditExecutor): Promise<void> {
    return this.#inner.recordAdminEvent(event, tx);
  }
}
