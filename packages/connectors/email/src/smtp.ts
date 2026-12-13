import { Readable } from 'node:stream';
import { TLSSocket } from 'node:tls';
import type { ObservedCertificate } from '@zorma/connector-sdk';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import type { SMTPConnectionEnvelope, SMTPConnectionOptions } from 'nodemailer/lib/smtp-connection';
import { classifySmtpError } from './classify.ts';
import type { Secrets } from './classify.ts';
import type { SecurityMode } from './config.ts';
import { EmailError } from './errors.ts';
import { connectPlain, connectTls } from './tls.ts';
import type { TlsPolicy } from './tls.ts';

/**
 * SMTP submission on nodemailer's low-level `SMTPConnection`: one connection per call (sending
 * is rare), explicit envelope, the message bytes exactly as given (no header rewriting; nodemailer
 * only applies SMTP dot-stuffing and CRLF normalisation on the wire).
 *
 * Certificate check before AUTH:
 * - `tls`: the socket is opened and judged by `connectTls()` first and handed to `SMTPConnection`
 *   as an already secured `connection`; the server has received nothing but the TLS handshake
 *   when the certificate is refused.
 * - `starttls`: `requireTLS: true` makes nodemailer send STARTTLS even when it is not advertised
 *   and fail the session (no plaintext fallback, `opportunisticTLS` is forced off) when the server
 *   refuses or the upgrade fails. `connect()` returns after the post-TLS EHLO; only then is the
 *   upgraded socket (`SMTPConnection._socket`, documented as public in the typings) judged by the
 *   policy, and `login()` — the only call that sends AUTH — runs only when it passed and the
 *   connection reports `secure`.
 */

export interface SmtpEndpoint {
  host: string;
  port: number;
  security: SecurityMode;
}

export interface SmtpCallOptions {
  endpoint: SmtpEndpoint;
  secrets: Secrets;
  policy: TlsPolicy;
  onCertificate: (certificate: ObservedCertificate) => void;
  /** Overall deadline for the whole dialogue. */
  timeoutMs: number;
  connectTimeoutMs: number;
  greetingTimeoutMs: number;
  signal?: AbortSignal;
}

export interface SmtpVerifyResult {
  /** `SIZE` limit in bytes when the server advertises one. */
  size_limit?: number;
  /** EHLO keywords (upper case), e.g. `PIPELINING`, `8BITMIME`, `AUTH`. */
  extensions: string[];
  /** SASL mechanisms the server offers. */
  auth_methods: string[];
}

export interface SmtpSendResult {
  accepted: string[];
  rejected: string[];
  /** Final server reply (single line, sanitised). */
  response: string;
}

export interface SmtpEnvelope {
  from: string;
  to: string[];
}

interface EhloInfo {
  extensions: string[];
  authMethods: string[];
  sizeLimit: number | undefined;
}

/** Reads the extensions out of the EHLO reply (`SMTPConnection.lastServerResponse` after connect). */
export function parseEhlo(reply: string | false | undefined): EhloInfo {
  const lines = (typeof reply === 'string' ? reply : '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\d{3}[ -]?/, '').trim())
    .filter(Boolean)
    .slice(1);
  const extensions: string[] = [];
  const authMethods: string[] = [];
  let sizeLimit: number | undefined;
  for (const line of lines) {
    const [keyword = '', ...args] = line.split(/[\s=]+/);
    const kw = keyword.toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9-]*$/.test(kw) || extensions.includes(kw)) continue;
    extensions.push(kw);
    if (kw === 'AUTH')
      authMethods.push(...args.map((a) => a.toUpperCase()).filter((a) => /^[A-Z0-9_-]+$/.test(a)));
    if (kw === 'SIZE' && args[0] && /^\d+$/.test(args[0])) {
      const n = Number(args[0]);
      if (n > 0) sizeLimit = n;
    }
  }
  return { extensions, authMethods, sizeLimit };
}

/** One SMTP dialogue with an overall deadline, abort handling and error classification. */
class SmtpSession {
  readonly #options: SmtpCallOptions;
  #conn: SMTPConnection | undefined;
  #dataSent = false;
  #fail: ((err: unknown) => void) | undefined;

  constructor(options: SmtpCallOptions) {
    this.#options = options;
  }

