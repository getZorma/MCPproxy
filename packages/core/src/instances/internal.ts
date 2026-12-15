import { isIP } from 'node:net';
import type { SealedSecret, SecretBox } from '@zorma/auth';
import {
  AddressNotAllowedError,
  assertUpstreamUrl,
  bareHost,
  isAddressNotAllowed,
  isUpstreamError,
  resolvePublicAddresses,
  type AnyConnectorDefinition,
  type HostResolver,
  type UpstreamAccessTokenSource,
  type UpstreamTokenBinding,
  type UpstreamTargets,
  type UpstreamTls,
} from '@zorma/connector-sdk';
import { connectorTypes, instances, type Database } from '@zorma/db';
import { ErrorCode, isUuid, Result, type InstanceId, type UserId } from '@zorma/shared';
import { and, eq, isNull, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { Actor } from '../actor.ts';
import type { AuditSink } from '../audit.ts';
import type { ConnectorRegistry } from '../connectors/registry.ts';
import { SETTING_DEFINITIONS } from '../settings/definitions.ts';
import { USER_INSTANCE_TARGET_TYPE } from '../user-instances/types.ts';
import { abort, fail, forbidden, isAdmin, notFound, TxAbort } from './errors.ts';
import type { NormalizedTls } from './tls.ts';
import type { InstanceDto, InstanceError } from './types.ts';

/** The admin settings that govern user-owned instances (`user_instances.*`). */
export interface UserInstanceSettings {
  enabled: boolean;
  maxPerUser: number;
  allowPrivateTargets: boolean;
}

export interface InstanceServiceDeps {
  db: Database;
  secretBox: SecretBox;
  audit: AuditSink;
  connectors: ConnectorRegistry;
  /** Connection test limit; default 10 seconds. */
  probeTimeoutMs?: number;
  /**
   * Current `user_instances.*` settings (the composition root reads the settings service). Only
   * consulted for user-owned instances. Default: the settings' defaults, which keep private
   * target addresses refused.
   */
  userInstanceSettings?: () => Promise<UserInstanceSettings>;
  /** Replaces the system resolver in the target check of user-supplied base URLs; for tests. */
  resolveHost?: HostResolver;
  /**
   * Abuse limit for what an ordinary user can make the gateway do: `false` refuses the action
   * with `rate_limited`. Consulted for user-owned instances only (never for administrators):
   * before every connection test a user triggers (each one is an outbound connection to a host
   * of the user's choosing) and before every creation (rows are kept, so creating and deleting
   * in a loop must not be free). Default: no limit.
   */
  userRateLimit?: (userId: UserId, action: UserInstanceAction) => Promise<boolean>;
  /**
   * Gateway-managed upstream access tokens of a stored instance (upstream OAuth, see
   * `../upstream-oauth`). Handed to the connector as `ClientRuntime.accessTokens` when a stored
   * instance is tested; the test before an instance exists gets none. `binding` carries the base
   * URL the tested client is built for (see `UpstreamTokenBinding`).
   */
  accessTokens?: (
    instanceId: InstanceId,
    binding?: UpstreamTokenBinding,
  ) => UpstreamAccessTokenSource;
  /**
   * The setting `audit.record_tool_arguments`, for the activity of user-owned instances (see
   * `AuditLogQueriesOptions`). Default: arguments shown.
   */
  recordToolArguments?: () => Promise<boolean>;
}

export type UserInstanceAction = 'connection_test' | 'create';

/** Applies {@link InstanceServiceDeps.userRateLimit}; a no-op for admin-managed instances. */
export async function withinUserRate(
  deps: Pick<InstanceServiceDeps, 'userRateLimit'>,
  access: InstanceAccess,
  action: UserInstanceAction,
): Promise<Result<void, InstanceError>> {
  if (access.ownerUserId === null || !deps.userRateLimit) return Result.ok(undefined);
  if (await deps.userRateLimit(access.ownerUserId, action)) return Result.ok(undefined);
  return fail(
    ErrorCode.RateLimited,
    action === 'create'
      ? 'Too many servers created in a short time; try again later'
      : 'Too many connection tests in a short time; try again in a minute',
  );
}

export type InstanceRow = typeof instances.$inferSelect;

/**
 * The two disjoint sets of instances. Every dashboard operation works on exactly one of them and
 * treats rows of the other as non-existent:
 *
 * - `admin`: instances with `owner_user_id IS NULL`, for administrators (and the system actor).
 * - `owner`: instances whose `owner_user_id` is the acting user, for that user, whatever role
 *   they hold.
 */
export type AccessMode = 'admin' | 'owner';

/** What one caller may touch: the admin-managed instances (`null`) or one user's own. */
export interface InstanceAccess {
  ownerUserId: UserId | null;
}

export function accessFor(mode: AccessMode, actor: Actor): Result<InstanceAccess, InstanceError> {
  if (mode === 'admin') return isAdmin(actor) ? Result.ok({ ownerUserId: null }) : forbidden();
  return actor.kind === 'user'
    ? Result.ok({ ownerUserId: actor.userId })
    : fail(ErrorCode.Forbidden, 'Only a signed-in user can manage their own servers');
}

/** True if `row` belongs to the set `access` describes. Strict: NULL only matches NULL. */
export function inAccess(row: Pick<InstanceRow, 'ownerUserId'>, access: InstanceAccess): boolean {
  return row.ownerUserId === access.ownerUserId;
}

/** The same rule as {@link inAccess}, as a query condition. */
export function accessCondition(access: InstanceAccess): SQL {
  return access.ownerUserId === null
    ? isNull(instances.ownerUserId)
    : eq(instances.ownerUserId, access.ownerUserId);
}

export async function userInstanceSettings(
  deps: Pick<InstanceServiceDeps, 'userInstanceSettings'>,
): Promise<UserInstanceSettings> {
  if (deps.userInstanceSettings) return deps.userInstanceSettings();
  return {
    enabled: SETTING_DEFINITIONS['user_instances.enabled'].default,
    maxPerUser: SETTING_DEFINITIONS['user_instances.max_per_user'].default,
    allowPrivateTargets: SETTING_DEFINITIONS['user_instances.allow_private_targets'].default,
  };
}

/**
 * Target-address policy for connections of an instance. Admin-managed instances are never
 * restricted (`undefined`); a user-owned one may only reach public addresses unless the setting
 * `user_instances.allow_private_targets` is on. Read for every connection build, so a changed
 * setting applies without touching the instances.
 */
export async function targetsFor(
  deps: Pick<InstanceServiceDeps, 'userInstanceSettings'>,
  ownerUserId: UserId | null,
): Promise<UpstreamTargets | undefined> {
  if (ownerUserId === null) return undefined;
  return (await userInstanceSettings(deps)).allowPrivateTargets ? 'any' : 'public';
}

/** Shown for a refused target; does not say whether the name resolved (no internal DNS oracle). */
export const TARGET_NOT_ALLOWED_MESSAGE =
  'This address cannot be used. The host must resolve to an address on the public internet; ' +
  'private, local and internal addresses are not allowed.';

/** Longest the up-front target check waits for the resolver. */
const TARGET_CHECK_TIMEOUT_MS = 5_000;

function targetRefused(
  field: string,
  message = TARGET_NOT_ALLOWED_MESSAGE,
): Result<never, InstanceError> {
  return fail(ErrorCode.ValidationFailed, message, {
    fieldErrors: { [`config.${field}`]: [message] },
  });
}

/** Config keys that hold a bare upstream host name (e-mail connector); `baseUrl` holds a URL. */
const HOST_CONFIG_KEYS = ['imapHost', 'smtpHost'] as const;

/**
 * Early check of the user-supplied upstream addresses of a config against the target-address
 * policy (create, update, connection test before creating): the host of `baseUrl` and the bare
 * hosts of connectors that connect over IMAP or SMTP (`imapHost`, `smtpHost`). An IP literal must
 * be public, a host name must resolve and every resolved address must be public. Fails with
 * `validation_failed` on the offending field. This is feedback for the form, not the
 * enforcement: every connection is checked again where it is opened (`@zorma/connector-sdk`,
 * `address-guard.ts`, and the e-mail connector's TLS policy), with the resolved address pinned.
 *
 * Resolving a name is work the gateway does on a user's behalf, so it counts against the user's
 * `connection_test` budget (`rate_limited` once spent) unless the caller counted already, and it
 * is bounded in time. A no-op for admin-managed instances and while private targets are allowed.
 */
export async function checkTarget(
  deps: Pick<InstanceServiceDeps, 'userInstanceSettings' | 'resolveHost' | 'userRateLimit'>,
  access: InstanceAccess,
  config: Record<string, unknown>,
  options: { alreadyCounted?: boolean } = {},
): Promise<Result<void, InstanceError>> {
  if ((await targetsFor(deps, access.ownerUserId)) !== 'public') return Result.ok(undefined);
  const targets: { field: string; hostname: string }[] = [];
  const baseUrl = config.baseUrl;
  if (typeof baseUrl === 'string') {
    try {
      targets.push({ field: 'baseUrl', hostname: new URL(baseUrl.trim()).hostname });
    } catch {
      return targetRefused('baseUrl', 'Base URL is not a valid absolute URL');
    }
  }
  for (const key of HOST_CONFIG_KEYS) {
    const value = config[key];
    if (typeof value === 'string' && value.trim() !== '') {
      targets.push({ field: key, hostname: value.trim() });
    }
  }
  let counted = options.alreadyCounted === true;
  for (const { field, hostname } of targets) {
    const literal = isIP(bareHost(hostname)) !== 0;
    if (!literal && !counted) {
      const rate = await withinUserRate(deps, access, 'connection_test');
      if (!rate.ok) return rate;
      counted = true;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        resolvePublicAddresses(hostname, deps.resolveHost ? { resolve: deps.resolveHost } : {}),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new AddressNotAllowedError()), TARGET_CHECK_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      if (!isAddressNotAllowed(error)) throw error;
      return targetRefused(field);
    } finally {
      clearTimeout(timer);
    }
  }
  return Result.ok(undefined);
}

