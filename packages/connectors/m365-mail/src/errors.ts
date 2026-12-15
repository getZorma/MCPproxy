import { isNotTlsErrorCode, isUpstreamError, toolFailure } from '@zorma/connector-sdk';
import type { ToolErrorPayload, ToolResult } from '@zorma/connector-sdk';

export type M365ErrorCode =
  | 'invalid_argument'
  | 'unauthenticated'
  | 'permission_denied'
  | 'mailbox_not_allowed'
  | 'mailbox_right_missing'
  | 'recipient_not_allowed'
  | 'not_found'
  | 'conflict'
  | 'unavailable'
  | 'timeout'
  | 'cancelled'
  | 'tls_error'
  | 'response_too_large'
  | 'confirmation_invalid'
  | 'upstream_error'
  | 'internal';

/** An error with a tool-facing code. Messages are safe to show; they never contain secrets. */
export class M365Error extends Error {
  readonly code: M365ErrorCode;
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: M365ErrorCode,
    message: string,
    options: { retryable?: boolean; status?: number; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'M365Error';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
    this.details = options.details;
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

function clean(message: string): string {
  return message.split('\n')[0]!.trim().slice(0, 300);
}

/** `{ error: { code, message } }` of a Graph error answer. */
export function graphErrorOf(body: unknown): { code?: string; message?: string } {
  if (body && typeof body === 'object' && 'error' in body) {
    const e = (body as { error?: unknown }).error;
    if (e && typeof e === 'object') {
      const { code, message } = e as { code?: unknown; message?: unknown };
      return {
        ...(typeof code === 'string' ? { code } : {}),
        ...(typeof message === 'string' ? { message: clean(message) } : {}),
      };
    }
  }
  return {};
}

/**
 * Maps a Graph error answer. `mailbox` names the mailbox of the request, for messages that are
 * about access to it.
 */
export function fromGraphError(
  status: number,
  body: unknown,
  ctx: { mailbox?: string; retryAfterSeconds?: number } = {},
): M365Error {
  const { code, message } = graphErrorOf(body);
  const text = message ?? `HTTP ${status}`;
  const details = code ? { graphCode: code } : undefined;
  if (status === 401) {
    return new M365Error(
      'unauthenticated',
      'Microsoft Graph rejected the access token. An administrator must check the server credentials.',
      { status, details },
    );
  }
  if (status === 403) {
    return new M365Error(
      'permission_denied',
      ctx.mailbox
        ? `The app has no access to ${ctx.mailbox} for this action: the mailbox is outside its Exchange Online scope, or the role (Application Mail.Read, Mail.ReadWrite or Mail.Send) is missing.`
        : `Microsoft Graph denied the request: ${text}`,
      { status, details },
    );
  }
  if (status === 404) {
    if (code === 'MailboxNotEnabledForRESTAPI' || code === 'MailboxNotHostedInExchangeOnline') {
      return new M365Error(
        'not_found',
        `${ctx.mailbox ?? 'The mailbox'} has no Exchange Online mailbox.`,
        { status, details },
      );
    }
    if (code === 'ResourceNotFound' && ctx.mailbox && /user|mailbox/i.test(text)) {
      return new M365Error('not_found', `${ctx.mailbox} does not exist in the tenant.`, {
        status,
        details,
      });
    }
    return new M365Error('not_found', `Not found: ${text}`, { status, details });
  }
  if (status === 409 || status === 412) {
    return new M365Error('conflict', `The item was changed in the meantime: ${text}`, {
      status,
      details,
    });
  }
  if (status === 400 || status === 413 || status === 422) {
    return new M365Error('invalid_argument', `Microsoft Graph refused the request: ${text}`, {
      status,
      details,
    });
  }
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    return new M365Error(
      'unavailable',
      `Microsoft Graph is ${status === 429 ? 'throttling requests' : 'unavailable'}${ctx.retryAfterSeconds ? `; retry after ${ctx.retryAfterSeconds} s` : ''}.`,
      {
        status,
        retryable: true,
        details: {
          ...details,
          ...(ctx.retryAfterSeconds ? { retryAfterSeconds: ctx.retryAfterSeconds } : {}),
        },
      },
    );
  }
  return new M365Error('upstream_error', `Microsoft Graph error ${status}: ${text}`, {
    status,
    details,
  });
}

/** Normalises anything thrown into an `M365Error`. */
export function toM365Error(err: unknown, upstreamName = 'Microsoft Graph'): M365Error {
  if (err instanceof M365Error) return err;
  if (isUpstreamError(err)) {
    switch (err.kind) {
      case 'timeout':
        return new M365Error('timeout', `The request to ${upstreamName} timed out.`, {
          retryable: true,
        });
      case 'aborted':
        return new M365Error('cancelled', 'The request was cancelled.');
      case 'too_large':
        return new M365Error(
          'response_too_large',
          `The answer of ${upstreamName} was too large. Narrow the request.`,
        );
      case 'tls':
      case 'pin_mismatch': {
        if (isNotTlsErrorCode(err.code)) {
          return new M365Error(
            'tls_error',
            `${upstreamName} does not speak TLS on this port (${err.code}). An administrator must check the server address.`,
          );
        }
        return new M365Error(
          'tls_error',
          `The certificate of ${upstreamName} is not trusted (${err.code ?? 'verification failed'}). An administrator must check the server's TLS settings (Microsoft uses publicly trusted certificates; "system" is the right mode).`,
        );
      }
      case 'redirect':
        return new M365Error('upstream_error', `${upstreamName} answered with a redirect.`);
      case 'invalid_url':
      case 'tls_config':
        return new M365Error('internal', `Server configuration error: ${err.message}`);
      default:
        return new M365Error(
          'unavailable',
          `Could not reach ${upstreamName}${err.code ? ` (${err.code})` : ''}.`,
          { retryable: true },
        );
    }
  }
  return new M365Error('internal', 'Unexpected error in the Microsoft 365 Mail connector.');
}

export function errorResult(err: unknown): ToolResult {
  return toolFailure(toM365Error(err).toPayload());
}
