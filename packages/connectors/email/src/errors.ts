import { isNotTlsErrorCode, isUpstreamError, toolFailure } from '@zorma/connector-sdk';
import type { ObservedCertificate, ToolErrorPayload, ToolResult } from '@zorma/connector-sdk';

/**
 * Tool-facing error codes. `unavailable`, `unauthenticated`, `tls_error` and `upstream_error` are
 * audited as upstream failures and `timeout` as a timeout (see `classifyFailureCode` in the SDK);
 * every other code is a tool error.
 */
export type EmailErrorCode =
  | 'invalid_argument'
  | 'unauthenticated'
  | 'permission_denied'
  | 'not_found'
  | 'conflict'
  | 'failed_precondition'
  | 'unavailable'
  | 'timeout'
  | 'cancelled'
  | 'unsupported'
  | 'tls_error'
  | 'too_large'
  | 'recipient_not_allowed'
  | 'recipient_rejected'
  | 'delivery_uncertain'
  | 'quota_exceeded'
  | 'confirmation_invalid'
  | 'upstream_error'
  | 'internal';

/** Which of the two servers an error came from. */
export type EmailProtocol = 'imap' | 'smtp';

export interface EmailErrorOptions {
  retryable?: boolean;
  /** SMTP reply code (e.g. 550) when the failure came from one. */
  status?: number;
  details?: Record<string, unknown>;
  certificate?: ObservedCertificate;
  protocol?: EmailProtocol;
}

/**
 * An error with a tool-facing code. Messages are safe to show to the model and the user: they
 * never contain the password, and server-supplied text in them is single-line and length-capped.
 */
export class EmailError extends Error {
  readonly code: EmailErrorCode;
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly certificate: ObservedCertificate | undefined;
  readonly protocol: EmailProtocol | undefined;

  constructor(code: EmailErrorCode, message: string, options: EmailErrorOptions = {}) {
    super(message);
    this.name = 'EmailError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
    this.details = options.details;
    this.certificate = options.certificate;
    this.protocol = options.protocol;
  }

  toPayload(): ToolErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
      ...(this.status !== undefined ? { upstreamStatus: this.status } : {}),
    };
  }
}

export function isEmailError(value: unknown): value is EmailError {
  return value instanceof EmailError;
}

/**
 * Normalises anything thrown into an `EmailError`. The client layer converts library errors
 * (imapflow, nodemailer, TLS) itself before they leave it (`classify.ts`); this is the last line:
 * it passes `EmailError`s through, maps the SDK's `UpstreamError` and turns everything else into
 * `internal` without echoing the original message.
 */
export function toEmailError(err: unknown): EmailError {
  if (isEmailError(err)) return err;
  if (isUpstreamError(err)) {
    switch (err.kind) {
      case 'timeout':
        return new EmailError('timeout', 'The mail server did not answer in time.', {
          retryable: true,
        });
      case 'aborted':
        return new EmailError('cancelled', 'The request was cancelled.');
      case 'too_large':
        return new EmailError('too_large', 'The mail server answer was too large.');
      case 'tls':
      case 'pin_mismatch': {
        if (isNotTlsErrorCode(err.code)) {
          return new EmailError(
            'tls_error',
            `The mail server does not speak TLS on this port (${err.code}). An administrator has to check the instance address and port.`,
          );
        }
        const cert = err.certificate;
        return new EmailError(
          'tls_error',
          err.kind === 'pin_mismatch'
            ? 'The mail server certificate does not match the pinned fingerprint. An administrator has to check the instance TLS settings.'
            : `The mail server certificate is not trusted (${err.code ?? 'verification failed'}). An administrator has to check the instance TLS settings.`,
          {
            certificate: cert,
            details: cert
              ? {
                  issuer: cert.issuer,
                  subject: cert.subject,
                  fingerprint_sha256: cert.fingerprintSha256,
                }
              : undefined,
          },
        );
      }
      case 'invalid_url':
      case 'tls_config':
        return new EmailError('internal', `Instance configuration error: ${err.message}`);
      default:
        return new EmailError(
          'unavailable',
          `Could not reach the mail server${err.code ? ` (${err.code})` : ''}.`,
          { retryable: true },
        );
    }
  }
  return new EmailError('internal', 'Unexpected error in the e-mail connector.');
}

/** Tool result for any error. */
export function errorResult(err: unknown): ToolResult {
  return toolFailure(toEmailError(err).toPayload());
}