/**
 * AAD that binds sealed secrets to their instance (`instance:<id>`, domain-separated from other
 * SecretBox users such as `totp:<userId>`). The single definition: the gateway's client cache
 * opens with this very function, so sealing and opening can never drift apart.
 */
export function instanceSecretAad(id: string): string {
  return `instance:${id}`;
}

/** Accepts a UUID in any case; null for anything else. */
export function parseInstanceId(value: string): InstanceId | null {
  return isUuid(value.toLowerCase()) ? (value.toLowerCase() as InstanceId) : null;
}

/** Drizzle transaction objects are structurally a `Database`; the cast keeps helper signatures simple. */
export async function inTransaction<T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
): Promise<Result<T, InstanceError>> {
  try {
    return Result.ok(await db.transaction((tx) => fn(tx as unknown as Database)));
  } catch (error) {
    if (error instanceof TxAbort) return Result.err(error.error);
    throw error;
  }
}

export async function loadRow(
  tx: Database,
  id: InstanceId,
  options: { lock?: boolean } = {},
): Promise<InstanceRow | undefined> {
  const query = tx.select().from(instances).where(eq(instances.id, id)).limit(1);
  const [row] = await (options.lock ? query.for('update') : query);
  return row;
}

export function seal(
  deps: InstanceServiceDeps,
  id: InstanceId,
  secrets: Record<string, unknown>,
): Promise<SealedSecret> {
  return deps.secretBox.seal(Buffer.from(JSON.stringify(secrets), 'utf8'), instanceSecretAad(id));
}

