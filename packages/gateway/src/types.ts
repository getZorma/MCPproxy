import type { Authenticator, PolicyEngine, SealedSecret, SecretBox } from '@zorma/auth';
import type { AnyConnectorDefinition, Logger, UpstreamTls } from '@zorma/connector-sdk';
import type { AuditSink } from '@zorma/core';
import type { ApiTokenId, InstanceId, Risk, UserId } from '@zorma/shared';
import type { ClientCache } from './client-cache.ts';

/**
 * What the gateway needs to know about one instance. Read once per request. Authorization state
 * (per-instance tool switches, instance `max_risk`, grants) is deliberately not part of it: the
 * `ToolPolicy` from the `PolicyEngine` is the single authority for those.
 */
export interface GatewayInstance {
  id: InstanceId;
  slug: string;
  /**
   * `instances.owner_user_id`. `null`: admin-managed, reached through grants. Set: user-owned.
   * For every caller but this user the gateway behaves exactly as if the slug did not exist
   * (same 404, same audit row), whatever the caller's role, token or grants; the owner needs no
   * grant, and every cap still applies.
   */
  ownerUserId: UserId | null;
  connectorType: string;
  enabled: boolean;
  deleted: boolean;
  /** `instances.revision`; incremented on every config or secret change (client cache key). */
  revision: number;
  /** Non-secret connector config, validated against the connector's `configSchema`. */
  config: unknown;
  /**
   * Upstream secrets sealed with AAD = `instanceSecretAad(id)` from `@zorma/core`; the plaintext
   * is the JSON object validated against the connector's `secretSchema`. `null` for deleted
   * instances.
   */
  sealedSecrets: SealedSecret | null;
  /**
   * `tls.targets = 'public'` restricts the instance's connections to public addresses (set by
   * the instance source for user-owned instances). The connector client is built with exactly
   * this object and a client built under another policy is never reused.
   */
  tls: UpstreamTls;
}

export interface InstanceSource {
  /**
   * Instance by slug, or `null` if no such slug exists. Disabled and deleted rows are returned,
   * and so are user-owned ones: the gateway applies the ownership rule.
   */
  getBySlug(slug: string): Promise<GatewayInstance | null>;
}

export interface ConnectorRegistry {
  get(type: string): AnyConnectorDefinition | undefined;
}

/** Edge helpers; the real ones derive from `PUBLIC_BASE_URL`, `MCP_ALLOWED_ORIGINS` and `TRUSTED_PROXY_HOPS`. */
export interface HttpGuards {
  /** Client IP derived from `X-Forwarded-For` and `TRUSTED_PROXY_HOPS`. */
  clientIp(req: Request): string | null;
  /** `Host` matches `PUBLIC_BASE_URL`. */
  hostAllowed(req: Request): boolean;
  /** Called only when the request carries an `Origin` header: is it in `MCP_ALLOWED_ORIGINS`? */
  originAllowed(req: Request): boolean;
}

/**
 * Rate limits. Each method consumes one unit and returns `false` once the budget is exhausted.
 * Either may be asynchronous (the auth-failure counter is DB-backed in production).
 */
export interface GatewayRateLimiter {
  /** Called after every failed authentication from `ip`. `false` → 429 instead of 401. */
  takeAuthFailure(ip: string | null): boolean | Promise<boolean>;
  /** Called for every authorized `tools/call`. `false` → denied with reason `rate_limited`. */
  takeCall(tokenId: ApiTokenId, risk: Risk): boolean | Promise<boolean>;
}

export interface GatewayConfig {
  /** Upper bound for one tool handler, in milliseconds. Default 60 000. */
  toolTimeoutMs?: number;
  /** Upper bound for the request body, in bytes. Default 1 MiB. */
  maxBodyBytes?: number;
  /** Delay before a replaced connector client is disposed, in milliseconds. Default 30 000. */
  clientDrainMs?: number;
  /** Idle time after which a cached connector client is disposed, in milliseconds. Default 15 min. */
  clientIdleMs?: number;
}

export interface GatewayDeps {
  authenticator: Authenticator;
  policyEngine: PolicyEngine;
  secretBox: SecretBox;
  audit: AuditSink;
  instances: InstanceSource;
  connectors: ConnectorRegistry;
  http: HttpGuards;
  rateLimiter?: GatewayRateLimiter;
  config?: GatewayConfig;
  log?: Logger;
  /**
   * Connector client cache. Defaults to the process-wide cache on `getRuntime()`; tests pass their
   * own so they do not share clients.
   */
  clientCache?: ClientCache;
}

export interface Gateway {
  /** Serves one `/mcp/<slug>` request. Never throws. */
  handle(req: Request, slug: string): Promise<Response>;
  /**
   * Waits up to `drainMs` (default 0) for requests and tool calls in flight, each tool call until
   * its audit row is written; then cancels the calls still running (audited as `cancelled`), gives
   * them a moment to write their audit rows, aborts the remaining exchanges and disposes cached
   * connector clients. Close the database pool only after this resolves.
   */
  close(options?: { drainMs?: number }): Promise<void>;
}
