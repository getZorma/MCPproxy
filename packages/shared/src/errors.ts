/** Application error codes shared by services, actions and the gateway. */
export const ErrorCode = {
  Unauthenticated: 'unauthenticated',
  Forbidden: 'forbidden',
  NotFound: 'not_found',
  Conflict: 'conflict',
  ValidationFailed: 'validation_failed',
  RateLimited: 'rate_limited',
  MfaRequired: 'mfa_required',
  ReauthRequired: 'reauth_required',
  UpstreamError: 'upstream_error',
  UpstreamTimeout: 'upstream_timeout',
  Internal: 'internal',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export class AppError extends Error {
  readonly code: ErrorCode;
  /** Safe-to-show details (never secrets). */
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    options?: { details?: Record<string, unknown>; cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.details = options?.details;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/**
 * Why a `tools/call` was denied (stored in `audit_tool_calls.deny_reason`).
 * Listed in the order the gateway checks them.
 */
export const DenyReason = {
  TokenInvalid: 'token_invalid',
  InstanceUnavailable: 'instance_unavailable',
  TokenInstanceNotAllowed: 'token_instance_not_allowed',
  UnknownTool: 'unknown_tool',
  ToolDisabled: 'tool_disabled',
  InstanceMaxRisk: 'instance_max_risk',
  TokenMaxRisk: 'token_max_risk',
  NoGrant: 'no_grant',
  RateLimited: 'rate_limited',
} as const;

export type DenyReason = (typeof DenyReason)[keyof typeof DenyReason];