/** Decrypts and validates the stored secrets. Failures are reported without details. */
export async function openSecrets(
  deps: InstanceServiceDeps,
  def: AnyConnectorDefinition,
  row: InstanceRow,
): Promise<Result<Record<string, unknown>, InstanceError>> {
  if (!row.secretsCiphertext || !row.secretsKeyId) {
    return fail(ErrorCode.Conflict, 'The instance has no stored secrets');
  }
  let parsed: unknown;
  try {
    const plain = await deps.secretBox.open(
      { keyId: row.secretsKeyId, ciphertext: row.secretsCiphertext },
      instanceSecretAad(row.id),
    );
    parsed = JSON.parse(plain.toString('utf8'));
  } catch {
    return fail(ErrorCode.Internal, 'The stored secrets could not be decrypted');
  }
  const checked = def.secretSchema.safeParse(parsed);
  if (!checked.success) {
    return fail(
      ErrorCode.Conflict,
      'The stored secrets no longer match the connector; re-enter them',
    );
  }
  return Result.ok(checked.data as Record<string, unknown>);
}

/** TLS settings of a stored instance plus the target policy from {@link targetsFor}. */
export function rowTls(row: InstanceRow, targets: UpstreamTargets | undefined): UpstreamTls {
  const tls: UpstreamTls = { mode: row.tlsMode };
  if (row.tlsCaPem) tls.caPem = row.tlsCaPem;
  if (row.tlsFingerprintSha256) tls.fingerprintSha256 = row.tlsFingerprintSha256.toString('hex');
  if (targets === 'public') tls.targets = 'public';
  return tls;
}

