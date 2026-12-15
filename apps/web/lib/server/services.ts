/**
 * Builds every service with its real dependencies. Pure: no environment access, no Next.js
 * imports, so tests construct it against a test database. Application code uses `getServices()`
 * from `./container`, which calls this once per process.
 */
import {
  checkPasswordPolicy,
  createAuthFailureLimiter,
  createCallRateLimiter,
  createDbAuthenticator,
  createDbPolicyEngine,
  createDbRateLimiter,
  createFirstAdmin,
  createLoginService,
  createToken,
  explainAccess,
  getCallRateLimiter,
  getTokenUsageTracker,
  hashPassword,
  hasConfirmedTotp,
  isSetupRequired,
  issueSetupCode,
  listTokens,
  logout,
  revokeAllSessionsForUser,
  revokeToken,
  rotateToken,
  validateSession,
  type AuthFailureLimiter,
  type Authenticator,
  type CallRateLimiter,
  type CreateTokenError,
  type CreateTokenInput,
  type DbPolicyEngine,
  type DbRateLimiter,
  type LoginService,
  type PasswordPolicyViolation,
  type RotateTokenError,
  type SecretBox,
  type Session,
  type SessionTimeouts,
  type TokenExpirySettings,
  type TokenUsageTracker,
} from '@zorma/auth';
import { noopLogger, type Logger } from '@zorma/connector-sdk';
import {
  AuditLogQueries,
  createGrantService,
  createGroupService,
  createInstanceService,
  createUpstreamOAuthService,
  createUserInstanceService,
  createUserService,
  DbAuditSink,
  getConnectorRegistry,
  isHealthCheckDue,
  SettingsService,
  SyslogMirrorAuditSink,
  ToolArgumentsSwitchAuditSink,
  UdpSyslogSender,
  type Actor,
  type AuditSink,
  type ConnectorRegistry,
  type GrantService,
  type GroupService,
  type InstanceService,
  type InstanceServiceDeps,
  type PasswordHasher,
  type SessionRevoker,
  type UpstreamOAuthService,
  type UserInstanceService,
  type UserInstanceSettings,
  type UserService,
} from '@zorma/core';
import {
  apiTokens as apiTokensTable,
  instances as instancesTable,
  users as usersTable,
  type Database,
} from '@zorma/db';
import { runWithConcurrency, type JobPool } from '@zorma/jobs';
import {
  ErrorCode,
  getRuntime,
  Result,
  type ApiTokenId,
  type AppConfig,
  type UserId,
} from '@zorma/shared';
import { and, eq, isNull, or } from 'drizzle-orm';
import { errorFields } from './logger';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Per user: connection tests of own servers (each is an outbound connection to a host the user
 * chose) and creations of own servers (rows are kept after deletion).
 */
export const USER_INSTANCE_LIMITS = {
  connection_test: { limit: 20, windowMs: MINUTE },
  create: { limit: 30, windowMs: HOUR },
} as const;

declare module '@zorma/shared' {
  interface ZormaRuntime {
    /** Per-token budget for every request to a remote MCP server instance; see {@link getRequestRateLimiter}. */
    requestRateLimiter?: CallRateLimiter;
  }
}

/**
 * Requests per token and minute that the gateway forwards to remote MCP servers (any method, any
 * content), on top of the per-token `tools/call` budget. Generous: a session makes a few requests
 * per tool call plus pings and reconnects; it only stops floods.
 */
export const REQUEST_RATE_LIMITS = { callsPerMinute: 300, writeCallsPerMinute: 300 } as const;

/** Process-wide request limiter for remote MCP server instances (stored on the runtime object). */
export function getRequestRateLimiter(): CallRateLimiter {
  return (getRuntime().requestRateLimiter ??= createCallRateLimiter({ ...REQUEST_RATE_LIMITS }));
}

/** Parallel connection tests in one health-check run. */
export const HEALTH_CHECK_CONCURRENCY = 4;

