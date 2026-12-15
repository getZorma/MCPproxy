import { isNotTlsErrorCode, isUpstreamError, toolFailure } from '@zorma/connector-sdk';
import type { ObservedCertificate, ToolErrorPayload, ToolResult } from '@zorma/connector-sdk';

export type PveErrorCode =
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
export class PveError extends Error {
  readonly code: PveErrorCode;
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly details: Record<string, unknown> | undefined;
  readonly certificate: ObservedCertificate | undefined;

  constructor(
    code: PveErrorCode,
    message: string,
    options: {
      retryable?: boolean;
      status?: number;
      details?: Record<string, unknown>;
      certificate?: ObservedCertificate;
    } = {},
  ) {
    super(message);
    this.name = 'PveError';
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

export function isPveError(value: unknown): value is PveError {
  return value instanceof PveError;
}

const NOT_FOUND =
  /does not exist|no such|not found|unable to find|unknown node|hostname lookup .* failed/i;
const CONFLICT =
  /locked|already running|already exists|already used|can't lock|lock file|is running|not running|file changed by other user|detected modified configuration|got timeout/i;
const AGENT =
  /guest agent is not running|no qemu guest agent configured|agent .*not (running|enabled)/i;

/** First line of a PVE message, trimmed and length-capped. */
function clean(message: string): string {
  return message.split('\n')[0]!.trim().slice(0, 500);
}

/**
 * Maps an HTTP error answer from PVE. PVE puts the error text into the status line and, on newer
 * versions, into a `message` field; 400 answers carry per-parameter `errors`.
 */
export function fromHttpError(status: number, statusText: string, body: unknown): PveError {
  const json = (body && typeof body === 'object' ? body : {}) as {
    message?: unknown;
    errors?: unknown;
  };
  const text = clean(typeof json.message === 'string' && json.message ? json.message : statusText);
  const fields =
    json.errors && typeof json.errors === 'object'
      ? Object.fromEntries(
          Object.entries(json.errors as Record<string, unknown>).map(([k, v]) => [
            k,
            clean(String(v)),
          ]),
        )
      : undefined;

  if (status === 401) {
    return new PveError(
      'unauthenticated',
      'Proxmox VE rejected the API token. An administrator has to check the instance credentials.',
      { status },
    );
  }
  if (status === 403) {
    const m = /\(([^,()]+),\s*([^()]+)\)/.exec(text);
    return new PveError(
      'permission_denied',
      m
        ? `The API token lacks privilege ${m[2]!.trim()} on ${m[1]!.trim()}.`
        : `Permission denied by Proxmox VE: ${text || 'permission check failed'}`,
      {
        status,
        details: m ? { path: m[1]!.trim(), privilege: m[2]!.trim() } : undefined,
      },
    );
  }
  if (status === 400) {
    return new PveError(
      'invalid_argument',
      fields
        ? `Invalid parameters: ${Object.entries(fields)
            .map(([k, v]) => `${k}: ${v}`)
            .join('; ')}`
        : `Invalid request: ${text}`,
      { status, details: fields ? { fields } : undefined },
    );
  }
  if (status === 501) {
    return new PveError('unsupported', `Not supported by this Proxmox VE version: ${text}`, {
      status,
    });
  }
  if (status === 404 || NOT_FOUND.test(text)) {
    return new PveError('not_found', text || 'Not found', { status });
  }
  if (AGENT.test(text)) {
    return new PveError('failed_precondition', text, { status });
  }
  if (CONFLICT.test(text)) {
    return new PveError('conflict', text, { status, retryable: true });
  }
  if (status >= 590 && status <= 599) {
    return new PveError('unavailable', `Proxmox VE could not reach a cluster node: ${text}`, {
      status,
      retryable: true,
    });
  }
  if (status === 502 || status === 503 || status === 504) {
    return new PveError('unavailable', `Proxmox VE is unavailable: ${text}`, {
      status,
      retryable: true,
    });
  }
  return new PveError('upstream_error', `Proxmox VE error ${status}: ${text}`, { status });
}

/** Normalises anything thrown by the client into a `PveError`. */
export function toPveError(err: unknown): PveError {
  if (isPveError(err)) return err;
  if (isUpstreamError(err)) {
    switch (err.kind) {
      case 'timeout':
        return new PveError('timeout', 'The request to Proxmox VE timed out.', { retryable: true });
      case 'aborted':
        return new PveError('cancelled', 'The request was cancelled.');
      case 'too_large':
        return new PveError(
          'response_too_large',
          'The Proxmox VE response was too large. Narrow the request with filters.',
        );
      case 'tls':
      case 'pin_mismatch': {
        if (isNotTlsErrorCode(err.code)) {
          return new PveError(
            'tls_error',
            `Proxmox VE does not speak TLS on this port (${err.code}). An administrator has to check the base URL and its port.`,
          );
        }
        const cert = err.certificate;
        return new PveError(
          'tls_error',
          err.kind === 'pin_mismatch'
            ? 'The Proxmox VE certificate does not match the pinned fingerprint. An administrator has to check the instance TLS settings.'
            : `The Proxmox VE certificate is not trusted (${err.code ?? 'verification failed'}). An administrator has to check the instance TLS settings.`,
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
        return new PveError('internal', `Instance configuration error: ${err.message}`);
      case 'redirect':
        return new PveError('upstream_error', err.message);
      default:
        return new PveError(
          'unavailable',
          `Could not reach Proxmox VE${err.code ? ` (${err.code})` : ''}.`,
          { retryable: true },
        );
    }
  }
  if (err instanceof TypeError && /path parameter/.test(err.message)) {
    return new PveError('invalid_argument', err.message);
  }
  return new PveError('internal', 'Unexpected error in the Proxmox connector.');
}

/** Tool result for any error. */
export function errorResult(err: unknown): ToolResult {
  return toolFailure(toPveError(err).toPayload());
}