  /** Runs `body` with the deadline and the caller's signal; always tears the connection down. */
  async run<T>(body: (session: SmtpSession) => Promise<T>): Promise<T> {
    const o = this.#options;
    if (o.signal?.aborted)
      throw new EmailError('cancelled', 'The request was cancelled.', { protocol: 'smtp' });
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      this.#fail = reject;
      timer = setTimeout(() => {
        reject(
          this.#dataSent
            ? this.#uncertain()
            : new EmailError('timeout', 'The SMTP server did not answer in time.', {
                retryable: true,
                protocol: 'smtp',
              }),
        );
      }, o.timeoutMs);
      onAbort = () =>
        reject(
          this.#dataSent
            ? this.#uncertain()
            : new EmailError('cancelled', 'The request was cancelled.', { protocol: 'smtp' }),
        );
      o.signal?.addEventListener('abort', onAbort, { once: true });
    });
    interrupted.catch(() => undefined);
    try {
      return await Promise.race([body(this), interrupted]);
    } catch (err) {
      throw classifySmtpError(err, { secrets: o.secrets, dataSent: this.#dataSent });
    } finally {
      clearTimeout(timer);
      if (onAbort) o.signal?.removeEventListener('abort', onAbort);
      this.#closeQuietly();
    }
  }

  /** Closes the connection without its 'end'/'error' events failing the call. */
  #closeQuietly(): void {
    this.#fail = undefined;
    this.#conn?.close();
  }

  #uncertain(): EmailError {
    return classifySmtpError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), {
      dataSent: true,
    });
  }

  /** Connects, checks the certificate, logs in. Returns the EHLO information. */
  async open(): Promise<EhloInfo> {
    const o = this.#options;
    const { host, port, security } = o.endpoint;
    const base: SMTPConnectionOptions = {
      host,
      port,
      connectionTimeout: o.connectTimeoutMs,
      greetingTimeout: o.greetingTimeoutMs,
      socketTimeout: o.timeoutMs,
      socketCloseTimeout: 0,
      logger: false,
      debug: false,
      transactionLog: false,
    };
    let conn: SMTPConnection;
    if (security === 'tls') {
      const { socket, certificate } = await connectTls(o.policy, {
        host,
        port,
        protocol: 'smtp',
        timeoutMs: o.connectTimeoutMs,
        signal: o.signal,
      });
      o.onCertificate(certificate);
      conn = new SMTPConnection({ ...base, secure: true, secured: true, connection: socket });
    } else {
      // A guarded instance connects through the address guard (nodemailer would resolve the name
      // itself); everything after the greeting is nodemailer's STARTTLS as before.
      const plain = o.policy.guarded
        ? await connectPlain(o.policy, {
            host,
            port,
            protocol: 'smtp',
            timeoutMs: o.connectTimeoutMs,
            signal: o.signal,
          })
        : undefined;
      conn = new SMTPConnection({
        ...base,
        secure: false,
        requireTLS: true,
        ignoreTLS: false,
        opportunisticTLS: false,
        tls: o.policy.connectOptions(host),
        ...(plain ? { connection: plain.socket } : {}),
      });
    }
    this.#conn = conn;
    // nodemailer reports every failure as an 'error' event too; without a listener it would throw.
    conn.on('error', (err: unknown) => this.#fail?.(err));
    conn.once('end', () =>
      this.#fail?.(Object.assign(new Error('Connection closed'), { code: 'ECONNECTION' })),
    );

    await new Promise<void>((resolve, reject) => {
      conn.connect((err) => (err ? reject(err) : resolve()));
    });

    if (security === 'starttls') {
      const socket = conn._socket;
      if (!conn.secure || !(socket instanceof TLSSocket)) {
        throw new EmailError(
          'tls_error',
          'The SMTP server did not complete STARTTLS. The connection was closed before login because the password must not be sent unencrypted.',
          { protocol: 'smtp' },
        );
      }
      o.onCertificate(o.policy.verify(socket, 'smtp'));
    }
    const ehlo = parseEhlo(conn.lastServerResponse);

    await new Promise<void>((resolve, reject) => {
      conn.login({ user: o.secrets.username, pass: o.secrets.password }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
    return ehlo;
  }

  async quit(): Promise<void> {
    const conn = this.#conn;
    if (!conn) return;
    await new Promise<void>((resolve) => {
      this.#fail = undefined;
      conn.once('end', () => resolve());
      conn.quit();
    });
  }

  /**
   * Submits the message. Recipients are all-or-nothing: nodemailer goes on to DATA when at least
   * one RCPT was accepted (with PIPELINING it even sends DATA together with the RCPTs), so the
   * message is handed over as a gated stream. nodemailer starts reading it only after the server
   * answered DATA (every RCPT reply is in by then); if any recipient was refused, the connection
   * is destroyed before a single message byte is written, which aborts the transaction (RFC 5321
   * 3.3: a connection closed before the end of the data delivers nothing). The recipient
   * bookkeeping is read from `SMTPConnection._envelope` (not part of the typings); when its shape
   * is not as expected the send is refused, never sent to a subset.
   */
  async send(envelope: SmtpEnvelope, raw: Buffer): Promise<SmtpSendResult> {
    const conn = this.#conn!;
    const o = this.#options;
    return new Promise<SmtpSendResult>((resolve, reject) => {
      let released = false;
      const gate = new Readable({
        read: () => {
          if (released) return;
          released = true;
          const env = (conn as unknown as { _envelope?: Partial<SMTPConnectionEnvelope> })
            ._envelope;
          const rejected = Array.isArray(env?.rejected) ? env.rejected : undefined;
          const accepted = Array.isArray(env?.accepted) ? env.accepted : undefined;
          if (!rejected || !accepted) {
            this.#closeQuietly();
            reject(
              new EmailError(
                'internal',
                'The SMTP recipient status could not be read; nothing was sent.',
                { protocol: 'smtp' },
              ),
            );
            return;
          }
          if (rejected.length > 0) {
            const errors = Array.isArray(env?.rejectedErrors) ? env.rejectedErrors : [];
            const replyCodes = errors
              .map((e) => (e as { responseCode?: unknown }).responseCode)
              .filter((c): c is number => typeof c === 'number');
            this.#closeQuietly();
            const first = errors[0] as { response?: unknown } | undefined;
            const failure = classifySmtpError(
              Object.assign(new Error('rejected'), {
                code: 'EENVELOPE',
                command: 'RCPT TO',
                responseCode: replyCodes[0],
                response: first?.response,
                rejected,
              }),
              { secrets: o.secrets },
            );
            reject(
              new EmailError(
                'recipient_rejected',
                `The SMTP server rejected ${rejected.length} of ${rejected.length + accepted.length} recipients; the message was not sent to anyone. ${failure.message}`,
                {
                  protocol: 'smtp',
                  status: failure.status,
                  retryable: replyCodes.length > 0 && replyCodes.every((c) => c >= 400 && c < 500),
                  details: { ...failure.details, rejected, accepted },
                },
              ),
            );
            return;
          }
          this.#dataSent = true;
          gate.push(raw);
          gate.push(null);
        },
      });
      conn.send({ from: envelope.from, to: envelope.to, size: raw.length }, gate, (err, info) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({
          accepted: info.accepted,
          rejected: info.rejected,
          response: info.response
            .split(/\r?\n/)[0]!
            .replace(/[^\x20-\x7e]/g, '')
            .slice(0, 300),
        });
      });
    });
  }
}

/** Connects, checks TLS, sends EHLO and AUTH, then QUIT. Never issues MAIL FROM. */
export async function verifySmtp(options: SmtpCallOptions): Promise<SmtpVerifyResult> {
  return new SmtpSession(options).run(async (session) => {
    const ehlo = await session.open();
    await session.quit();
    return {
      ...(ehlo.sizeLimit !== undefined ? { size_limit: ehlo.sizeLimit } : {}),
      extensions: ehlo.extensions,
      auth_methods: ehlo.authMethods,
    };
  });
}

/**
 * Submits `raw` to `envelope.to` with `envelope.from` as MAIL FROM. Refuses (`too_large`) before
 * MAIL FROM when the server's SIZE limit is known and exceeded; all recipients or none.
 */
export async function sendSmtp(
  options: SmtpCallOptions,
  envelope: SmtpEnvelope,
  raw: Buffer,
): Promise<SmtpSendResult> {
  return new SmtpSession(options).run(async (session) => {
    const ehlo = await session.open();
    if (ehlo.sizeLimit !== undefined && raw.length > ehlo.sizeLimit) {
      throw new EmailError(
        'too_large',
        `The message (${raw.length} bytes) is larger than the SMTP server accepts (${ehlo.sizeLimit} bytes).`,
        { protocol: 'smtp', details: { size: raw.length, limit: ehlo.sizeLimit } },
      );
    }
    const result = await session.send(envelope, raw);
    await session.quit().catch(() => undefined);
    return result;
  });
}
