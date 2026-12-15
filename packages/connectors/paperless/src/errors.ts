import { isNotTlsErrorCode, isUpstreamError, toolFailure } from '@zorma/connector-sdk';
import type { ObservedCertificate, ToolErrorPayload, ToolResult } from '@zorma/connector-sdk';

export type PaperlessErrorCode =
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
  | 'response_too_large'
  | 'confirmation_required'
  | 'confirmation_invalid'
  | 'task_failed'
  | 'upstream_error'
  | 'internal';

/** An error with a tool-facing code. Messages are safe to show; they never contain secrets. */
export class PaperlessError extends Error {
  readonly code: PaperlessErrorCode;
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly certificate: ObservedCertificate | undefined;

  constructor(
    code: PaperlessErrorCode,
    message: string,
    options: {
      retryable?: boolean;
      status?: number;
      details?: Record<string, unknown>;
      certificate?: ObservedCertificate;
    } = {},
  ) {
    super(message);
    this.name = 'PaperlessError';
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

export function isPaperlessError(value: unknown): value is PaperlessError {
  return value instanceof PaperlessError;
}

/** Shortens an upstream message to one safe line. */
function clean(message: string): string {
  return message.split('\n')[0]!.trim().slice(0, 300);
}

/** Flattens a DRF validation body (`{field: [msg]}`, `[msg]` or `{detail}`) to `field → message`. */
function fieldErrors(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (key: string, value: unknown) => {
    if (typeof value === 'string') out[key] = clean(value);
    else if (Array.isArray(value)) {
      const first = value.find((v) => typeof v === 'string') as string | undefined;
      if (first) out[key] = clean(first);
      else if (value.length > 0) out[key] = clean(JSON.stringify(value));
    } else if (value && typeof value === 'object') out[key] = clean(JSON.stringify(value));
  };
  if (Array.isArray(body)) add('error', body);
  else if (body && typeof body === 'object') {
    for (const [k, v] of Object.entries(body)) add(k, v);
  }
  return out;
}

function detailOf(body: unknown): string | undefined {
  if (body && typeof body === 'object' && 'detail' in body) {
    const d = (body as { detail?: unknown }).detail;
    if (typeof d === 'string' && d) return clean(d);
  }
  return undefined;
}

/** Maps an HTTP error answer from Paperless-ngx (Django REST framework). */
export function fromHttpError(status: number, statusText: string, body: unknown): PaperlessError {
  const detail = detailOf(body);
  const text = detail ?? (clean(statusText) || `HTTP ${status}`);
  if (status === 401) {
    return new PaperlessError(
      'unauthenticated',
      'Paperless-ngx rejected the API token. An administrator has to check the instance credentials.',
      { status },
    );
  }
  if (status === 403) {
    return new PaperlessError(
      'permission_denied',
      `Paperless-ngx denied the request: the API token's user lacks the permission${detail ? ` (${detail})` : ''}.`,
      { status },
    );
  }
  if (status === 404) return new PaperlessError('not_found', text || 'Not found', { status });
  if (status === 406) {
    return new PaperlessError(
      'unsupported',
      'This Paperless-ngx version does not support the API version the connector uses (version 9). Update Paperless-ngx.',
      { status },
    );
  }
  if (status === 400 || status === 422) {
    const fields = detail ? {} : fieldErrors(body);
    const unique = Object.values(fields).some((m) => /unique|already exists/i.test(m));
    if (unique) {
      return new PaperlessError('conflict', `Already exists: ${Object.values(fields).join('; ')}`, {
        status,
        details: { fields },
      });
    }
    const entries = Object.entries(fields);
    return new PaperlessError(
      'invalid_argument',
      entries.length > 0
        ? `Invalid parameters: ${entries.map(([k, v]) => `${k}: ${v}`).join('; ')}`
        : `Invalid request: ${text}`,
      { status, details: entries.length > 0 ? { fields } : undefined },
    );
  }
  if (status === 413) {
    return new PaperlessError('invalid_argument', 'The upload is too large for this server.', {
      status,
    });
  }
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    return new PaperlessError('unavailable', `Paperless-ngx is unavailable: ${text}`, {
      status,
      retryable: true,
    });
  }
  return new PaperlessError('upstream_error', `Paperless-ngx error ${status}: ${text}`, { status });
}

/** Normalises anything thrown by the client into a `PaperlessError`. */
export function toPaperlessError(err: unknown): PaperlessError {
  if (isPaperlessError(err)) return err;
  if (isUpstreamError(err)) {
    switch (err.kind) {
      case 'timeout':
        return new PaperlessError('timeout', 'The request to Paperless-ngx timed out.', {
          retryable: true,
        });
      case 'aborted':
        return new PaperlessError('cancelled', 'The request was cancelled.');
      case 'too_large':
        return new PaperlessError(
          'response_too_large',
          'The Paperless-ngx response was too large. Narrow the request with filters.',
        );
      case 'tls':
      case 'pin_mismatch': {
        if (isNotTlsErrorCode(err.code)) {
          return new PaperlessError(
            'tls_error',
            `Paperless-ngx does not speak TLS on this port (${err.code}). An administrator has to check the base URL and its port.`,
          );
        }
        const cert = err.certificate;
        return new PaperlessError(
          'tls_error',
          err.kind === 'pin_mismatch'
            ? 'The Paperless-ngx certificate does not match the pinned fingerprint. An administrator has to check the instance TLS settings.'
            : `The Paperless-ngx certificate is not trusted (${err.code ?? 'verification failed'}). An administrator has to check the instance TLS settings.`,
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
        return new PaperlessError('internal', `Instance configuration error: ${err.message}`);
      case 'redirect':
        return new PaperlessError(
          'upstream_error',
          `${err.message}. Check that the base URL points at Paperless-ngx itself (https, correct host and path).`,
        );
      default:
        return new PaperlessError(
          'unavailable',
          `Could not reach Paperless-ngx${err.code ? ` (${err.code})` : ''}.`,
          { retryable: true },
        );
    }
  }
  if (err instanceof TypeError && /path parameter/.test(err.message)) {
    return new PaperlessError('invalid_argument', err.message);
  }
  return new PaperlessError('internal', 'Unexpected error in the Paperless-ngx connector.');
}

/** Tool result for any error. */
export function errorResult(err: unknown): ToolResult {
  return toolFailure(toPaperlessError(err).toPayload());
}
