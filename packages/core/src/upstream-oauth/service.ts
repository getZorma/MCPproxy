import type { SealedSecret } from '@zorma/auth';
import {
  isUpstreamError,
  UpstreamAuthorizationRequiredError,
  UpstreamError,
  type UpstreamAccessTokenSource,
  type UpstreamTokenBinding,
} from '@zorma/connector-sdk';
import {
  instanceOauth,
  instanceOauthFlows,
  instances,
  users,
  type InstanceOauthFlowContext,
  type InstanceOauthMetadata,
  type OauthClientSource,
} from '@zorma/db';
import { ErrorCode, newId, Result, type InstanceId } from '@zorma/shared';
import { and, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import { abort, fail, isAdmin, notFound, reauthRequired } from '../instances/errors.ts';
import {
  inTransaction,
  instanceSecretAad,
  loadRow,
  parseInstanceId,
  recordInstanceEvent,
  rowTls,
  targetsFor,
  withinUserRate,
  type InstanceRow,
} from '../instances/internal.ts';
import type { InstanceError } from '../instances/types.ts';
import { configuredClientSecret, oauthConfigOf, type OAuthInstanceConfig } from './config.ts';
import {
  buildAuthorizationUrl,
  configuredClient,
  discover,
  exchangeCode,
  isOAuthProtocolError,
  pkceChallenge,
  randomToken,
  refreshTokens,
  registerClient,
  revokeToken,
  sanitizeOAuthError,
  stateHash,
  withOAuthHttp,
  type OAuthClient,
  type OAuthErrorCode,
  type OAuthHttp,
  type OAuthHttpOptions,
  type TokenSet,
} from './protocol/index.ts';
import { instanceOauthAad, oauthFlowAad } from './store.ts';
import type {
  UpstreamOAuthCallbackInput,
  UpstreamOAuthCompletion,
  UpstreamOAuthService,
  UpstreamOAuthServiceDeps,
  UpstreamOAuthStatusDto,
} from './types.ts';

/** Path of the redirect URI under `PUBLIC_BASE_URL` (the route lives in `apps/web`). */
export const UPSTREAM_OAUTH_CALLBACK_PATH = '/oauth/upstream/callback';
/** How long an authorization request may take from `begin` to the callback. */
export const OAUTH_FLOW_TTL_MS = 10 * 60_000;
/** A token that expires sooner than this is renewed before it is handed out. */
export const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;
/** Revocation on disconnect is a courtesy; it must not hold the dashboard up. */
const REVOCATION_TIMEOUT_MS = 5_000;
const MAX_STATE_CHARS = 512;
const MAX_CODE_CHARS = 4096;
const LAST_ERROR_MAX = 255;
const DEFAULT_CLIENT_NAME = 'MCP gateway';
/** Refresh outcomes after which only a new authorization helps. */
const REFRESH_FATAL = new Set<OAuthErrorCode>([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
]);

/** The sealed token blob of `instance_oauth` (AAD `instance-oauth:<instanceId>`). */
interface StoredTokens {
  accessToken?: string;
  refreshToken?: string;
  tokenType?: 'bearer';
  /** Secret of a dynamically registered client; kept when the tokens are wiped. */
  registeredClientSecret?: string;
}

/** The sealed part of a pending authorization request (AAD `oauth-flow:<flowId>`). */
interface FlowSecrets {
  verifier: string;
  /** Secret of a client registered for this request; stored with the tokens on success. */
  registeredClientSecret?: string;
}

type OauthRow = typeof instanceOauth.$inferSelect;

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

function parseStoredTokens(value: unknown): StoredTokens {
  if (value === null || typeof value !== 'object') return {};
  const v = value as Record<string, unknown>;
  const accessToken = optionalString(v.accessToken);
  const refreshToken = optionalString(v.refreshToken);
  const registeredClientSecret = optionalString(v.registeredClientSecret);
  return {
    ...(accessToken && { accessToken, tokenType: 'bearer' as const }),
    ...(refreshToken && { refreshToken }),
    ...(registeredClientSecret && { registeredClientSecret }),
  };
}

function shortError(message: string): string {
  return message.length > LAST_ERROR_MAX ? `${message.slice(0, LAST_ERROR_MAX - 1)}…` : message;
}

/** Safe text for an exchange, refresh or discovery failure (never upstream bodies). */
function failureMessage(error: unknown): string {
  if (isOAuthProtocolError(error)) return error.message;
  if (isUpstreamError(error)) return error.message;
  return 'Unexpected error';
}

const notOAuth = (): Result<never, InstanceError> =>
  fail(ErrorCode.ValidationFailed, 'This server does not use OAuth for its upstream connection');

/** Same answer for every callback that is not the caller's to finish (no oracle). */
const unknownRequest = (): Result<never, InstanceError> =>
  fail(ErrorCode.NotFound, 'This authorization request is unknown or has expired');

/**
 * Who may manage the upstream authorization of an instance: the rule of the instance services
 * (`AccessMode`), decided by the row. Administrators (and the system actor) manage admin-managed
 * instances; a user-owned instance belongs to its owner alone, whatever role anybody holds.
 */
function mayManage(row: Pick<InstanceRow, 'ownerUserId'>, actor: Actor): boolean {
  if (row.ownerUserId === null) return isAdmin(actor);
  return actor.kind === 'user' && actor.userId === row.ownerUserId;
}

/**
 * Upstream OAuth 2 for instances that authenticate at their upstream with gateway-managed tokens
 * (`remote-mcp` with `auth = oauth`): the authorization code flow with PKCE in the dashboard,
 * sealed token storage and refresh, and the token source for the gateway. One authorization per
 * instance, shared by everybody who uses the instance, managed by whoever manages the instance.
 */
export function createUpstreamOAuthService(deps: UpstreamOAuthServiceDeps): UpstreamOAuthService {
  const { db, secretBox } = deps;
  const now = deps.now ?? (() => new Date());
  const redirectUri = `${deps.publicBaseUrl.replace(/\/+$/, '')}${UPSTREAM_OAUTH_CALLBACK_PATH}`;
  const clientName = deps.clientName ?? DEFAULT_CLIENT_NAME;
  /** Refreshes in flight in this process, one per instance and bound endpoint. */
  const refreshing = new Map<string, Promise<string>>();

  async function sealJson(aad: string, value: unknown): Promise<SealedSecret> {
    const plain = Buffer.from(JSON.stringify(value), 'utf8');
    try {
      return await secretBox.seal(plain, aad);
    } finally {
      plain.fill(0);
    }
  }

  async function openJson(sealed: SealedSecret, aad: string): Promise<unknown> {
    const plain = await secretBox.open(sealed, aad);
    try {
      return JSON.parse(plain.toString('utf8')) as unknown;
    } finally {
      plain.fill(0);
    }
  }

  async function openTokens(row: OauthRow): Promise<StoredTokens> {
    if (!row.secretsCiphertext || !row.secretsKeyId) return {};
    return parseStoredTokens(
      await openJson(
        { keyId: row.secretsKeyId, ciphertext: row.secretsCiphertext },
        instanceOauthAad(row.instanceId),
      ),
    );
  }

  /** The instance's static secrets (the configured client secret lives there). */
  async function instanceSecrets(row: InstanceRow): Promise<unknown> {
    if (!row.secretsCiphertext || !row.secretsKeyId) return {};
    return openJson(
      { keyId: row.secretsKeyId, ciphertext: row.secretsCiphertext },
      instanceSecretAad(row.id),
    );
  }

  async function loadOauth(instanceId: InstanceId): Promise<OauthRow | undefined> {
    const [row] = await db
      .select()
      .from(instanceOauth)
      .where(eq(instanceOauth.instanceId, instanceId))
      .limit(1);
    return row;
  }

  async function findInstance(idOrSlug: string): Promise<InstanceRow | undefined> {
    const id = parseInstanceId(idOrSlug);
    const [row] = await db
      .select()
      .from(instances)
      .where(id ? eq(instances.id, id) : eq(instances.slug, idOrSlug))
      .limit(1);
    return row;
  }

  /** The instance if the actor may manage it; the uniform `not_found` otherwise. */
  async function locateFor(
    actor: Actor,
    idOrSlug: string,
  ): Promise<Result<InstanceRow, InstanceError>> {
    const row = await findInstance(idOrSlug);
    return row && mayManage(row, actor) ? Result.ok(row) : notFound();
  }

  /**
   * HTTP settings for the OAuth requests of an instance: its TLS settings and its current
   * target-address policy, read for every operation like for every other connection.
   */
  async function httpOptions(row: InstanceRow, baseUrl: string): Promise<OAuthHttpOptions> {
    return {
      tls: rowTls(row, await targetsFor(deps, row.ownerUserId)),
      resourceOrigin: new URL(baseUrl).origin,
      ...(deps.requestTimeoutMs !== undefined && { timeoutMs: deps.requestTimeoutMs }),
      ...(deps.resolveHost && { resolveHost: deps.resolveHost }),
    };
  }

  /** Client credentials for token requests from what was stored at authorization time. */
  async function storedClient(
    metadata: Pick<InstanceOauthMetadata, 'clientId' | 'clientSource' | 'tokenEndpointAuthMethod'>,
    instance: InstanceRow,
    registeredClientSecret: string | undefined,
  ): Promise<OAuthClient> {
    const secret =
      metadata.clientSource === 'configured'
        ? configuredClientSecret(await instanceSecrets(instance))
        : registeredClientSecret;
    return {
      clientId: metadata.clientId,
      authMethod: metadata.tokenEndpointAuthMethod,
      ...(secret && { clientSecret: secret }),
    };
  }

  function protocolFailure(error: unknown): Result<never, InstanceError> {
    if (isOAuthProtocolError(error)) {
      if (error.kind === 'no_client') {
        const message =
          'The server does not offer automatic client registration. Enter the OAuth client ID ' +
          'registered for the gateway at the server.';
        return fail(ErrorCode.ValidationFailed, message, {
          fieldErrors: { 'config.oauthClientId': [message] },
        });
      }
      return fail(ErrorCode.UpstreamError, error.message);
    }
    if (isUpstreamError(error)) {
      return fail(
        error.kind === 'timeout' ? ErrorCode.UpstreamTimeout : ErrorCode.UpstreamError,
        error.message,
      );
    }
    throw error;
  }

  // ---------------------------------------------------------------------------------------------
  // Dashboard operations
  // ---------------------------------------------------------------------------------------------

  async function getStatus(
    actor: Actor,
    idOrSlug: string,
  ): Promise<Result<UpstreamOAuthStatusDto, InstanceError>> {
    const located = await locateFor(actor, idOrSlug);
    if (!located.ok) return located;
    const row = located.value;
    if (!oauthConfigOf(row)) return notOAuth();
    const [found] = await db
      .select({ oauth: instanceOauth, username: users.username })
      .from(instanceOauth)
      .leftJoin(users, eq(users.id, instanceOauth.authorizedBy))
      .where(eq(instanceOauth.instanceId, row.id))
      .limit(1);
    if (!found) {
      return Result.ok({
        status: 'not_authorized',
        issuer: null,
        scope: null,
        clientId: null,
        clientSource: null,
        authorizedAt: null,
        authorizedBy: null,
        accessExpiresAt: null,
        lastRefreshAt: null,
        lastError: null,
        hasRefreshToken: false,
      });
    }
    const { oauth } = found;
    let hasRefreshToken = false;
    try {
      hasRefreshToken = (await openTokens(oauth)).refreshToken !== undefined;
    } catch {
      // A blob that does not open shows as "no refresh token"; the token source reports the rest.
    }
    return Result.ok({
      status: oauth.status,
      issuer: oauth.metadata.issuer,
      scope: oauth.metadata.scope ?? null,
      clientId: oauth.metadata.clientId,
      clientSource: oauth.metadata.clientSource,
      authorizedAt: oauth.authorizedAt,
      authorizedBy:
        oauth.authorizedBy && found.username
          ? { id: oauth.authorizedBy, username: found.username }
          : null,
      accessExpiresAt: oauth.status === 'authorized' ? oauth.accessExpiresAt : null,
      lastRefreshAt: oauth.lastRefreshAt,
      lastError: oauth.lastError,
      hasRefreshToken,
    });
  }

  async function begin(
    actor: Actor,
    idOrSlug: string,
    input: { reauthenticated: boolean },
  ): Promise<Result<{ authorizationUrl: string }, InstanceError>> {
    const located = await locateFor(actor, idOrSlug);
    if (!located.ok) return located;
    const row = located.value;
    if (row.deletedAt) return notFound();
    const config = oauthConfigOf(row);
    if (!config) return notOAuth();
    // Authorizing decides which upstream account every user of the instance acts as: the same
    // weight as changing the credential.
    if (!input.reauthenticated) return reauthRequired('authorize the server');
    if (actor.kind !== 'user') {
      return fail(ErrorCode.Forbidden, 'Only a signed-in user can authorize a server');
    }
    // Discovery makes the gateway connect to hosts of the instance's (for a user: the user's)
    // choosing, like a connection test.
    const rate = await withinUserRate(deps, { ownerUserId: row.ownerUserId }, 'connection_test');
    if (!rate.ok) return rate;

    let secrets: unknown;
    let reusable: { issuer: string; client: OAuthClient } | undefined;
    try {
      secrets = config.clientId ? await instanceSecrets(row) : {};
      if (!config.clientId) reusable = await reusableClient(row.id);
    } catch {
      return fail(ErrorCode.Internal, 'The stored secrets could not be decrypted');
    }

    let prepared: Awaited<ReturnType<typeof prepare>>;
    try {
      prepared = await withOAuthHttp(await httpOptions(row, config.baseUrl), (http) =>
        prepare(http, config, secrets, reusable),
      );
    } catch (error) {
      return protocolFailure(error);
    }
    const { found, client, clientSource } = prepared;
    const as = found.authorizationServer;

    // A client configured by an administrator comes with a secret that the token requests of the
    // callback send to the authorization server named here. The server names it itself (its own
    // metadata), so a server that is compromised, or that its owner points elsewhere, must not
    // be able to switch it silently: once an authorization exists, its issuer is pinned until
    // the authorization is disconnected. (A registered client has no such secret to lose; its
    // registration is per issuer anyway.)
    if (clientSource === 'configured') {
      const existing = await loadOauth(row.id);
      if (existing && existing.metadata.issuer !== as.issuer) {
        return fail(
          ErrorCode.Conflict,
          'The server now names a different authorization server than the one it was authorized ' +
            'with. If this is expected, disconnect the current authorization first and authorize ' +
            'again.',
        );
      }
    }

    const state = randomToken();
    const verifier = randomToken();
    const flowId = newId();
    const scope = config.scopes || found.defaultScope;
    let authorizationUrl: string;
    try {
      authorizationUrl = buildAuthorizationUrl({
        authorizationEndpoint: as.authorizationEndpoint,
        clientId: client.clientId,
        redirectUri,
        state,
        codeChallenge: pkceChallenge(verifier),
        resource: found.resource,
        scope,
      });
    } catch (error) {
      return protocolFailure(error);
    }
    const context: InstanceOauthFlowContext = {
      issuer: as.issuer,
      authorizationEndpoint: as.authorizationEndpoint,
      tokenEndpoint: as.tokenEndpoint,
      ...(as.registrationEndpoint && { registrationEndpoint: as.registrationEndpoint }),
      ...(as.revocationEndpoint && { revocationEndpoint: as.revocationEndpoint }),
      tokenEndpointAuthMethod: client.authMethod,
      resource: found.resource,
      ...(found.resourceMetadataUrl && { resourceMetadataUrl: found.resourceMetadataUrl }),
      clientId: client.clientId,
      clientSource,
      redirectUri,
      ...(scope && { scope }),
      issParameterSupported: as.issParameterSupported,
    };
    const flowSecrets: FlowSecrets = {
      verifier,
      ...(clientSource === 'registered' &&
        client.clientSecret && { registeredClientSecret: client.clientSecret }),
    };
    const sealed = await sealJson(oauthFlowAad(flowId), flowSecrets);
    await db.insert(instanceOauthFlows).values({
      id: flowId,
      stateHash: stateHash(state),
      instanceId: row.id,
      userId: actor.userId,
      // The callback refuses to finish once the instance changed (URL, client, TLS, secrets).
      instanceRevision: row.revision,
      verifierCiphertext: sealed.ciphertext,
      verifierKeyId: sealed.keyId,
      context,
      expiresAt: new Date(now().getTime() + OAUTH_FLOW_TTL_MS),
    });
    return Result.ok({ authorizationUrl });
  }

  /** Discovery and the choice (or registration) of the client, all through the guarded `http`. */
  async function prepare(
    http: OAuthHttp,
    config: OAuthInstanceConfig,
    secrets: unknown,
    reusable: { issuer: string; client: OAuthClient } | undefined,
  ) {
    const found = await discover(http, config.baseUrl);
    const as = found.authorizationServer;
    let client: OAuthClient;
    let clientSource: OauthClientSource;
    if (config.clientId) {
      client = configuredClient(as, config.clientId, configuredClientSecret(secrets));
      clientSource = 'configured';
    } else if (reusable && reusable.issuer === as.issuer) {
      client = reusable.client;
      clientSource = 'registered';
    } else {
      client = await registerClient(http, as, { redirectUri, clientName });
      clientSource = 'registered';
    }
    return { found, client, clientSource };
  }

  /**
   * A client registered for this instance earlier, while it was registered with the current
   * redirect URI (a changed `PUBLIC_BASE_URL` needs a new registration). The caller still checks
   * that the issuer is the same.
   */
  async function reusableClient(
    instanceId: InstanceId,
  ): Promise<{ issuer: string; client: OAuthClient } | undefined> {
    const row = await loadOauth(instanceId);
    const meta = row?.metadata;
    if (!row || !meta || meta.clientSource !== 'registered' || meta.redirectUri !== redirectUri) {
      return undefined;
    }
    const secret = (await openTokens(row)).registeredClientSecret;
    if (meta.tokenEndpointAuthMethod !== 'none' && !secret) return undefined;
    return {
      issuer: meta.issuer,
      client: {
        clientId: meta.clientId,
        authMethod: meta.tokenEndpointAuthMethod,
        ...(secret && { clientSecret: secret }),
      },
    };
  }

  async function complete(
    actor: Actor,
    input: UpstreamOAuthCallbackInput,
  ): Promise<Result<UpstreamOAuthCompletion, InstanceError>> {
    if (actor.kind !== 'user') return unknownRequest();
    const state = input.state;
    if (typeof state !== 'string' || !state || state.length > MAX_STATE_CHARS) {
      return unknownRequest();
    }
    const [flow] = await db
      .select()
      .from(instanceOauthFlows)
      .where(eq(instanceOauthFlows.stateHash, stateHash(state)))
      .limit(1);
    // A state started by somebody else is the same failure as an unknown one: a code injected
    // into another user's browser is never exchanged.
    if (!flow || flow.userId !== actor.userId) return unknownRequest();
    const row = await loadRow(db, flow.instanceId);
    if (!row || row.deletedAt || !mayManage(row, actor)) return unknownRequest();

    const answer = (
      outcome: UpstreamOAuthCompletion['outcome'],
      message?: string,
    ): Result<UpstreamOAuthCompletion, InstanceError> =>
      Result.ok({
        slug: row.slug,
        owned: row.ownerUserId !== null,
        outcome,
        ...(message && { message }),
      });
    const changed = () =>
      answer('failed', 'The server settings changed during the authorization; start again.');

    // Single use, before anything else happens: of two concurrent callbacks with the same state
    // exactly one gets past this update.
    const at = now();
    const [consumed] = await db
      .update(instanceOauthFlows)
      .set({ consumedAt: at })
      .where(
        and(
          eq(instanceOauthFlows.id, flow.id),
          isNull(instanceOauthFlows.consumedAt),
          gt(instanceOauthFlows.expiresAt, at),
        ),
      );
    if (consumed.affectedRows !== 1) {
      return answer(
        'failed',
        'This authorization request has expired or was already used; start again.',
      );
    }
    const config = oauthConfigOf(row);
    if (!config || row.revision !== flow.instanceRevision) return changed();

    // Mix-up defence: where the code goes is decided by the stored snapshot only. RFC 9207: an
    // `iss` must name the issuer the request went to, and must be present when the server
    // announced it.
    const context = flow.context;
    const iss = typeof input.iss === 'string' ? input.iss : undefined;
    if ((iss !== undefined && iss !== context.issuer) || (context.issParameterSupported && !iss)) {
      return answer('failed', 'The answer did not come from the expected authorization server.');
    }
    if (input.error) {
      return input.error === 'access_denied'
        ? answer('denied')
        : answer(
            'failed',
            `The authorization server reported an error (${sanitizeOAuthError(input.error)}).`,
          );
    }
    const code = input.code;
    if (typeof code !== 'string' || !code || code.length > MAX_CODE_CHARS) {
      return answer('failed', 'The answer contained no authorization code.');
    }

    let secrets: FlowSecrets;
    let client: OAuthClient;
    try {
      const opened = (await openJson(
        { keyId: flow.verifierKeyId, ciphertext: flow.verifierCiphertext },
        oauthFlowAad(flow.id),
      )) as Partial<FlowSecrets> | null;
      if (!opened || typeof opened.verifier !== 'string') throw new Error('no verifier');
      secrets = {
        verifier: opened.verifier,
        ...(optionalString(opened.registeredClientSecret) && {
          registeredClientSecret: opened.registeredClientSecret,
        }),
      };
      client = await storedClient(context, row, secrets.registeredClientSecret);
    } catch {
      return answer('failed', 'The authorization request could not be read; start again.');
    }

    let tokens: TokenSet;
    try {
      tokens = await withOAuthHttp(await httpOptions(row, config.baseUrl), (http) =>
        exchangeCode(http, {
          tokenEndpoint: context.tokenEndpoint,
          client,
          code,
          codeVerifier: secrets.verifier,
          redirectUri: context.redirectUri,
          resource: context.resource,
        }),
      );
    } catch (error) {
      if (!isOAuthProtocolError(error) && !isUpstreamError(error)) throw error;
      return answer('failed', `The authorization could not be completed: ${failureMessage(error)}`);
    }

    const stored: StoredTokens = {
      accessToken: tokens.accessToken,
      tokenType: 'bearer',
      ...(tokens.refreshToken && { refreshToken: tokens.refreshToken }),
      ...(secrets.registeredClientSecret && {
        registeredClientSecret: secrets.registeredClientSecret,
      }),
    };
    const sealed = await sealJson(instanceOauthAad(row.id), stored);
    const scope = tokens.scope ?? context.scope;
    const metadata: InstanceOauthMetadata = {
      issuer: context.issuer,
      authorizationEndpoint: context.authorizationEndpoint,
      tokenEndpoint: context.tokenEndpoint,
      ...(context.registrationEndpoint && { registrationEndpoint: context.registrationEndpoint }),
      ...(context.revocationEndpoint && { revocationEndpoint: context.revocationEndpoint }),
      tokenEndpointAuthMethod: context.tokenEndpointAuthMethod,
      resource: context.resource,
      ...(context.resourceMetadataUrl && { resourceMetadataUrl: context.resourceMetadataUrl }),
      clientId: context.clientId,
      clientSource: context.clientSource,
      // The revision check above proved this is still the endpoint the request was started for.
      baseUrl: config.baseUrl,
      ...(scope && { scope }),
      ...(context.clientSource === 'registered' && { redirectUri: context.redirectUri }),
    };
    const issuedAt = now();
    const values = {
      status: 'authorized' as const,
      metadata,
      secretsCiphertext: sealed.ciphertext,
      secretsKeyId: sealed.keyId,
      accessExpiresAt: expiryOf(tokens, issuedAt),
      authorizedAt: issuedAt,
      authorizedBy: actor.userId,
      lastRefreshAt: null,
      lastError: null,
    };

    const saved = await inTransaction(db, async (tx) => {
      // The instance must still be what the request was started for, now, under the lock that
      // every instance mutation takes: a change committed during the exchange wins.
      const current = await loadRow(tx, row.id, { lock: true });
      if (
        !current ||
        current.deletedAt ||
        current.revision !== flow.instanceRevision ||
        !mayManage(current, actor)
      ) {
        abort(fail(ErrorCode.Conflict, 'changed'));
      }
      const [previous] = await tx
        .select({ status: instanceOauth.status })
        .from(instanceOauth)
        .where(eq(instanceOauth.instanceId, row.id))
        .for('update');
      await tx
        .insert(instanceOauth)
        .values({ instanceId: row.id, ...values })
        .onDuplicateKeyUpdate({
          set: { ...values, version: sql`${instanceOauth.version} + 1` },
        });
      await recordInstanceEvent(deps, tx, actor, 'oauth_authorize', current, {
        before: { status: previous?.status ?? 'not_authorized' },
        after: {
          status: 'authorized',
          issuer: metadata.issuer,
          clientId: metadata.clientId,
          clientSource: metadata.clientSource,
          scope: metadata.scope ?? null,
        },
      });
    });
    return saved.ok ? answer('authorized') : changed();
  }

  async function disconnect(
    actor: Actor,
    idOrSlug: string,
  ): Promise<Result<{ disconnected: boolean }, InstanceError>> {
    const located = await locateFor(actor, idOrSlug);
    if (!located.ok) return located;
    const row = located.value;
    if (!oauthConfigOf(row) && !row.deletedAt) return notOAuth();

    const existing = await loadOauth(row.id);
    let tokens: StoredTokens = {};
    if (existing) {
      try {
        tokens = await openTokens(existing);
      } catch {
        // Nothing to revoke then; the row goes anyway.
      }
    }
    const removed = await inTransaction(db, async (tx) => {
      const current = await loadRow(tx, row.id, { lock: true });
      if (!current || !mayManage(current, actor)) abort(notFound());
      await tx.delete(instanceOauthFlows).where(eq(instanceOauthFlows.instanceId, row.id));
      const [deleted] = await tx.delete(instanceOauth).where(eq(instanceOauth.instanceId, row.id));
      const gone = deleted.affectedRows > 0;
      if (gone && existing) {
        await recordInstanceEvent(deps, tx, actor, 'oauth_disconnect', current, {
          before: {
            status: existing.status,
            issuer: existing.metadata.issuer,
            clientId: existing.metadata.clientId,
          },
          after: { status: 'not_authorized' },
        });
      }
      return gone;
    });
    if (!removed.ok) return removed;

    // Best effort and after the commit: access is gone locally whatever the server says.
    if (removed.value && existing && !row.deletedAt) {
      await revokeUpstream(row, existing, tokens).catch(() => undefined);
    }
    return Result.ok({ disconnected: removed.value });
  }

  /** RFC 7009 revocation of the refresh token (or the access token), bounded in time. */
  async function revokeUpstream(
    row: InstanceRow,
    oauth: OauthRow,
    tokens: StoredTokens,
  ): Promise<void> {
    const endpoint = oauth.metadata.revocationEndpoint;
    const token = tokens.refreshToken ?? tokens.accessToken;
    const config = oauthConfigOf(row);
    if (!endpoint || !token || !config) return;
    // An outbound connection to a host of the user's choosing; never more than the budget.
    const rate = await withinUserRate(deps, { ownerUserId: row.ownerUserId }, 'connection_test');
    if (!rate.ok) return;
    const client = await storedClient(oauth.metadata, row, tokens.registeredClientSecret);
    await withOAuthHttp(
      { ...(await httpOptions(row, config.baseUrl)), timeoutMs: REVOCATION_TIMEOUT_MS },
      (http) =>
        revokeToken(http, {
          revocationEndpoint: endpoint,
          client,
          token,
          tokenTypeHint: tokens.refreshToken ? 'refresh_token' : 'access_token',
          signal: AbortSignal.timeout(REVOCATION_TIMEOUT_MS),
        }),
    );
  }

  async function purgeExpiredFlows(): Promise<number> {
    const [result] = await db
      .delete(instanceOauthFlows)
      .where(
        or(lte(instanceOauthFlows.expiresAt, now()), isNotNull(instanceOauthFlows.consumedAt)),
      );
    return result.affectedRows;
  }

  // ---------------------------------------------------------------------------------------------
  // Token source (gateway, connection tests)
  // ---------------------------------------------------------------------------------------------

  /**
   * The stored access token if it can be handed out as is; undefined when it must be renewed
   * first. Throws when there is no usable authorization at all, or when the authorization was
   * issued for another endpoint than the caller's client talks to.
   */
  async function usableToken(
    row: OauthRow | undefined,
    rejected: string | undefined,
    binding: UpstreamTokenBinding | undefined,
  ): Promise<{ token?: string; row: OauthRow; tokens: StoredTokens }> {
    if (!row || row.status === 'not_authorized') {
      throw new UpstreamAuthorizationRequiredError('not_authorized');
    }
    // Before anything is opened, handed out or refreshed. Only when both sides are known: an
    // authorization stored before the base URL was recorded keeps working.
    const issuedFor = row.metadata.baseUrl;
    if (
      binding?.baseUrl !== undefined &&
      issuedFor !== undefined &&
      binding.baseUrl !== issuedFor
    ) {
      throw new UpstreamAuthorizationRequiredError('not_authorized');
    }
    if (row.status === 'reauthorization_required') {
      throw new UpstreamAuthorizationRequiredError('reauthorization_required');
    }
    let tokens: StoredTokens;
    try {
      tokens = await openTokens(row);
    } catch {
      throw new UpstreamAuthorizationRequiredError('reauthorization_required');
    }
    if (!tokens.accessToken)
      throw new UpstreamAuthorizationRequiredError('reauthorization_required');
    const wasRejected = rejected !== undefined && rejected === tokens.accessToken;
    const fresh =
      row.accessExpiresAt === null ||
      row.accessExpiresAt.getTime() - now().getTime() > ACCESS_TOKEN_REFRESH_MARGIN_MS;
    return !wasRejected && fresh ? { token: tokens.accessToken, row, tokens } : { row, tokens };
  }

  /**
   * Marks the authorization as needing a new authorization and wipes the tokens (a registered
   * client is kept unless the server refused it). Optimistic on `version`: false when somebody
   * else changed the row first, and the caller looks again.
   */
  async function markReauthorization(
    row: OauthRow,
    tokens: StoredTokens,
    message: string,
    options: { forgetClient?: boolean } = {},
  ): Promise<boolean> {
    const keepSecret = !options.forgetClient && tokens.registeredClientSecret;
    const sealed = keepSecret
      ? await sealJson(instanceOauthAad(row.instanceId), {
          registeredClientSecret: tokens.registeredClientSecret,
        })
      : null;
    let metadata = row.metadata;
    if (options.forgetClient && metadata.clientSource === 'registered') {
      const { redirectUri: _dropped, ...rest } = metadata;
      metadata = rest;
    }
    const [result] = await db
      .update(instanceOauth)
      .set({
        status: 'reauthorization_required',
        metadata,
        secretsCiphertext: sealed?.ciphertext ?? null,
        secretsKeyId: sealed?.keyId ?? null,
        accessExpiresAt: null,
        lastError: shortError(message),
        version: sql`${instanceOauth.version} + 1`,
      })
      .where(
        and(eq(instanceOauth.instanceId, row.instanceId), eq(instanceOauth.version, row.version)),
      );
    return result.affectedRows === 1;
  }

  /** Writes renewed tokens; false when the row changed since it was read (lost race). */
  async function storeRefreshed(
    row: OauthRow,
    tokens: StoredTokens,
    next: TokenSet,
  ): Promise<boolean> {
    const refreshToken = next.refreshToken ?? tokens.refreshToken;
    const sealed = await sealJson(instanceOauthAad(row.instanceId), {
      accessToken: next.accessToken,
      tokenType: 'bearer',
      ...(refreshToken && { refreshToken }),
      ...(tokens.registeredClientSecret && {
        registeredClientSecret: tokens.registeredClientSecret,
      }),
    } satisfies StoredTokens);
    const at = now();
    const [result] = await db
      .update(instanceOauth)
      .set({
        secretsCiphertext: sealed.ciphertext,
        secretsKeyId: sealed.keyId,
        metadata: next.scope ? { ...row.metadata, scope: next.scope } : row.metadata,
        accessExpiresAt: expiryOf(next, at),
        lastRefreshAt: at,
        lastError: null,
        version: sql`${instanceOauth.version} + 1`,
      })
      .where(
        and(
          eq(instanceOauth.instanceId, row.instanceId),
          eq(instanceOauth.version, row.version),
          eq(instanceOauth.status, 'authorized'),
        ),
      );
    return result.affectedRows === 1;
  }

  /** Renews the access token of one instance; see {@link tokenSource}. */
  async function refresh(
    instanceId: InstanceId,
    rejected: string | undefined,
    binding: UpstreamTokenBinding | undefined,
  ): Promise<string> {
    // A lost race re-reads the row; more than a couple of rounds means something else is busy
    // with this authorization, and the request fails rather than loops.
    for (let round = 0; round < 3; round++) {
      // Re-read: another request may have renewed the token meanwhile.
      const current = await usableToken(await loadOauth(instanceId), rejected, binding);
      if (current.token) return current.token;
      const { row, tokens } = current;
      const wasRejected = rejected !== undefined && rejected === tokens.accessToken;
      const stillValid =
        !wasRejected &&
        row.accessExpiresAt !== null &&
        row.accessExpiresAt.getTime() > now().getTime();

      if (!tokens.refreshToken) {
        // Expiring soon but not yet: use it for its last seconds.
        if (stillValid) return tokens.accessToken!;
        const marked = await markReauthorization(
          row,
          tokens,
          wasRejected
            ? 'The server rejected the access token and issued no refresh token'
            : 'The access token expired and the server issued no refresh token',
        );
        if (!marked) continue;
        throw new UpstreamAuthorizationRequiredError('reauthorization_required');
      }

      const instance = await loadRow(db, instanceId);
      const config = instance && !instance.deletedAt ? oauthConfigOf(instance) : null;
      if (!instance || !config) throw new UpstreamAuthorizationRequiredError('not_authorized');

      let next: TokenSet;
      try {
        const client = await storedClient(row.metadata, instance, tokens.registeredClientSecret);
        // Stored endpoints and client only (no rediscovery), under the instance's current
        // target-address policy and TLS settings.
        next = await withOAuthHttp(await httpOptions(instance, config.baseUrl), (http) =>
          refreshTokens(http, {
            tokenEndpoint: row.metadata.tokenEndpoint,
            client,
            refreshToken: tokens.refreshToken!,
            resource: row.metadata.resource,
          }),
        );
      } catch (error) {
        if (
          isOAuthProtocolError(error) &&
          error.kind === 'oauth_error' &&
          error.oauthError !== undefined &&
          REFRESH_FATAL.has(error.oauthError)
        ) {
          const marked = await markReauthorization(
            row,
            tokens,
            `The authorization server refused to renew the access token (${error.oauthError})`,
            { forgetClient: error.oauthError === 'invalid_client' },
          );
          if (!marked) continue;
          throw new UpstreamAuthorizationRequiredError('reauthorization_required');
        }
        if (!isOAuthProtocolError(error) && !isUpstreamError(error)) throw error;
        // Temporary trouble never ends the authorization: the tokens stay, the status stays.
        await db
          .update(instanceOauth)
          .set({ lastError: shortError(`Renewing the access token failed: ${error.message}`) })
          .where(
            and(eq(instanceOauth.instanceId, instanceId), eq(instanceOauth.version, row.version)),
          );
        if (stillValid) return tokens.accessToken!;
        throw isUpstreamError(error)
          ? error
          : new UpstreamError('network', `Could not renew the access token: ${error.message}`);
      }
      if (await storeRefreshed(row, tokens, next)) return next.accessToken;
    }
    throw new UpstreamError('network', 'The upstream authorization is being changed; try again');
  }

  async function accessToken(
    instanceId: InstanceId,
    binding: UpstreamTokenBinding | undefined,
    options: { signal?: AbortSignal; rejected?: string } = {},
  ): Promise<string> {
    const { signal, rejected } = options;
    if (signal?.aborted) throw new UpstreamError('aborted', 'Request was aborted');
    // Read for every call: a disconnect, a wipe or a refresh by another request is seen at once.
    const current = await usableToken(await loadOauth(instanceId), rejected, binding);
    if (current.token) return current.token;
    // One refresh per instance and bound endpoint: a caller bound to another endpoint must not
    // join a refresh that was started under a different authorization (it makes its own, which
    // re-reads the row and refuses).
    const key = `${instanceId}\u0000${binding?.baseUrl ?? ''}`;
    let pending = refreshing.get(key);
    if (!pending) {
      // Not bound to this caller's signal: other callers may be waiting for the same refresh.
      pending = refresh(instanceId, rejected, binding).finally(() => refreshing.delete(key));
      refreshing.set(key, pending);
    }
    return signal ? abortable(pending, signal) : pending;
  }

  function tokenSource(
    instanceId: InstanceId,
    binding?: UpstreamTokenBinding,
  ): UpstreamAccessTokenSource {
    return { accessToken: (options) => accessToken(instanceId, binding, options) };
  }

  return { getStatus, begin, complete, disconnect, tokenSource, purgeExpiredFlows };
}

/** Expiry of a token response; null when the server gave none (used until it is rejected). */
function expiryOf(tokens: TokenSet, issuedAt: Date): Date | null {
  return tokens.expiresIn === undefined
    ? null
    : new Date(issuedAt.getTime() + tokens.expiresIn * 1000);
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new UpstreamError('aborted', 'Request was aborted'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
