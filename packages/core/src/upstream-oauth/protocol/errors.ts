/**
 * Failures of the OAuth protocol client. Messages are written here, never copied from upstream
 * responses: an authorization server is untrusted input (for a user-owned instance fully chosen
 * by the user), so nothing it sends reaches the dashboard verbatim. Network and TLS failures keep
 * the SDK's `UpstreamError`.
 */

/** OAuth error codes the gateway recognises (RFC 6749, RFC 7591, RFC 8707, RFC 7009). */
export const KNOWN_OAUTH_ERRORS = [
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'access_denied',
  'unsupported_response_type',
  'server_error',
  'temporarily_unavailable',
  'invalid_target',
  'invalid_redirect_uri',
  'invalid_client_metadata',
  'invalid_software_statement',
  'unapproved_software_statement',
  'unsupported_token_type',
] as const;

export type OAuthErrorCode = (typeof KNOWN_OAUTH_ERRORS)[number] | 'unknown_error';

const KNOWN = new Set<string>(KNOWN_OAUTH_ERRORS);

/** Maps an `error` value from an upstream response to a known code; anything else is `unknown_error`. */
export function sanitizeOAuthError(value: unknown): OAuthErrorCode {
  return typeof value === 'string' && KNOWN.has(value)
    ? (value as OAuthErrorCode)
    : 'unknown_error';
}

export type OAuthFailureKind =
  /** No usable protected resource or authorization server metadata was found. */
  | 'discovery'
  /** Metadata was found but breaks a rule (issuer mismatch, plain http endpoint, no PKCE S256). */
  | 'metadata'
  /** There is no client id and the server offers no dynamic client registration. */
  | 'no_client'
  /** Dynamic client registration failed. */
  | 'registration'
  /** The authorization server answered with an OAuth error (`oauthError`). */
  | 'oauth_error'
  /** The answer was not what the protocol requires (no access token, wrong token type, …). */
  | 'invalid_response'
  /** Temporary failure on the server side (5xx, 429, `temporarily_unavailable`). */
  | 'transient';

export class OAuthProtocolError extends Error {
  readonly kind: OAuthFailureKind;
  readonly oauthError: OAuthErrorCode | undefined;
  /** HTTP status of the answer that failed, when there was one. */
  readonly status: number | undefined;

  constructor(
    kind: OAuthFailureKind,
    message: string,
    options: { oauthError?: OAuthErrorCode; status?: number } = {},
  ) {
    super(message);
    this.name = 'OAuthProtocolError';
    this.kind = kind;
    this.oauthError = options.oauthError;
    this.status = options.status;
  }
}

export function isOAuthProtocolError(value: unknown): value is OAuthProtocolError {
  return value instanceof OAuthProtocolError;
}
