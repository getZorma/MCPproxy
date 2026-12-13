import { noopLogger } from '@zorma/connector-sdk';
import type { Logger, ObservedCertificate } from '@zorma/connector-sdk';
import { ImapFlow } from 'imapflow';
import type { ImapFlowError, Logger as ImapLogger } from 'imapflow';
import { classifyImapError } from './classify.ts';
import type { Secrets } from './classify.ts';
import type { SecurityMode } from './config.ts';
import { EmailError } from './errors.ts';
import { IMAP_MAX_LINE_BYTES, IMAP_MAX_LITERAL_BYTES } from './limits.ts';
import { createImapTransport } from './tls.ts';
import type { TlsPolicy } from './tls.ts';

/**
 * IMAP session manager on imapflow: one lazily opened connection per client, operations run one
 * at a time in arrival order, the connection is closed after `idleCloseMs` without use and
 * reopened transparently by the next operation. A connection-level failure (network, timeout,
 * TLS, login, BYE) drops the connection so the next operation reconnects.
 *
 * Deadline and abort: every operation has an overall deadline that includes connecting. When it
 * passes or the caller's signal aborts, the connection is closed, which makes imapflow reject the
 * pending command, and the caller gets `timeout` / `cancelled`. Trade-off: the connection is
 * shared, so this also ends the IMAP session for everyone; operations still waiting in the queue
 * are not failed, they simply start on a fresh connection. A queued operation whose signal aborts
 * leaves the queue at once and never starts.
 */

export interface ImapSessionOptions {
  host: string;
  port: number;
  security: SecurityMode;
  secrets: Secrets;
  policy: TlsPolicy;
  onCertificate: (certificate: ObservedCertificate) => void;
  connectTimeoutMs: number;
  greetingTimeoutMs: number;
  /** Socket inactivity watchdog and per-operation deadline. */
  operationTimeoutMs: number;
  idleCloseMs: number;
}

export interface ImapRunOptions {
  signal?: AbortSignal;
  log?: Logger;
  /** Folder named in `not_found` messages. */
  folder?: string;
}

/** What an operation gets: the connected client and access to errors imapflow swallowed. */
export interface ImapOperation {
  readonly client: ImapFlow;
  /**
   * The `EmailError` for a command imapflow reported as `false` (COPY, MOVE, STORE, EXPUNGE,
   * SEARCH, APPEND …): imapflow logs the server's NO/BAD instead of throwing it; the session's
   * logger keeps the last logged error so it can be classified like a thrown one; without one,
   * a dead connection is reported as `unavailable`.
   */
  failure(fallback: string): EmailError;
}

interface Connection {
  client: ImapFlow;
  lastCommandError: ImapFlowError | undefined;
}

/** Errors after which the connection is not trusted any more. */
const CONNECTION_LEVEL = new Set([
  'unavailable',
  'timeout',
  'tls_error',
  'unauthenticated',
  'too_large',
]);

export class ImapSession {
  readonly #options: ImapSessionOptions;
  #connection: Connection | undefined;
  #connecting: Promise<Connection> | undefined;
  #tail: Promise<void> = Promise.resolve();
  #pending = 0;
  #idleTimer: NodeJS.Timeout | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;
  #abortController: AbortController | undefined;

  constructor(options: ImapSessionOptions) {
    this.#options = options;
  }

  /** CAPABILITY list of the current (or last) connection, upper case. */
  capabilities: string[] = [];
  /** Server ID (RFC 2971) of the current (or last) connection, when the server sent one. */
  serverInfo: { name?: string; version?: string } | undefined;
  /** Number of connections opened, for tests and diagnostics. */
  connectionsOpened = 0;

  get closed(): boolean {
    return this.#closed;
  }

