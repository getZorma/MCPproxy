/**
 * Upstream credentials that are not part of an instance's static secrets: short-lived access
 * tokens the gateway obtains and renews by itself (OAuth 2). The connector only asks for the
 * current token; storage, refresh and the authorization flow live in `@zorma/core`.
 */

/** Why an instance has no usable upstream authorization. */
export type UpstreamAuthorizationState =
  /** Nobody has completed the authorization flow yet. */
  | 'not_authorized'
  /** The stored authorization stopped working (refresh refused, revoked, expired without a refresh token). */
  | 'reauthorization_required';

/**
 * Marks an {@link UpstreamAuthorizationRequiredError} independently of the class object. The app
 * bundler may evaluate this module more than once (the token source is built with one copy, the
 * gateway that catches the error with another), and `instanceof` is false across copies; a
 * registered symbol is the same everywhere.
 */
const AUTHORIZATION_REQUIRED = Symbol.for('zorma.upstreamAuthorizationRequired');

/**
 * Thrown by an {@link UpstreamAccessTokenSource} when it cannot hand out a token. The message is
 * safe to show and never contains token material.
 */
export class UpstreamAuthorizationRequiredError extends Error {
  readonly state: UpstreamAuthorizationState;
  readonly [AUTHORIZATION_REQUIRED] = true;

  constructor(state: UpstreamAuthorizationState, message?: string) {
    super(
      message ??
        (state === 'not_authorized'
          ? 'The server has not been authorized yet'
          : 'The authorization of this server is no longer valid; authorize it again'),
    );
    this.name = 'UpstreamAuthorizationRequiredError';
    this.state = state;
  }
}

export function isUpstreamAuthorizationRequired(
  value: unknown,
): value is UpstreamAuthorizationRequiredError {
  return (
    value instanceof Error &&
    (value as { [AUTHORIZATION_REQUIRED]?: unknown })[AUTHORIZATION_REQUIRED] === true
  );
}

/**
 * The endpoint a token source is created for: the base URL of the instance configuration the
 * client was built from. A client (or a probe) can still be running under an old revision of the
 * instance when the base URL was changed and the instance was authorized again for the new
 * server; a source bound to the old URL then hands out nothing, so the new server's token never
 * goes to the old server. Absent fields are not checked.
 */
export interface UpstreamTokenBinding {
  baseUrl?: string;
}

/** Hands out the current upstream access token of one instance. */
export interface UpstreamAccessTokenSource {
  /**
   * The access token to send upstream. Renews it first when it has expired or is about to.
   *
   * `rejected`: the token this source returned before, which the upstream has just answered with
   * `401`. The source then renews unless the stored token is already a different one (so parallel
   * requests cause one refresh, not one each).
   *
   * Throws {@link UpstreamAuthorizationRequiredError} when there is no usable authorization, and
   * an `UpstreamError` when the authorization server cannot be reached.
   */
  accessToken(options?: { signal?: AbortSignal; rejected?: string }): Promise<string>;
}

/**
 * What the builder of a connector client (gateway client cache, connection tests) can pass in
 * addition to config, secrets and TLS settings. Everything is optional: a client built without it
 * (for example the connection test before an instance exists) must still work as far as it can.
 */
export interface ClientRuntime {
  /** Present for a stored instance whose connector asks for gateway-managed access tokens. */
  accessTokens?: UpstreamAccessTokenSource;
}