export function tlsColumns(tls: NormalizedTls) {
  return {
    tlsMode: tls.mode,
    tlsCaPem: tls.caPem,
    tlsFingerprintSha256: tls.fingerprint,
  };
}

/** Validates against a zod object schema; maps issues to `prefix.field` messages. */
export function parseWithSchema(
  schema: z.ZodObject,
  value: unknown,
  prefix: 'config' | 'secrets',
): Result<Record<string, unknown>, InstanceError> {
  const result = schema.safeParse(value);
  if (result.success) return Result.ok(result.data as Record<string, unknown>);
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.length > 0 ? `${prefix}.${issue.path.map(String).join('.')}` : prefix;
    (fieldErrors[key] ??= []).push(issue.message);
  }
  return fail(ErrorCode.ValidationFailed, `Invalid ${prefix}`, { fieldErrors });
}

/**
 * The connector's cross-field rules (`ConnectorDefinition.checkInput`) for config and secrets that
 * each passed their schema. Fails with `validation_failed` and the connector's field messages.
 */
export function checkCrossField(
  def: AnyConnectorDefinition,
  config: Record<string, unknown>,
  secrets: Record<string, unknown>,
): Result<void, InstanceError> {
  const problems = def.checkInput?.(config, secrets);
  if (!problems || Object.keys(problems).length === 0) return Result.ok(undefined);
  return fail(ErrorCode.ValidationFailed, 'The settings do not fit together', {
    fieldErrors: problems,
  });
}

/**
 * Upstream URLs must be `https://` (or `http://` for a connector with `allowPlainHttp`) without
 * embedded credentials. Connectors keep their endpoint in `config.baseUrl`; a connector without
 * that key is not checked. The rule itself is `assertUpstreamUrl` from `@zorma/connector-sdk`
 * (the one place that refuses plain `http://`); this applies it to dashboard input on create,
 * update and probe, and the SDK's HTTP transport applies it again to every outgoing request.
 */
export function checkBaseUrl(
  def: Pick<AnyConnectorDefinition, 'allowPlainHttp'>,
  config: Record<string, unknown>,
): string | null {
  const value = config.baseUrl;
  if (value === undefined) return null;
  if (typeof value !== 'string') return 'Base URL must be a string';
  const allowHttp = def.allowPlainHttp === true;
  try {
    assertUpstreamUrl(value, { allowHttp });
  } catch (error) {
    if (!isUpstreamError(error)) throw error;
    return error.message.startsWith('Upstream URL must use https')
      ? allowHttp
        ? 'Base URL must use https:// or http://'
        : 'Base URL must use https://'
      : error.message.replace(/^Upstream URL/, 'Base URL');
  }
  return null;
}

export interface InstanceJoinRow {
  instance: InstanceRow;
  connectorDisplayName: string;
}

export async function loadWithType(
  db: Database,
  where: SQL | undefined,
): Promise<InstanceJoinRow | undefined> {
  const [row] = await db
    .select({ instance: instances, connectorDisplayName: connectorTypes.displayName })
    .from(instances)
    .innerJoin(connectorTypes, eq(instances.connectorTypeId, connectorTypes.id))
    .where(where)
    .limit(1);
  return row;
}