export interface ServiceDeps {
  config: AppConfig;
  db: Database;
  pool: JobPool;
  secretBox: SecretBox;
  /** Default: the compiled-in connectors. */
  connectors?: ConnectorRegistry;
  log?: Logger;
  /** Default: the process-wide in-memory limiter. */
  callRateLimiter?: CallRateLimiter;
  /** Default: the process-wide in-memory limiter for requests to remote MCP servers. */
  requestRateLimiter?: CallRateLimiter;
  /** Default: the process-wide tracker that `flushTokenUsage` writes. */
  tokenUsage?: TokenUsageTracker;
  /** Policy cache backstop TTL; tests pass 0 to disable caching. */
  policyCacheTtlMs?: number;
}

const PASSWORD_POLICY_MESSAGES: Record<PasswordPolicyViolation, string> = {
  too_short: 'Use at least 12 characters.',
  too_long: 'Use at most 1024 characters.',
  too_common: 'This password is too common. Choose another one.',
  contains_username: 'The password must not contain the username.',
};

/** Text to show for a password policy violation. */
export function passwordPolicyMessage(violation: PasswordPolicyViolation): string {
  return PASSWORD_POLICY_MESSAGES[violation];
}

/** A signed-in dashboard user acting through a service (tokens are always personal). */
export type UserActor = Extract<Actor, { kind: 'user' }>;

/** Failure of a token operation, shaped like the core services' errors (see `unwrap`). */
export interface TokenFailure {
  code: ErrorCode;
  message: string;
  fieldErrors?: Record<string, string[]>;
}

const TOKEN_ERRORS: Record<CreateTokenError | RotateTokenError, TokenFailure> = {
  invalid_name: {
    code: ErrorCode.ValidationFailed,
    message: 'Invalid token name',
    fieldErrors: { name: ['Enter a name of at most 128 characters.'] },
  },
  empty_instance_list: {
    code: ErrorCode.ValidationFailed,
    message: 'Choose at least one instance',
    fieldErrors: { instanceIds: ['Choose at least one instance, or allow all.'] },
  },
  unknown_instance: {
    code: ErrorCode.ValidationFailed,
    message: 'Unknown instance',
    fieldErrors: { instanceIds: ['One of the instances does not exist.'] },
  },
  expiry_in_past: {
    code: ErrorCode.ValidationFailed,
    message: 'The expiry must be in the future',
    fieldErrors: { expiresAt: ['The expiry must be in the future.'] },
  },
  expiry_required: {
    code: ErrorCode.ValidationFailed,
    message: 'Choose an expiry date',
    fieldErrors: { expiresOn: ['Tokens without expiry are not allowed. Choose a date.'] },
  },
  expiry_too_far: {
    code: ErrorCode.ValidationFailed,
    message: 'The expiry is beyond the maximum token lifetime',
    fieldErrors: { expiresAt: ['The expiry is beyond the maximum token lifetime.'] },
  },
  not_found: { code: ErrorCode.NotFound, message: 'Token not found' },
  reauth_required: {
    code: ErrorCode.ReauthRequired,
    message: 'Confirm your password and authentication code to continue.',
  },
  no_instances_left: {
    code: ErrorCode.Conflict,
    message: 'None of the instances of this token exist any more; create a new token',
  },
};

function tokenFailure(error: CreateTokenError | RotateTokenError): Result<never, TokenFailure> {
  return Result.err(TOKEN_ERRORS[error]);
}

