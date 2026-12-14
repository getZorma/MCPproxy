import type { SecretBox } from '@zorma/auth';
import type {
  HostResolver,
  UpstreamAccessTokenSource,
  UpstreamTokenBinding,
} from '@zorma/connector-sdk';
import type { Database, OauthClientSource } from '@zorma/db';
import type { InstanceId, Result, UserId } from '@zorma/shared';
import type { Actor } from '../actor.ts';
import type { AuditSink } from '../audit.ts';
import type { UserInstanceAction, UserInstanceSettings } from '../instances/internal.ts';
import type { InstanceError } from '../instances/types.ts';

export type UpstreamOAuthState = 'not_authorized' | 'authorized' | 'reauthorization_required';

/** The upstream OAuth state of one instance, as the dashboard shows it. Never token material. */
export interface UpstreamOAuthStatusDto {
  status: UpstreamOAuthState;
  /** Authorization server of the stored authorization; null before the first one. */
  issuer: string | null;
  /** Scope the authorization server granted (or that was requested, if it did not say). */
  scope: string | null;
  clientId: string | null;
  /** `configured`: the client id of the instance settings; `registered`: dynamic registration. */
  clientSource: OauthClientSource | null;
  authorizedAt: Date | null;
  /** Null when nobody authorized yet, or the account that did is gone. */
  authorizedBy: { id: UserId; username: string } | null;
  /** Expiry of the current access token; null when unknown or none is stored. */
  accessExpiresAt: Date | null;
  lastRefreshAt: Date | null;
  /** Short, safe description of the last failure (refresh refused, server unreachable, …). */
  lastError: string | null;
  hasRefreshToken: boolean;
}

/** Query parameters of the redirect back from the authorization server (all untrusted). */
export interface UpstreamOAuthCallbackInput {
  state?: string | null | undefined;
  code?: string | null | undefined;
  error?: string | null | undefined;
  iss?: string | null | undefined;
}

/**
 * Outcome of a callback whose authorization request belonged to the caller and to an instance
 * the caller may manage. `slug` and `owned` (user-owned instance) let the caller build the link
 * back to the instance. `failed` carries a safe `message`; nothing was stored.
 */
export interface UpstreamOAuthCompletion {
  slug: string;
  owned: boolean;
  outcome: 'authorized' | 'denied' | 'failed';
  message?: string;
}

export interface UpstreamOAuthServiceDeps {
  db: Database;
  secretBox: SecretBox;
  audit: AuditSink;
  /**
   * `PUBLIC_BASE_URL` (origin, no trailing slash): the redirect URI is
   * `<publicBaseUrl>/oauth/upstream/callback`, never derived from request headers.
   */
  publicBaseUrl: string;
  /** Same as for the instance services: decides the target-address policy of user-owned instances. */
  userInstanceSettings?: () => Promise<UserInstanceSettings>;
  /** Same as for the instance services; `begin` counts as a `connection_test` for user-owned instances. */
  userRateLimit?: (userId: UserId, action: UserInstanceAction) => Promise<boolean>;
  /** Replaces the system resolver of the address guard; for tests. */
  resolveHost?: HostResolver;
  /** Per outbound request (default 10 s). */
  requestTimeoutMs?: number;
  /** `client_name` of a dynamic client registration. */
  clientName?: string;
  /** Clock; for tests. */
  now?: () => Date;
}

export interface UpstreamOAuthService {
  /** OAuth state of an instance the actor may manage; `validation_failed` for a non-OAuth instance. */
  getStatus(
    actor: Actor,
    instanceIdOrSlug: string,
  ): Promise<Result<UpstreamOAuthStatusDto, InstanceError>>;
  /**
   * Starts an authorization: discovery (and dynamic client registration), a pending request bound
   * to the actor and the instance revision, and the URL to send the browser to. Needs
   * `reauthenticated`.
   */
  begin(
    actor: Actor,
    instanceIdOrSlug: string,
    input: { reauthenticated: boolean },
  ): Promise<Result<{ authorizationUrl: string }, InstanceError>>;
  /**
   * Finishes an authorization from the callback parameters. `Result.err` (always the same
   * `not_found`) when the request is unknown or not the actor's, or the instance is gone or not
   * the actor's to manage; otherwise an {@link UpstreamOAuthCompletion}.
   */
  complete(
    actor: Actor,
    input: UpstreamOAuthCallbackInput,
  ): Promise<Result<UpstreamOAuthCompletion, InstanceError>>;
  /** Removes the stored authorization (best-effort revocation upstream). No re-authentication needed. */
  disconnect(
    actor: Actor,
    instanceIdOrSlug: string,
  ): Promise<Result<{ disconnected: boolean }, InstanceError>>;
  /**
   * Access tokens of one instance for the gateway and for connection tests (no actor).
   *
   * `binding.baseUrl`: the base URL of the instance configuration the caller's client was built
   * from. The authorization records the base URL it was completed for; when both are known and
   * differ, the source throws `UpstreamAuthorizationRequiredError('not_authorized')` and hands
   * out (and refreshes) nothing, so a client still running under an old revision can never send
   * the token issued for the new server to the old one.
   */
  tokenSource(instanceId: InstanceId, binding?: UpstreamTokenBinding): UpstreamAccessTokenSource;
  /** Deletes expired and consumed authorization requests; for a periodic job. */
  purgeExpiredFlows(): Promise<number>;
}
