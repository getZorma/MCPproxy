import type { ApiTokenId, InstanceId, Risk, UserId, UserRole } from '@zorma/shared';

/**
 * The authenticated caller of an MCP request, produced from a bearer token. The admin role grants
 * dashboard administration only, never MCP access; tools are authorized by grants alone.
 */
export interface Principal {
  userId: UserId;
  username: string;
  role: UserRole;
  tokenId: ApiTokenId;
  /** Per-token risk cap; `null` = no cap. */
  tokenMaxRisk: Risk | null;
  /** Per-token instance allow-list; `null` = every instance the user has grants for. */
  tokenInstanceIds: readonly InstanceId[] | null;
  /** `gateway_meta.policy_epoch` read in the same query as the token (cache key). */
  policyEpoch: number;
}

export type AuthFailure = 'invalid_token';

export interface AuthenticateContext {
  /** Client IP as derived from `TRUSTED_PROXY_HOPS`; recorded as `last_used_ip`. */
  ip: string | null;
}

/**
 * Validates a bearer token. Every failure (missing, malformed, unknown, expired, revoked, disabled
 * user) collapses to the same `invalid_token`, so callers cannot distinguish them.
 */
export interface Authenticator {
  authenticate(
    bearerToken: string,
    ctx: AuthenticateContext,
  ): Promise<{ ok: true; principal: Principal } | { ok: false; error: AuthFailure }>;
}

/** Extracts the token from an `Authorization: Bearer <token>` header value. */
export function parseBearer(header: string | null | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer[ \t]+([A-Za-z0-9._~+/-]+=*)[ \t]*$/i.exec(header);
  return match?.[1] ?? null;
}