export function toDto(row: InstanceRow, connectorDisplayName: string): InstanceDto {
  const lastTest =
    row.lastTestAt && row.lastTestOk !== null
      ? { at: row.lastTestAt, ok: row.lastTestOk, error: row.lastTestError }
      : null;
  return {
    id: row.id,
    slug: row.slug,
    ownerUserId: row.ownerUserId,
    connectorType: row.connectorTypeId,
    connectorDisplayName,
    displayName: row.displayName,
    config: row.config,
    enabled: row.enabled,
    maxRisk: row.maxRisk,
    revision: row.revision,
    tls: {
      mode: row.tlsMode,
      caPem: row.tlsCaPem,
      fingerprintSha256: row.tlsFingerprintSha256?.toString('hex') ?? null,
      observedFingerprintSha256: row.tlsObservedFingerprintSha256?.toString('hex') ?? null,
    },
    secretSet: row.secretsCiphertext !== null,
    secretsRotatedAt: row.secretsCiphertext !== null ? row.secretsRotatedAt : null,
    lastTest,
    health: lastTest === null ? 'unknown' : lastTest.ok ? 'ok' : 'failing',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  };
}

export async function loadDto(db: Database, id: InstanceId): Promise<InstanceDto> {
  const found = await loadWithType(db, eq(instances.id, id));
  if (!found) throw new Error('Instance vanished inside its transaction');
  return toDto(found.instance, found.connectorDisplayName);
}

/**
 * Records the audit event of an instance mutation with the open transaction, so a failure rolls
 * the change back. `verb` is the part after the dot (`create`, `set_tls`, …): admin-managed
 * instances are recorded as `instance.<verb>` on target type `instance`, user-owned ones as
 * `user_instance.<verb>` on `user_instance`, which is what lets the audit queries show
 * administrators only that such an event happened.
 */
export function recordInstanceEvent(
  deps: Pick<InstanceServiceDeps, 'audit'>,
  tx: Database,
  actor: Actor,
  verb: string,
  row: Pick<InstanceRow, 'id' | 'slug' | 'ownerUserId'>,
  diff: unknown,
): Promise<void> {
  const targetType = row.ownerUserId === null ? 'instance' : USER_INSTANCE_TARGET_TYPE;
  return deps.audit.recordAdminEvent(
    {
      actor,
      action: `${targetType}.${verb}`,
      targetType,
      targetId: row.id,
      targetLabel: row.slug,
      diff,
    },
    tx,
  );
}

/** The instance a mutation or query works on, and the set it was found in. */
export interface Located {
  id: InstanceId;
  access: InstanceAccess;
}

/**
 * Permission check and id resolution shared by every operation on an existing instance.
 * Administrators address instances by UUID; owners by UUID or slug. The result only says which
 * row to look at: whether it exists, is live and belongs to the caller's set is decided by
 * {@link lockLive} / {@link loadInAccess}, under the lock where one is taken.
 */
export async function locate(
  db: Database,
  mode: AccessMode,
  actor: Actor,
  idOrSlug: string,
): Promise<Result<Located, InstanceError>> {
  const access = accessFor(mode, actor);
  if (!access.ok) return access;
  const id = parseInstanceId(idOrSlug);
  if (id) return Result.ok({ id, access: access.value });
  if (mode === 'admin') return notFound();
  const [row] = await db
    .select({ id: instances.id })
    .from(instances)
    .where(and(eq(instances.slug, idOrSlug), accessCondition(access.value)))
    .limit(1);
  return row ? Result.ok({ id: row.id, access: access.value }) : notFound();
}

/** The row if it exists and belongs to the caller's set (soft-deleted rows included). */
export async function loadInAccess(
  db: Database,
  id: InstanceId,
  access: InstanceAccess,
): Promise<InstanceRow | undefined> {
  const row = await loadRow(db, id);
  return row && inAccess(row, access) ? row : undefined;
}

/**
 * Locks the row; aborts the transaction with the uniform "not found" when it is missing,
 * soft-deleted or outside the caller's set (somebody else's, or admin-managed for an owner).
 */
export async function lockLive(
  tx: Database,
  id: InstanceId,
  access: InstanceAccess,
): Promise<InstanceRow> {
  const row = await loadRow(tx, id, { lock: true });
  if (!row || row.deletedAt || !inAccess(row, access)) abort(notFound());
  return row;
}
