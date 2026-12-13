import { isTlsErrorCode } from '@zorma/connector-sdk';
import { EmailError, isEmailError } from './errors.ts';
import type { EmailErrorCode, EmailErrorOptions, EmailProtocol } from './errors.ts';

/**
 * Converts what imapflow, nodemailer and node throw into `EmailError`s. Raw library messages are
 * never forwarded: messages are built here, and the only server-supplied text in them passes
 * {@link serverText} (first line, no control characters, ≤ 300 characters, secrets removed).
 */

/** Secrets that must never appear in an error: the password and the encodings both libraries use. */
export interface Secrets {
  username: string;
  password: string;
}

/** Every form in which the password could be echoed: plain, base64, SASL PLAIN with and without authzid. */
function secretForms(secrets: Secrets | undefined): string[] {
  if (!secrets?.password) return [];
  const { username, password } = secrets;
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const forms = [
    password,
    b64(password),
    `${username}\0${password}`,
    b64(`\0${username}\0${password}`),
    b64(`${username}\0${username}\0${password}`),
    // base64 without padding, as some servers echo it
    b64(password).replace(/=+$/, ''),
    b64(`\0${username}\0${password}`).replace(/=+$/, ''),
    JSON.stringify(password).slice(1, -1),
  ];
  return [...new Set(forms)].filter((f) => f.length >= 3).sort((a, b) => b.length - a.length);
}

/** Replaces every form of the password with `***`. */
export function scrubSecrets(text: string, secrets: Secrets | undefined): string {
  let out = text;
  for (const form of secretForms(secrets)) out = out.split(form).join('***');
  return out;
}

// C0/C1 controls, bidi controls and zero-width characters.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** Server-supplied text for an error message: first line, no control characters, ≤ 300 chars. */
export function serverText(value: unknown, secrets?: Secrets): string {
  if (typeof value !== 'string') return '';
  const firstLine = value.split(/\r?\n/)[0] ?? '';
  // Scrubbed again after the invisible characters are gone: they could split a secret in two.
  const cleaned = scrubSecrets(
    scrubSecrets(firstLine, secrets).replace(UNSAFE, ''),
    secrets,
  ).trim();
  return cleaned.length > 300 ? `${cleaned.slice(0, 299)}…` : cleaned;
}

/** Returns a copy of `err` with every secret form removed from message and details. */
export function scrubError(err: EmailError, secrets: Secrets | undefined): EmailError {
  if (!secrets?.password) return err;
  const message = scrubSecrets(err.message, secrets);
  const detailsJson = err.details ? JSON.stringify(err.details) : undefined;
  const scrubbedDetails = detailsJson ? scrubSecrets(detailsJson, secrets) : undefined;
  if (message === err.message && scrubbedDetails === detailsJson) return err;
  const copy = new EmailError(err.code, message, {
    retryable: err.retryable,
    status: err.status,
    details: scrubbedDetails ? (JSON.parse(scrubbedDetails) as Record<string, unknown>) : undefined,
    certificate: err.certificate,
    protocol: err.protocol,
  });
  return copy;
}

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'EADDRNOTAVAIL',
  'ENETDOWN',
  'EHOSTDOWN',
]);

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ETIMEOUT',
  'CONNECT_TIMEOUT',
  'GREETING_TIMEOUT',
  'UPGRADE_TIMEOUT',
  'SOCKET_TIMEOUT',
  'LockTimeout',
]);

const CLOSED_CODES = new Set([
  'NoConnection',
  'EConnectionClosed',
  'ClosedAfterConnectText',
  'ClosedAfterConnectTLS',
  'StateLogout',
  'ECONNECTION',
  'ESOCKET',
]);

const LIMIT_CODES = new Set([
  'LineTooLarge',
  'LiteralTooLarge',
  'ResponseTooLarge',
  'TooManyTokens',
  'BodyStructureTooLarge',
  'TooManyResponses',
  'DownloadOverflow',
  'MAX_IMAP_NESTING_REACHED',
]);