export function createServices(deps: ServiceDeps) {
  const { config, db, pool, secretBox } = deps;
  const log = deps.log ?? noopLogger;

  const dbAudit = new DbAuditSink(db, {
    logger: { error: (message, details) => log.error(message, details) },
  });
  /**
   * The setting `audit.record_tool_arguments` (cached for 5 s). Read lazily: the settings service
   * itself needs the audit sink built below.
   */
  const recordToolArguments = async (): Promise<boolean> =>
    (await settings.getAll())['audit.record_tool_arguments'];
  /**
   * With `SYSLOG_HOST` set, every tool call is also sent to that syslog receiver (RFC 5424 over
   * UDP); the database stays the record of truth. One sender per process: services are built once.
   */
  const recorded: AuditSink = config.syslog
    ? new SyslogMirrorAuditSink(
        dbAudit,
        new UdpSyslogSender({
          host: config.syslog.host,
          port: config.syslog.port,
          logger: { warn: (message, details) => log.warn(message, details) },
        }),
        {
          facility: config.syslog.facility,
          appName: config.syslog.appName,
          hostname: config.publicHost,
        },
      )
    : dbAudit;
  /** Drops the arguments of tool calls before the database and syslog see them, when switched off. */
  const audit: AuditSink = new ToolArgumentsSwitchAuditSink(recorded, recordToolArguments);
  const settings = new SettingsService(db, audit);
  const connectors = deps.connectors ?? getConnectorRegistry();
  /** The `user_instances.*` settings, as the instance services need them (cached for 5 s). */
  async function userInstanceSettings(): Promise<UserInstanceSettings> {
    const all = await settings.getAll();
    return {
      enabled: all['user_instances.enabled'],
      maxPerUser: all['user_instances.max_per_user'],
      allowPrivateTargets: all['user_instances.allow_private_targets'],
    };
  }
  const rateCounter: DbRateLimiter = createDbRateLimiter(db);
  // What one user may make the gateway do with their own servers; administrators are not
  // limited. Counted in `rate_counters`, so the limits survive a restart.
  const userRateLimit: InstanceServiceDeps['userRateLimit'] = async (userId, action) =>
    (await rateCounter.hit(`user-instance:${action}:${userId}`, USER_INSTANCE_LIMITS[action]))
      .allowed;
  /**
   * Upstream OAuth 2 of instances that sign in at their upstream with gateway-managed tokens:
   * authorization in the dashboard (the callback is `<PUBLIC_BASE_URL>/oauth/upstream/callback`),
   * sealed tokens, refresh, and the token source for the gateway and for connection tests.
   */
  const upstreamOAuth: UpstreamOAuthService = createUpstreamOAuthService({
    db,
    secretBox,
    audit,
    publicBaseUrl: config.publicBaseUrl,
    userInstanceSettings,
    // Discovery for a user's own server counts against the same connection-test budget.
    userRateLimit,
  });
  const instanceDeps: InstanceServiceDeps = {
    db,
    secretBox,
    audit,
    connectors,
    userInstanceSettings,
    userRateLimit,
    recordToolArguments,
    accessTokens: (instanceId, binding) => upstreamOAuth.tokenSource(instanceId, binding),
  };
  /** Admin-managed instances only; user-owned ones do not exist for this service. */
  const instances: InstanceService = createInstanceService(instanceDeps);
  /** A user's own instances (`UserInstanceService` in `@zorma/core`); every method is owner-scoped. */
  const userInstances: UserInstanceService = createUserInstanceService(instanceDeps);

  // core's ports, implemented on top of @zorma/auth.
  const passwordHasher: PasswordHasher = {
    hash: (password) => hashPassword(password),
    checkPolicy: (password, context) => {
      const checked = checkPasswordPolicy(password, context);
      return checked.ok ? Result.ok(undefined) : Result.err(passwordPolicyMessage(checked.error));
    },
  };
  const sessionRevoker: SessionRevoker = {
    async revokeAllForUser(tx, userId) {
      // A drizzle transaction is structurally a `Database`; the revocation joins it.
      await revokeAllSessionsForUser(tx as unknown as Database, userId);
    },
  };
  const users: UserService = createUserService({
    db,
    audit,
    hasher: passwordHasher,
    sessions: sessionRevoker,
  });
  const groups: GroupService = createGroupService({ db, audit });
  const grants: GrantService = createGrantService({ db, audit });

  const authenticator: Authenticator = createDbAuthenticator(db, {
    usage: deps.tokenUsage ?? getTokenUsageTracker(),
  });
  const policyEngine: DbPolicyEngine = createDbPolicyEngine(
    db,
    deps.policyCacheTtlMs === undefined ? {} : { ttlMs: deps.policyCacheTtlMs },
  );
  const authFailures: AuthFailureLimiter = createAuthFailureLimiter(rateCounter);
  const calls: CallRateLimiter = deps.callRateLimiter ?? getCallRateLimiter();
  const requests: CallRateLimiter = deps.requestRateLimiter ?? getRequestRateLimiter();
  const auditLog = new AuditLogQueries(db, { recordToolArguments });

  /** Idle and absolute session lifetime from the settings service. */
  async function sessionTimeouts(): Promise<SessionTimeouts> {
    const all = await settings.getAll();
    return {
      idleMs: all['session.idle_timeout_minutes'] * MINUTE,
      absoluteMs: all['session.absolute_timeout_hours'] * HOUR,
    };
  }

  async function tokenExpirySettings(): Promise<
    TokenExpirySettings & { serviceAccountNoExpiry: boolean }
  > {
    const all = await settings.getAll();
    return {
      defaultLifetimeDays: all['token.default_lifetime_days'],
      maxLifetimeDays: all['token.max_lifetime_days'],
      serviceAccountNoExpiry: all['token.service_account_no_expiry'],
    };
  }

  /** Name and owner of a token, for audit rows (the same label for create, rotate and revoke). */
  async function tokenLabel(
    q: Database,
    tokenId: ApiTokenId,
  ): Promise<{ name: string; owner: string } | null> {
    const [row] = await q
      .select({
        name: apiTokensTable.name,
        publicId: apiTokensTable.publicId,
        owner: usersTable.username,
      })
      .from(apiTokensTable)
      .innerJoin(usersTable, eq(usersTable.id, apiTokensTable.userId))
      .where(eq(apiTokensTable.id, tokenId));
    return row ? { name: row.name ?? row.publicId, owner: row.owner } : null;
  }

  const tokens = {
    expirySettings: tokenExpirySettings,

    /**
     * Mints a personal access token for the acting user. The plaintext is returned once. A token
     * that can use destructive tools needs `reauthenticated` (`reauth_required` otherwise).
     */
    async create(actor: UserActor, input: CreateTokenInput & { reauthenticated: boolean }) {
      const { reauthenticated, ...token } = input;
      const settings = await tokenExpirySettings();
      return db.transaction(async (tx) => {
        const created = await createToken(tx, actor.userId, token, { settings, reauthenticated });
        if (!created.ok) return tokenFailure(created.error);
        await audit.recordAdminEvent(
          {
            actor,
            action: 'token.create',
            targetType: 'token',
            targetId: created.value.id,
            targetLabel: token.name.trim(),
            diff: {
              after: {
                name: token.name.trim(),
                maxRisk: token.maxRisk ?? null,
                instanceIds: token.instanceIds ?? null,
                expiresAt: created.value.expiresAt?.toISOString() ?? null,
              },
            },
          },
          tx,
        );
        return created;
      });
    },

    /**
     * An administrator mints a token for a service account (people create their own). Always
     * needs `reauthenticated`: whoever holds the token acts as that account, and nobody signs in
     * as it to notice. `expiresAt: null` (never expires) only when the setting
     * `token.service_account_no_expiry` is on. The plaintext is returned once.
     */
    async createForServiceAccount(
      actor: UserActor,
      serviceUserId: UserId,
      input: CreateTokenInput & { reauthenticated: boolean },
    ) {
      if (actor.role !== 'admin') {
        return Result.err<TokenFailure>({
          code: ErrorCode.Forbidden,
          message: 'Administrator role required',
        });
      }
      const { reauthenticated, ...token } = input;
      if (!reauthenticated) return tokenFailure('reauth_required');
      const all = await settings.getAll();
      return db.transaction(async (tx) => {
        const [owner] = await tx
          .select({ id: usersTable.id, username: usersTable.username, kind: usersTable.kind })
          .from(usersTable)
          .where(eq(usersTable.id, serviceUserId))
          .for('update');
        if (!owner)
          return Result.err<TokenFailure>({ code: ErrorCode.NotFound, message: 'User not found' });
        if (owner.kind !== 'service') {
          return Result.err<TokenFailure>({
            code: ErrorCode.ValidationFailed,
            message:
              'Only service accounts get tokens from an administrator; people create their own',
          });
        }
        const created = await createToken(tx, owner.id, token, {
          settings: {
            defaultLifetimeDays: all['token.default_lifetime_days'],
            maxLifetimeDays: all['token.max_lifetime_days'],
          },
          reauthenticated: true,
          allowNoExpiry: all['token.service_account_no_expiry'],
        });
        if (!created.ok) return tokenFailure(created.error);
        await audit.recordAdminEvent(
          {
            actor,
            action: 'token.create',
            targetType: 'token',
            targetId: created.value.id,
            targetLabel: token.name.trim(),
            diff: {
              after: {
                name: token.name.trim(),
                owner: owner.username,
                ownerKind: 'service',
                maxRisk: token.maxRisk ?? null,
                instanceIds: token.instanceIds ?? null,
                expiresAt: created.value.expiresAt?.toISOString() ?? null,
              },
            },
          },
          tx,
        );
        return created;
      });
    },

    /**
     * The acting user's tokens; admins may list another user's. In that case the entries of an
     * allow-list that are the other user's own servers are not named: they are left out of
     * `instanceIds` and counted in `hiddenInstanceCount` (a token limited to such servers only
     * has `instanceIds: []`, not `null`).
     */
    async list(actor: UserActor, options: { userId?: UserId; includeRevoked?: boolean } = {}) {
      const owner = options.userId ?? actor.userId;
      if (owner !== actor.userId && actor.role !== 'admin') {
        return Result.err<TokenFailure>({
          code: ErrorCode.Forbidden,
          message: 'Administrator role required',
        });
      }
      return Result.ok(
        await listTokens(db, owner, {
          includeRevoked: options.includeRevoked ?? false,
          hideOwnedInstances: owner !== actor.userId,
        }),
      );
    },

    /** Revokes one of the acting user's tokens; admins may revoke any token. */
    async revoke(actor: UserActor, tokenId: ApiTokenId) {
      return db.transaction(async (tx) => {
        const label = await tokenLabel(tx, tokenId);
        const revoked = await revokeToken(
          tx,
          tokenId,
          actor.role === 'admin' ? {} : { ownerId: actor.userId },
        );
        if (!revoked || !label) return tokenFailure('not_found');
        await audit.recordAdminEvent(
          {
            actor,
            action: 'token.revoke',
            targetType: 'token',
            targetId: tokenId,
            targetLabel: label.name,
            diff: { before: { name: label.name, owner: label.owner } },
          },
          tx,
        );
        return Result.ok(undefined);
      });
    },

    /**
     * Replaces one of the acting user's active tokens with a new secret; name, caps, servers and
     * expiry stay as they were (rotation never extends a token's life). Expired and revoked
     * tokens are `not_found`; a token that can use destructive tools needs `reauthenticated`,
     * like creating one.
     */
    async rotate(actor: UserActor, tokenId: ApiTokenId, options: { reauthenticated: boolean }) {
      return db.transaction(async (tx) => {
        const rotated = await rotateToken(tx, tokenId, {
          ownerId: actor.userId,
          reauthenticated: options.reauthenticated,
        });
        if (!rotated.ok) return tokenFailure(rotated.error);
        const label = await tokenLabel(tx, rotated.value.id);
        await audit.recordAdminEvent(
          {
            actor,
            action: 'token.rotate',
            targetType: 'token',
            targetId: rotated.value.id,
            targetLabel: label?.name ?? null,
            diff: {
              before: { tokenId },
              after: { tokenId: rotated.value.id, expiresAt: rotated.value.expiresAt },
            },
          },
          tx,
        );
        return rotated;
      });
    },
  };

  const sessions = {
    timeouts: sessionTimeouts,
    /** Validates a session cookie value with the configured timeouts (refreshes the idle timer). */
    async validate(token: string): Promise<Session | null> {
      // Raw loader: includes a pending (password-only) session so the TOTP pages can continue
      // it. Every consumer in session.ts and the action wrapper checks `mfaAt` before granting
      // access.
      return validateSession(db, token, { timeouts: await sessionTimeouts(), allowPending: true });
    },
    /** Ends one session (sign-out). */
    revoke: (token: string) => logout(db, token),
    /** Decides where a pending login continues: TOTP check or first enrollment. */
    hasConfirmedTotp: (userId: UserId) => hasConfirmedTotp(db, userId),
  };

  /** Login, second factor, enrollment and re-authentication with the current settings. */
  async function login(): Promise<LoginService> {
    return createLoginService({
      db,
      secretBox,
      sessionTimeouts: await sessionTimeouts(),
      authFailures,
      totpIssuer: `Zorma MCP (${config.publicHost})`,
    });
  }

  const setup = {
    isRequired: () => isSetupRequired(db),
    issueCode: () => issueSetupCode(db),
    createFirstAdmin: (code: string, username: string, password: string, ip: string | null) =>
      createFirstAdmin(db, code, username, password, { ip, limiter: authFailures }),
  };

  /**
   * Probes every enabled, non-deleted instance that is due (see `isHealthCheckDue`) with its
   * stored secrets (at most {@link HEALTH_CHECK_CONCURRENCY} at a time) and records `last_test_*`. For the
   * `instances.health-check` job. User-owned instances are included (under their target-address
   * policy) unless their owner is disabled: a disabled account's servers are not contacted.
   */
  async function checkInstanceHealth(signal: AbortSignal): Promise<void> {
    const enabled = await db
      .select({
        id: instancesTable.id,
        connectorTypeId: instancesTable.connectorTypeId,
        lastTestAt: instancesTable.lastTestAt,
      })
      .from(instancesTable)
      .leftJoin(usersTable, eq(usersTable.id, instancesTable.ownerUserId))
      .where(
        and(
          eq(instancesTable.enabled, true),
          isNull(instancesTable.deletedAt),
          or(isNull(instancesTable.ownerUserId), eq(usersTable.status, 'active')),
        ),
      );
    // Connectors whose test is a login ask for a longer pause than this job's interval.
    const rows = enabled.filter((row) => isHealthCheckDue(row, connectors));
    if (rows.length === 0) return;
    const results = await runWithConcurrency(
      rows,
      HEALTH_CHECK_CONCURRENCY,
      async ({ id }) => instances.probeForHealth(id),
      signal,
    );
    let failing = 0;
    results.forEach((result, i) => {
      const id = rows[i]!.id;
      if (result.status === 'rejected') {
        failing++;
        log.warn('instance health check failed to run', {
          instanceId: id,
          ...errorFields(result.reason),
        });
      } else if (!result.value.ok || !result.value.value.ok) {
        failing++;
      }
    });
    log.debug('instance health check finished', { instances: rows.length, failing });
  }

  return {
    config,
    db,
    pool,
    secretBox,
    log,
    audit,
    settings,
    connectors,
    instances,
    userInstances,
    upstreamOAuth,
    users,
    groups,
    grants,
    tokens,
    authenticator,
    policyEngine,
    /**
     * Per admin-managed instance: which tools the user may use and through which grants (token
     * caps ignored). Never contains the user's own servers, so it is safe to show to an
     * administrator looking at somebody else.
     */
    explainAccess: (userId: UserId) => explainAccess(db, userId),
    /**
     * The same for the acting user themselves, plus the servers they own (`owned: true`, no
     * grants). Only ever for the actor: nobody else may learn that those servers exist.
     */
    explainOwnAccess: (actor: UserActor) => explainAccess(db, actor.userId, { includeOwned: true }),
    auditLog,
    rateLimits: { counter: rateCounter, authFailures, calls, requests },
    sessions,
    login,
    setup,
    checkInstanceHealth,
  };
}

export type Services = ReturnType<typeof createServices>;
