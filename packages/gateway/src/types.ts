import type { Authenticator, PolicyEngine, SealedSecret, SecretBox } from '@zorma/auth';
import type {
  AnyConnectorDefinition,
  Logger,
  UpstreamAccessTokenSource,
  UpstreamTls,
  UpstreamTokenBinding,
} from '@zorma/connector-sdk';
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
  /**
   * Called for every authorized `tools/call` of a tools connector with the tool's risk, and for
   * every `tools/call` of a passthrough instance with `read` (the gateway does not know what a
   * remote tool does, so only the general per-token budget applies, not the write budget).
   * `false` → denied with reason `rate_limited`.
   */
  takeCall(tokenId: ApiTokenId, risk: Risk): boolean | Promise<boolean>;
  /**
   * Passthrough instances only, called once for every request that is about to be forwarded (any
   * method, any content) after the access decision. `false` → `429` with `retry-after`, nothing
   * forwarded. Absent: no request budget.
   */
  takeRequest?(tokenId: ApiTokenId): boolean | Promise<boolean>;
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
  /**
   * Passthrough instances: how long the upstream may take to send its response headers, in
   * milliseconds (`504` after that). Default 120 000. Once the headers are there, the body
   * streams without any deadline or idle timeout.
   */
  passthroughHeadersTimeoutMs?: number;
  /**
   * Passthrough instances: lifetime of every exchange, in milliseconds (a `GET` event stream and
   * a `POST` that is waiting for or streaming its answer alike). A `GET` stream is ended cleanly
   * and the client reconnects (and is authenticated again); a `POST` answer is cut off and its
   * `tools/call`s are recorded as `timeout`. Default 30 min.
   */
  passthroughMaxStreamMs?: number;
  /**
   * Passthrough instances: exchanges one token may have open at the same time (requests waiting
   * for the upstream and responses still streaming, across all instances); `429` beyond that.
   * Default 32.
   */
  passthroughMaxStreamsPerToken?: number;
  /**
   * Passthrough instances: exchanges one user may have open at the same time across all their
   * tokens and instances; `429` beyond that. Default 64.
   */
  passthroughMaxStreamsPerUser?: number;
  /**
   * Passthrough instances: exchanges that may be open on one instance at the same time, whoever
   * the callers are; `429` beyond that. Default 192, which must stay below the connection pool of
   * the instance's client (256 per origin for the remote MCP connector).
   */
  passthroughMaxStreamsPerInstance?: number;
  /** Passthrough instances: exchanges open in the whole process; `429` beyond that. Default 1024. */
  passthroughMaxStreams?: number;
  /**
   * Passthrough instances: how often every open exchange is checked against the current access
   * rules (token valid for the same user, instance enabled and reachable for them, full access
   * still granted), in milliseconds. An exchange for which a new request would no longer be let
   * in is ended. One timer for all exchanges, running while any is open; 0 turns it off.
   * Default 60 000.
   */
  passthroughRevalidateMs?: number;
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
  /**
   * Gateway-managed upstream access tokens (OAuth 2) of one instance. Handed to the connector as
   * `ClientRuntime.accessTokens` whenever the client cache builds a client; connectors that do not
   * use them ignore it. Absent: no instance has access tokens. `binding` names the endpoint of the
   * instance configuration the client is built from (see `UpstreamTokenBinding`).
   */
  accessTokens?: (
    instanceId: InstanceId,
    binding?: UpstreamTokenBinding,
  ) => UpstreamAccessTokenSource;
}

export interface Gateway {
  /** Serves one `/mcp/<slug>` request. Never throws. */
  handle(req: Request, slug: string): Promise<Response>;
  /**
   * Stops the periodic re-check of open passthrough exchanges, ends passthrough `GET` event
   * streams at once (clients reconnect), then waits up to `drainMs`
   * (default 0) for requests, tool calls and forwarded passthrough exchanges in flight, each until
   * its audit rows are written; then cancels what is still running (audited as `cancelled`),
   * gives it a moment to write its audit rows, aborts the remaining exchanges and disposes cached
   * connector clients. Close the database pool only after this resolves.
   */
  close(options?: { drainMs?: number }): Promise<void>;
}
