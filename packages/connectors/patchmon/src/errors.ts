import { isNotTlsErrorCode, isUpstreamError, toolFailure } from '@zorma/connector-sdk';
import type { ObservedCertificate, ToolErrorPayload, ToolResult } from '@zorma/connector-sdk';

export type PatchMonErrorCode =
  | 'invalid_argument'
  | 'unauthenticated'
  | 'permission_denied'
  | 'not_found'
  | 'unavailable'
  | 'timeout'
  | 'cancelled'
  | 'tls_error'
  | 'response_too_large'
  | 'confirmation_invalid'
  | 'upstream_error'
  | 'internal';

/** An error with a tool-facing code. Messages are safe to show; they never contain secrets. */
export class PatchMonError extends Error {
  readonly code: PatchMonErrorCode;
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly certificate: ObservedCertificate | undefined;

  constructor(
    code: PatchMonErrorCode,
    message: string,
    options: {
      retryable?: boolean;
      status?: number;
      details?: Record<string, unknown>;
      certificate?: ObservedCertificate;
    } = {},
  ) {
    super(message);
    this.name = 'PatchMonError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
    this.details = options.details;
    this.certificate = options.certificate;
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

export function isPatchMonError(value: unknown): value is PatchMonError {
  return value instanceof PatchMonError;
}

/** Shortens an upstream message to one safe line. */
function clean(message: string): string {
  return message.split('\n')[0]!.trim().slice(0, 300);
}

/** `error` and `message` of a PatchMon error body (`{"error": "...", "message": "..."}`). */
function messagesOf(body: unknown): { error?: string; message?: string } {
  if (!body || typeof body !== 'object') return {};
  const b = body as { error?: unknown; message?: unknown };
  return {
    ...(typeof b.error === 'string' && b.error ? { error: clean(b.error) } : {}),
    ...(typeof b.message === 'string' && b.message ? { message: clean(b.message) } : {}),
  };
}

/** True for the 403 PatchMon sends when the API key has an IP allowlist without the caller. */
export function isIpRefusal(err: PatchMonError): boolean {
  return err.code === 'permission_denied' && err.details?.reason === 'ip_not_allowed';
}

/** Maps an HTTP error answer of the PatchMon Integration API. */
export function fromHttpError(status: number, statusText: string, body: unknown): PatchMonError {
  const { error, message } = messagesOf(body);
  const text = message ?? error ?? (clean(statusText) || `HTTP ${status}`);
  if (status === 401) {
    return new PatchMonError(
      'unauthenticated',
      `PatchMon rejected the API credentials${error ? ` (${error})` : ''}. An administrator has to check the instance credentials.`,
      { status },
    );
  }
  if (status === 403) {
    if (error === 'IP address not allowed') {
      return new PatchMonError(
        'permission_denied',
        "PatchMon refused the request because the API key's IP allowlist does not contain the gateway's address. An administrator has to add the gateway's outgoing address to the key in PatchMon.",
        { status, details: { reason: 'ip_not_allowed' } },
      );
    }
    return new PatchMonError(
      'permission_denied',
      `PatchMon denied the request: the API key lacks the permission${message ? ` (${message})` : ''}.`,
      { status, details: { reason: 'scope' } },
    );
  }
  if (status === 404) return new PatchMonError('not_found', text, { status });
  if (status === 400 || status === 422) {
    return new PatchMonError('invalid_argument', `Invalid request: ${text}`, { status });
  }
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    return new PatchMonError('unavailable', `PatchMon is unavailable: ${text}`, {
      status,
      retryable: true,
    });
  }
  return new PatchMonError('upstream_error', `PatchMon error ${status}: ${text}`, { status });
}

/** Normalises anything thrown by the client into a `PatchMonError`. */
export function toPatchMonError(err: unknown): PatchMonError {
  if (isPatchMonError(err)) return err;
  if (isUpstreamError(err)) {
    switch (err.kind) {
      case 'timeout':
        return new PatchMonError('timeout', 'The request to PatchMon timed out.', {
          retryable: true,
        });
      case 'aborted':
        return new PatchMonError('cancelled', 'The request was cancelled.');
      case 'too_large':
        return new PatchMonError(
          'response_too_large',
          'The PatchMon response was too large. Narrow the request with filters.',
        );
      case 'tls':
      case 'pin_mismatch': {
        if (isNotTlsErrorCode(err.code)) {
          return new PatchMonError(
            'tls_error',
            `PatchMon does not speak TLS on this port (${err.code}). An administrator has to check the base URL and its port.`,
          );
        }
        const cert = err.certificate;
        return new PatchMonError(
          'tls_error',
          err.kind === 'pin_mismatch'
            ? 'The PatchMon certificate does not match the pinned fingerprint. An administrator has to check the instance TLS settings.'
            : `The PatchMon certificate is not trusted (${err.code ?? 'verification failed'}). An administrator has to check the instance TLS settings.`,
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
        return new PatchMonError('internal', `Instance configuration error: ${err.message}`);
      case 'redirect':
        return new PatchMonError(
          'upstream_error',
          `${err.message}. Check that the base URL points at PatchMon itself (https, correct host and path).`,
        );
      default:
        return new PatchMonError(
          'unavailable',
          `Could not reach PatchMon${err.code ? ` (${err.code})` : ''}.`,
          { retryable: true },
        );
    }
  }
  if (err instanceof TypeError && /path parameter/.test(err.message)) {
    return new PatchMonError('invalid_argument', err.message);
  }
  return new PatchMonError('internal', 'Unexpected error in the PatchMon connector.');
}

/** Tool result for any error. */
export function errorResult(err: unknown): ToolResult {
  return toolFailure(toPatchMonError(err).toPayload());
}