interface LibraryError {
  code?: unknown;
  originalCode?: unknown;
  errno?: unknown;
  syscall?: unknown;
  timeoutType?: unknown;
  responseStatus?: unknown;
  responseText?: unknown;
  serverResponseCode?: unknown;
  response?: unknown;
  responseCode?: unknown;
  command?: unknown;
  authenticationFailed?: unknown;
  tlsFailed?: unknown;
  mailboxMissing?: unknown;
  reason?: unknown;
  rejected?: unknown;
  rejectedErrors?: unknown;
  cause?: unknown;
  _err?: unknown;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** All `code`-like values on the error and its causes (nodemailer keeps the node code as `originalCode`). */
function codesOf(err: unknown): string[] {
  const out: string[] = [];
  let e: unknown = err;
  for (let depth = 0; e && typeof e === 'object' && depth < 6; depth++) {
    const le = e as LibraryError;
    for (const v of [le.code, le.originalCode, le.timeoutType]) {
      const s = str(v);
      if (s) out.push(s);
    }
    e = le.cause ?? le._err;
  }
  return out;
}

const NAME: Record<EmailProtocol, string> = { imap: 'IMAP server', smtp: 'SMTP server' };

export interface ClassifyContext {
  secrets?: Secrets;
  /** Folder the command ran on, for `not_found` messages. */
  folder?: string;
}

function make(
  code: EmailErrorCode,
  message: string,
  protocol: EmailProtocol,
  options: Omit<EmailErrorOptions, 'protocol'> = {},
): EmailError {
  return new EmailError(code, message, { ...options, protocol });
}

/** Network, timeout and TLS failures common to both protocols, or undefined. */
function transportError(err: unknown, protocol: EmailProtocol): EmailError | undefined {
  const codes = codesOf(err);
  const name = NAME[protocol];
  const net = codes.find((c) => NETWORK_CODES.has(c));
  const tls = codes.find((c) => isTlsErrorCode(c));
  if (tls) {
    return make(
      'tls_error',
      `The TLS handshake with the ${name} failed (${tls}). An administrator has to check the instance TLS settings and the port.`,
      protocol,
      { details: { reason: tls } },
    );
  }
  const timeout = codes.find((c) => TIMEOUT_CODES.has(c));
  if (timeout) {
    return make('timeout', `The ${name} did not answer in time (${timeout}).`, protocol, {
      retryable: true,
    });
  }
  if (net) {
    return make('unavailable', `Could not reach the ${name} (${net}).`, protocol, {
      retryable: true,
    });
  }
  return undefined;
}

const AUTH_MESSAGE = (protocol: EmailProtocol) =>
  `The ${NAME[protocol]} rejected the username or password. An administrator has to check the instance credentials.`;

/** IMAP response code (`[NONEXISTENT]` …) of a failed command. */
function imapResponseCode(e: LibraryError): string | undefined {
  const code = str(e.serverResponseCode);
  if (code) return code.toUpperCase();
  for (const t of [e.responseText, e.response]) {
    const m = typeof t === 'string' ? /^\s*\[([A-Za-z-]+)/.exec(t) : null;
    if (m) return m[1]!.toUpperCase();
  }
  return undefined;
}

/** Maps anything thrown by imapflow (or the IMAP transport) to an `EmailError`. */
export function classifyImapError(err: unknown, context: ClassifyContext = {}): EmailError {
  if (isEmailError(err)) return scrubError(err, context.secrets);
  const e = (err && typeof err === 'object' ? err : {}) as LibraryError;
  const secrets = context.secrets;
  const status = str(e.responseStatus)?.toUpperCase();
  const responseCode = imapResponseCode(e);
  const text = serverText(
    e.responseText ?? (typeof e.response === 'string' ? e.response : ''),
    secrets,
  );
  const suffix = text ? `: ${text}` : '.';
  const codes = codesOf(err);

  if (
    e.authenticationFailed === true ||
    (err instanceof Error && err.name === 'AuthenticationFailure') ||
    responseCode === 'AUTHENTICATIONFAILED' ||
    responseCode === 'AUTHORIZATIONFAILED'
  ) {
    return make('unauthenticated', AUTH_MESSAGE('imap'), 'imap', {
      ...(responseCode ? { details: { response_code: responseCode } } : {}),
    });
  }
  if (e.tlsFailed === true && !codes.some((c) => NETWORK_CODES.has(c) || TIMEOUT_CODES.has(c))) {
    const injection = codes.includes('STARTTLS_INJECTION');
    return make(
      'tls_error',
      injection
        ? 'The IMAP server sent data before the STARTTLS handshake (possible attack); the connection was closed before login.'
        : 'The IMAP server did not complete STARTTLS. The connection was closed before login because the password must not be sent unencrypted. Check the port and the encryption setting.',
      'imap',
    );
  }
  const transport = transportError(err, 'imap');
  if (transport) return transport;

  if (codes.some((c) => LIMIT_CODES.has(c))) {
    return make(
      'too_large',
      "The IMAP server answer exceeded the connector's size limits.",
      'imap',
    );
  }
  if (codes.includes('NotFound') || e.mailboxMissing === true) {
    return make(
      'not_found',
      `Folder not found${context.folder ? `: ${context.folder}` : ''}.`,
      'imap',
    );
  }
  if (
    codes.some((c) =>
      /^Invalid(String|Token|Text)Value$|^InvalidSearchQuery$|^InvalidSequenceSet$/.test(c),
    )
  ) {
    return make(
      'invalid_argument',
      'The request contains a value that cannot be sent to the IMAP server.',
      'imap',
    );
  }

  if (status === 'NO' || status === 'BAD') {
    const details = { ...(responseCode ? { response_code: responseCode } : {}), status };
    switch (responseCode) {
      case 'NONEXISTENT':
      case 'TRYCREATE':
        return make(
          'not_found',
          `The IMAP server reports that it does not exist${suffix}`,
          'imap',
          { details },
        );
      case 'ALREADYEXISTS':
        return make('conflict', `It already exists on the IMAP server${suffix}`, 'imap', {
          details,
        });
      case 'NOPERM':
      case 'READ-ONLY':
        return make('permission_denied', `The IMAP server denied the operation${suffix}`, 'imap', {
          details,
        });
      case 'OVERQUOTA':
        return make('quota_exceeded', `The mailbox is over its quota${suffix}`, 'imap', {
          details,
        });
      case 'UNAVAILABLE':
      case 'INUSE':
      case 'SERVERBUG':
        return make(
          'unavailable',
          `The IMAP server is temporarily unable to do this${suffix}`,
          'imap',
          {
            details,
            retryable: true,
          },
        );
      case 'CANNOT':
      case 'LIMIT':
        return make('failed_precondition', `The IMAP server cannot do this${suffix}`, 'imap', {
          details,
        });
      default:
        break;
    }
    if (
      /no such (mailbox|folder)|mailbox (does not|doesn't) exist|unknown mailbox|not found/i.test(
        text,
      )
    ) {
      return make('not_found', `The IMAP server reports that it does not exist${suffix}`, 'imap', {
        details,
      });
    }
    if (/already exists/i.test(text)) {
      return make('conflict', `It already exists on the IMAP server${suffix}`, 'imap', { details });
    }
    if (/read[- ]only|permission denied/i.test(text)) {
      return make('permission_denied', `The IMAP server denied the operation${suffix}`, 'imap', {
        details,
      });
    }
    return make(
      'upstream_error',
      `The IMAP server refused the command (${status})${suffix}`,
      'imap',
      {
        details,
      },
    );
  }
  if (status === 'BYE' || codes.some((c) => CLOSED_CODES.has(c))) {
    const reason = serverText(e.reason, secrets);
    return make(
      'unavailable',
      `The connection to the IMAP server was closed${reason ? `: ${reason}` : '.'}`,
      'imap',
      { retryable: true },
    );
  }
  const code = codes.find((c) => /^[A-Za-z_]{2,40}$/.test(c));
  return make('upstream_error', `Unexpected IMAP failure${code ? ` (${code})` : ''}.`, 'imap');
}

export interface SmtpClassifyContext extends ClassifyContext {
  /**
   * The message data was (at least partly) written: a lost connection or timeout now leaves the
   * outcome unknown.
   */
  dataSent?: boolean;
}

function enhancedStatus(text: string): string | undefined {
  return /^\d{3}[ -]([245]\.\d{1,3}\.\d{1,3})\b/.exec(text)?.[1];
}

/** Maps anything thrown by nodemailer's `SMTPConnection` (or the TLS layer) to an `EmailError`. */
export function classifySmtpError(err: unknown, context: SmtpClassifyContext = {}): EmailError {
  if (isEmailError(err)) return scrubError(err, context.secrets);
  const e = (err && typeof err === 'object' ? err : {}) as LibraryError;
  const secrets = context.secrets;
  const code = str(e.code);
  const command = str(e.command)?.toUpperCase() ?? '';
  const rawResponse = typeof e.response === 'string' ? e.response : '';
  const replyCode = typeof e.responseCode === 'number' ? e.responseCode : undefined;
  const enhanced = enhancedStatus(rawResponse);
  const text = serverText(rawResponse, secrets);
  const suffix = text ? `: ${text}` : '.';
  const codes = codesOf(err);
  const statusOpt = replyCode !== undefined ? { status: replyCode } : {};
  const details = {
    ...(replyCode !== undefined ? { reply_code: replyCode } : {}),
    ...(enhanced ? { enhanced_status: enhanced } : {}),
    ...(command ? { command: command.startsWith('AUTH') ? 'AUTH' : command } : {}),
  };

  const lostOrTimedOut =
    replyCode === undefined &&
    codes.some((c) => NETWORK_CODES.has(c) || TIMEOUT_CODES.has(c) || CLOSED_CODES.has(c));
  if (context.dataSent && lostOrTimedOut) {
    return make(
      'delivery_uncertain',
      'The connection to the SMTP server was lost after the message was transmitted; it is unknown whether it was accepted. Check the Sent folder or ask the recipient before sending it again.',
      'smtp',
    );
  }

  if (code === 'EAUTH' || command.startsWith('AUTH')) {
    if (replyCode === undefined) {
      return make('internal', 'The SMTP login could not be attempted.', 'smtp', { details });
    }
    if (replyCode >= 400 && replyCode < 500) {
      return make(
        'unavailable',
        `The SMTP server is temporarily unable to log in (${replyCode})${suffix}`,
        'smtp',
        {
          ...statusOpt,
          details,
          retryable: true,
        },
      );
    }
    return make('unauthenticated', AUTH_MESSAGE('smtp'), 'smtp', { ...statusOpt, details });
  }
  if (code === 'ETLS' || command === 'STARTTLS') {
    const transport = transportError(err, 'smtp');
    if (transport?.code === 'tls_error') return transport;
    return make(
      'tls_error',
      'The SMTP server did not complete STARTTLS. The connection was closed before login because the password must not be sent unencrypted. Check the port and the encryption setting.',
      'smtp',
      { ...statusOpt, details },
    );
  }
  if (replyCode === undefined) {
    if (
      code === 'EMESSAGE' &&
      /size larger than allowed/i.test(err instanceof Error ? err.message : '')
    ) {
      return make('too_large', 'The message is larger than the SMTP server accepts.', 'smtp');
    }
    const transport = transportError(err, 'smtp');
    if (transport) return transport;
    if (codes.some((c) => CLOSED_CODES.has(c))) {
      return make('unavailable', 'The connection to the SMTP server was closed.', 'smtp', {
        retryable: true,
      });
    }
    return make('upstream_error', `Unexpected SMTP failure${code ? ` (${code})` : ''}.`, 'smtp');
  }

  if (replyCode >= 400 && replyCode < 500) {
    return make(
      'unavailable',
      `The SMTP server is temporarily unable to accept this (${replyCode})${suffix}`,
      'smtp',
      {
        ...statusOpt,
        details,
        retryable: true,
      },
    );
  }
  if (
    enhanced === '5.3.4' ||
    (replyCode === 552 && /size|too (large|big)|exceed/i.test(text) && !/quota|full/i.test(text))
  ) {
    return make(
      'too_large',
      `The SMTP server refused the message as too large (${replyCode})${suffix}`,
      'smtp',
      {
        ...statusOpt,
        details,
      },
    );
  }
  if (enhanced === '5.2.2' || replyCode === 552) {
    return make(
      'quota_exceeded',
      `The SMTP server reports a full mailbox or exceeded quota (${replyCode})${suffix}`,
      'smtp',
      {
        ...statusOpt,
        details,
      },
    );
  }
  if (
    command.startsWith('RCPT') &&
    (replyCode === 550 || replyCode === 551 || replyCode === 553 || enhanced?.startsWith('5.1.'))
  ) {
    const rejected = Array.isArray(e.rejected)
      ? e.rejected.filter((r): r is string => typeof r === 'string')
      : [];
    return make(
      'recipient_rejected',
      `The SMTP server rejected the recipient${rejected.length > 1 ? 's' : ''} (${replyCode})${suffix}`,
      'smtp',
      {
        ...statusOpt,
        details: { ...details, rejected },
      },
    );
  }
  if (replyCode === 554 || enhanced?.startsWith('5.7.')) {
    return make(
      'permission_denied',
      `The SMTP server refused the message by policy (${replyCode})${suffix}`,
      'smtp',
      {
        ...statusOpt,
        details,
      },
    );
  }
  return make(
    'upstream_error',
    `The SMTP server refused the command (${replyCode})${suffix}`,
    'smtp',
    {
      ...statusOpt,
      details,
    },
  );
}