  /** Runs `fn` on the connection, serialized with every other operation. */
  run<T>(
    name: string,
    fn: (op: ImapOperation) => Promise<T>,
    options: ImapRunOptions = {},
  ): Promise<T> {
    const log = options.log ?? noopLogger;
    const signal = options.signal;
    if (this.#closed) {
      return Promise.reject(
        new EmailError('failed_precondition', 'The mail client has been closed.', {
          protocol: 'imap',
        }),
      );
    }
    if (signal?.aborted) return Promise.reject(cancelled());
    this.#pending++;
    clearTimeout(this.#idleTimer);

    const previous = this.#tail;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    // The next operation waits for this one and for everything before it, even when this one
    // leaves the queue early because its signal aborted.
    this.#tail = Promise.all([previous, mine]).then(() => undefined);

    const started = Date.now();
    const result = new Promise<T>((resolve, reject) => {
      let settled = false;
      const onQueuedAbort = () => {
        if (settled) return;
        settled = true;
        reject(cancelled());
      };
      signal?.addEventListener('abort', onQueuedAbort, { once: true });
      void previous.then(async () => {
        signal?.removeEventListener('abort', onQueuedAbort);
        if (settled || this.#closed) {
          if (!settled) {
            settled = true;
            reject(
              new EmailError('failed_precondition', 'The mail client has been closed.', {
                protocol: 'imap',
              }),
            );
          }
          return;
        }
        try {
          const value = await this.#execute(fn, options);
          settled = true;
          resolve(value);
        } catch (err) {
          settled = true;
          reject(err);
        }
      });
    });

    const done = (outcome: string) => {
      log.debug('imap operation', {
        operation: name,
        protocol: 'imap',
        outcome,
        ms: Date.now() - started,
      });
      this.#pending--;
      release();
      this.#armIdle();
    };
    return result.then(
      (value) => {
        done('ok');
        return value;
      },
      (err: unknown) => {
        done(err instanceof EmailError ? err.code : 'internal');
        throw err;
      },
    );
  }

  async #execute<T>(fn: (op: ImapOperation) => Promise<T>, options: ImapRunOptions): Promise<T> {
    const signal = options.signal;
    const secrets = this.#options.secrets;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let interruptedBy: EmailError | undefined;
    let connection: Connection | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      const stop = (err: EmailError) => {
        interruptedBy = err;
        // Closing makes imapflow reject whatever is in flight, so nothing keeps running.
        this.#drop(connection?.client);
        if (this.#connecting && !connection) this.#abortConnecting();
        reject(err);
      };
      timer = setTimeout(
        () =>
          stop(
            new EmailError('timeout', 'The IMAP server did not answer in time.', {
              retryable: true,
              protocol: 'imap',
            }),
          ),
        this.#options.operationTimeoutMs,
      );
      onAbort = () => stop(cancelled());
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    interrupted.catch(() => undefined);

    try {
      const work = (async () => {
        connection = await this.#connect();
        const conn = connection;
        conn.lastCommandError = undefined;
        const op: ImapOperation = {
          client: conn.client,
          failure: (fallback) => {
            const captured = conn.lastCommandError;
            conn.lastCommandError = undefined;
            if (captured) return classifyImapError(captured, { secrets, folder: options.folder });
            if (!conn.client.usable) {
              return new EmailError('unavailable', 'The connection to the IMAP server was lost.', {
                protocol: 'imap',
                retryable: true,
              });
            }
            return new EmailError('upstream_error', fallback, { protocol: 'imap' });
          },
        };
        return fn(op);
      })();
      work.catch(() => undefined);
      return await Promise.race([work, interrupted]);
    } catch (err) {
      if (interruptedBy) throw interruptedBy;
      const mapped = classifyImapError(err, { secrets, folder: options.folder });
      if (CONNECTION_LEVEL.has(mapped.code) || (connection && !connection.client.usable)) {
        this.#drop(connection?.client);
      }
      throw mapped;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  #abortConnecting(): void {
    this.#abortController?.abort();
  }

  /** The open connection, or a new one. Concurrent callers share one attempt. */
  #connect(): Promise<Connection> {
    const current = this.#connection;
    if (current && current.client.usable) return Promise.resolve(current);
    if (current) this.#drop(current.client);
    if (this.#connecting) return this.#connecting;
    const attempt = this.#open().finally(() => {
      if (this.#connecting === attempt) this.#connecting = undefined;
    });
    this.#connecting = attempt;
    return attempt;
  }

  async #open(): Promise<Connection> {
    const o = this.#options;
    const holder: Connection = {
      client: undefined as unknown as ImapFlow,
      lastCommandError: undefined,
    };
    const capture = (entry: unknown) => {
      const err = (entry as { err?: unknown } | null)?.err as ImapFlowError | undefined;
      if (
        err &&
        typeof err === 'object' &&
        (typeof err.responseStatus === 'string' || typeof err.code === 'string')
      ) {
        holder.lastCommandError = err;
      }
    };
    // Receives imapflow's log entries; forwards nothing (entries can carry server text), only
    // keeps command failures that imapflow reports as `false` instead of throwing.
    const logger: ImapLogger = {
      trace: () => undefined,
      debug: () => undefined,
      info: () => undefined,
      warn: capture,
      error: capture,
      fatal: () => undefined,
    };
    const client = new ImapFlow({
      host: o.host,
      port: o.port,
      secure: o.security === 'tls',
      ...(o.security === 'starttls' ? { doSTARTTLS: true } : {}),
      auth: { user: o.secrets.username, pass: o.secrets.password },
      transport: createImapTransport(o.policy, o.onCertificate),
      logger,
      logRaw: false,
      emitLogs: false,
      disableAutoIdle: true,
      disableCompression: true,
      clientInfo: {
        name: 'zorma-email-connector',
        version: false,
        vendor: false,
        'support-url': false,
      },
      connectionTimeout: o.connectTimeoutMs,
      greetingTimeout: o.greetingTimeoutMs,
      socketTimeout: o.operationTimeoutMs,
      maxLineLength: IMAP_MAX_LINE_BYTES,
      maxLiteralSize: IMAP_MAX_LITERAL_BYTES,
      maxResponseSize: IMAP_MAX_LITERAL_BYTES + 2 * IMAP_MAX_LINE_BYTES,
      maxLockHoldTime: false,
    });
    holder.client = client;
    // imapflow emits 'error' once per connection after connect(); it then closes the connection.
    client.on('error', () => this.#drop(client));
    client.on('close', () => {
      if (this.#connection?.client === client) this.#connection = undefined;
    });

    const controller = new AbortController();
    this.#abortController = controller;
    const onAbort = () => client.close();
    controller.signal.addEventListener('abort', onAbort, { once: true });
    try {
      this.connectionsOpened++;
      await client.connect();
    } catch (err) {
      client.close();
      throw err;
    } finally {
      controller.signal.removeEventListener('abort', onAbort);
      if (this.#abortController === controller) this.#abortController = undefined;
    }
    if (this.#closed) {
      client.close();
      throw new EmailError('failed_precondition', 'The mail client has been closed.', {
        protocol: 'imap',
      });
    }
    this.capabilities = [...client.capabilities.keys()].map((c) => c.toUpperCase());
    const info = client.serverInfo;
    this.serverInfo = info
      ? {
          ...(typeof info.name === 'string' ? { name: info.name } : {}),
          ...(typeof info.version === 'string' ? { version: info.version } : {}),
        }
      : undefined;
    this.#connection = holder;
    return holder;
  }

  /** Forgets and closes a connection (no LOGOUT). */
  #drop(client: ImapFlow | undefined): void {
    if (!client) return;
    if (this.#connection?.client === client) this.#connection = undefined;
    try {
      client.close();
    } catch {
      // already closed
    }
  }

  #armIdle(): void {
    clearTimeout(this.#idleTimer);
    if (this.#pending > 0 || this.#closed || !this.#connection) return;
    this.#idleTimer = setTimeout(() => {
      if (this.#pending > 0) return;
      const conn = this.#connection;
      this.#connection = undefined;
      if (conn) void logout(conn.client);
    }, this.#options.idleCloseMs);
    this.#idleTimer.unref();
  }

  /** Waits for running operations, logs out and closes. Later calls fail with `failed_precondition`. */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    clearTimeout(this.#idleTimer);
    this.#closing = (async () => {
      await this.#tail;
      await this.#connecting?.catch(() => undefined);
      const conn = this.#connection;
      this.#connection = undefined;
      if (conn) await logout(conn.client);
    })();
    return this.#closing;
  }
}

/** LOGOUT with a short grace period, then close. Never rejects. */
async function logout(client: ImapFlow): Promise<void> {
  const timer = setTimeout(() => client.close(), 2_000);
  timer.unref();
  try {
    await client.logout();
  } catch {
    // the connection is going away anyway
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

function cancelled(): EmailError {
  return new EmailError('cancelled', 'The request was cancelled.', { protocol: 'imap' });
}
