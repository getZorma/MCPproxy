import { connectorEndpointKeys, type AnyConnectorDefinition } from '@zorma/connector-sdk';
import {
  bumpInstanceRevision,
  bumpPolicyEpoch,
  connectorTypes,
  instances,
  users,
  type Database,
} from '@zorma/db';
import {
  compareRisk,
  ErrorCode,
  newId,
  Result,
  riskSchema,
  type InstanceId,
  type Risk,
} from '@zorma/shared';
import { createHash } from 'node:crypto';
import { and, count, eq, isNull, sql } from 'drizzle-orm';
import type { MySqlUpdateSetSource } from 'drizzle-orm/mysql-core';
import type { Actor } from '../actor.ts';
import { isOAuthInstance, oauthBindingChanged } from '../upstream-oauth/config.ts';
import { wipeUpstreamOAuth } from '../upstream-oauth/store.ts';
import { abort, fail, invalid, isDuplicateKey, notFound, reauthRequired } from './errors.ts';
import {
  accessFor,
  checkBaseUrl,
  checkCrossField,
  checkTarget,
  inTransaction,
  loadDto,
  loadInAccess,
  locate,
  lockLive,
  openSecrets,
  parseWithSchema,
  recordInstanceEvent,
  rowTls,
  seal,
  targetsFor,
  tlsColumns,
  userInstanceSettings,
  withinUserRate,
  type AccessMode,
  type InstanceRow,
  type InstanceServiceDeps,
} from './internal.ts';
import { runProbe, DEFAULT_PROBE_TIMEOUT_MS } from './probe.ts';
import { userSlug, validateSlug, validateSlugPrefix } from './slug.ts';
import { normalizeTls } from './tls.ts';
import type { InstanceDto, InstanceError, TlsInput } from './types.ts';

export interface CreateInstanceInput {
  connectorType: string;
  slug: string;
  displayName: string;
  config: unknown;
  secrets: unknown;
  /** Default `{ mode: 'system' }`. */
  tls?: TlsInput;
  /** Default `destructive` (no cap). */
  maxRisk?: Risk;
  /** Default true. */
  enabled?: boolean;
  /** The caller verified password and TOTP recently; required for `tls.mode = 'insecure'`. */
  reauthenticated: boolean;
}

export interface UpdateInstanceInput {
  displayName?: string;
  /** Replaces the whole config. */
  config?: unknown;
  /**
   * Required when an endpoint key of the connector changes (`baseUrl` unless the connector
   * declares `endpointKeys`); replaces the stored secrets. A connector with cross-field rules
   * (`checkInput`) also takes them with any other config change; otherwise they are refused.
   */
  secrets?: unknown;
  /** Required when an endpoint key changes and whenever secrets are passed. */
  reauthenticated: boolean;
}

export interface RotateSecretsInput {
  secrets: unknown;
  reauthenticated: boolean;
}

export interface SetTlsInput extends TlsInput {
  /** Required for every change of mode, CA or pinned fingerprint (a no-op needs none). */
  reauthenticated: boolean;
}

const DISPLAY_NAME_MAX = 255;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function checkDisplayName(raw: string): Result<string, InstanceError> {
  const name = raw.trim();
  if (name.length === 0) return invalid('displayName', 'Display name is required');
  if (name.length > DISPLAY_NAME_MAX) {
    return invalid('displayName', `Display name must be at most ${DISPLAY_NAME_MAX} characters`);
  }
  return Result.ok(name);
}

/** TLS settings for the audit diff: no PEM body, only its hash. */
function tlsAudit(row: Pick<InstanceRow, 'tlsMode' | 'tlsCaPem' | 'tlsFingerprintSha256'>) {
  return {
    mode: row.tlsMode,
    caPemSha256: row.tlsCaPem ? sha256Hex(row.tlsCaPem) : null,
    fingerprintSha256: row.tlsFingerprintSha256?.toString('hex') ?? null,
  };
}

function changedKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      b[key] = before[key];
      a[key] = after[key];
    }
  }
  return { before: b, after: a };
}

/** A generated slug collided with an existing one; the creation is retried with a new suffix. */
class SlugCollision extends Error {}

/** How often a user-owned creation retries with a fresh random suffix before giving up. */
const USER_SLUG_ATTEMPTS = 5;

/**
 * Whether any of the connector's endpoint keys differs. A missing key equals `undefined`; the
 * values are strings, numbers or booleans, so `===` is value equality.
 */
function endpointChanged(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return keys.some((key) => before[key] !== after[key]);
}

/**
 * What the connector says a config change loosens, if anything. A connector that throws is
 * treated as having loosened something: the safe answer is to ask for re-authentication.
 */
function configLoosening(
  def: AnyConnectorDefinition,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string | undefined {
  if (!def.configLoosening) return undefined;
  try {
    return def.configLoosening(before, after);
  } catch {
    return 'change this configuration';
  }
}

/**
 * The mutations of one set of instances (see `AccessMode`): `admin` for the instance service of
 * administrators, `owner` for a user's own instances. The logic is the same; what differs is who
 * may call, which rows exist for the caller, how a new slug comes about, the personal limit and
 * the target-address check of user-supplied base URLs.
 */
export function createMutations(deps: InstanceServiceDeps, mode: AccessMode = 'admin') {
  const { db, connectors } = deps;
  const timeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  /**
   * `admin`: `input.slug` is the slug. `owner`: `input.slug` is an optional prefix and the slug is
   * `<prefix>-<random suffix>`; the instance is owned by the actor, creating must be switched on
   * (`user_instances.enabled`) and the actor must be below `user_instances.max_per_user`.
   */
  async function createInstance(
    actor: Actor,
    input: Omit<CreateInstanceInput, 'slug'> & { slug?: string | undefined },
  ): Promise<Result<InstanceDto, InstanceError>> {
    const granted = accessFor(mode, actor);
    if (!granted.ok) return granted;
    const access = granted.value;
    const owner = access.ownerUserId;
    const limits = owner === null ? null : await userInstanceSettings(deps);
    if (limits && !limits.enabled) {
      return fail(ErrorCode.Forbidden, 'Creating your own servers is switched off');
    }

    const def = connectors.get(input.connectorType);
    if (!def) return invalid('connectorType', 'Unknown connector type');
    const slug =
      owner === null
        ? validateSlug(input.slug ?? '')
        : validateSlugPrefix(input.slug, input.connectorType);
    if (!slug.ok) return invalid('slug', slug.error);
    const displayName = checkDisplayName(input.displayName);
    if (!displayName.ok) return displayName;
    const config = parseWithSchema(def.configSchema, input.config, 'config');
    if (!config.ok) return config;
    const urlProblem = checkBaseUrl(def, config.value);
    if (urlProblem) return invalid('config.baseUrl', urlProblem);
    const secrets = parseWithSchema(def.secretSchema, input.secrets, 'secrets');
    if (!secrets.ok) return secrets;
    const consistent = checkCrossField(def, config.value, secrets.value);
    if (!consistent.ok) return consistent;
    const tls = normalizeTls(input.tls ?? { mode: 'system' });
    if (!tls.ok) {
      return fail(ErrorCode.ValidationFailed, 'Invalid TLS settings', { fieldErrors: tls.error });
    }
    if (tls.value.mode === 'insecure' && !input.reauthenticated) {
      return reauthRequired('disable certificate verification');
    }
    // Last, after everything that costs nothing: the target check may resolve a name.
    const target = await checkTarget(deps, access, config.value);
    if (!target.ok) return target;

    const rate = await withinUserRate(deps, access, 'create');
    if (!rate.ok) return rate;

    const id = newId<InstanceId>();
    const sealed = await seal(deps, id, secrets.value);

    const insert = async (tx: Database, finalSlug: string): Promise<InstanceDto> => {
      const [type] = await tx
        .select({ id: connectorTypes.id })
        .from(connectorTypes)
        .where(eq(connectorTypes.id, def.type))
        .limit(1);
      if (!type) abort(fail(ErrorCode.Internal, 'Connector catalogue has not been synced'));

      if (owner !== null && limits) {
        // Lock the owner's row: creations of one user run one after the other, so two parallel
        // requests cannot both pass the count below.
        const [user] = await tx
          .select({ status: users.status })
          .from(users)
          .where(eq(users.id, owner))
          .for('update');
        if (!user || user.status !== 'active') {
          abort(fail(ErrorCode.Forbidden, 'This account cannot create servers'));
        }
        const [used] = await tx
          .select({ n: count() })
          .from(instances)
          .where(and(eq(instances.ownerUserId, owner), isNull(instances.deletedAt)));
        if (Number(used?.n ?? 0) >= limits.maxPerUser) {
          abort(
            fail(
              ErrorCode.Conflict,
              `You have reached the limit of ${limits.maxPerUser} servers; delete one you no longer need`,
            ),
          );
        }
      }

      try {
        await tx.insert(instances).values({
          id,
          slug: finalSlug,
          ownerUserId: owner,
          connectorTypeId: def.type,
          displayName: displayName.value,
          config: config.value,
          secretsCiphertext: sealed.ciphertext,
          secretsKeyId: sealed.keyId,
          secretsRotatedAt: sql`CURRENT_TIMESTAMP(3)`,
          ...tlsColumns(tls.value),
          enabled: input.enabled ?? true,
          maxRisk: input.maxRisk ?? 'destructive',
          createdBy: actor.kind === 'user' ? actor.userId : null,
        });
      } catch (error) {
        if (isDuplicateKey(error)) {
          if (owner !== null) throw new SlugCollision();
          abort(
            fail(ErrorCode.Conflict, 'This slug is already taken', {
              fieldErrors: { slug: ['This slug is already taken (slugs are never reused)'] },
            }),
          );
        }
        throw error;
      }

      await recordInstanceEvent(
        deps,
        tx,
        actor,
        'create',
        { id, slug: finalSlug, ownerUserId: owner },
        {
          after: {
            connectorType: def.type,
            displayName: displayName.value,
            config: config.value,
            tls: tlsAudit({
              tlsMode: tls.value.mode,
              tlsCaPem: tls.value.caPem,
              tlsFingerprintSha256: tls.value.fingerprint,
            }),
            enabled: input.enabled ?? true,
            maxRisk: input.maxRisk ?? 'destructive',
            secretSet: true,
          },
        },
      );
      return loadDto(tx, id);
    };

    const attempt = (finalSlug: string) => inTransaction(db, (tx) => insert(tx, finalSlug));
    if (owner === null) return attempt(slug.value);
    // A user never chooses the full slug: nobody can collide with, or probe for, somebody else's.
    for (let n = 1; ; n++) {
      try {
        return await attempt(userSlug(slug.value));
      } catch (error) {
        if (!(error instanceof SlugCollision)) throw error;
        if (n >= USER_SLUG_ATTEMPTS) {
          return fail(ErrorCode.Internal, 'Could not create the server; try again');
        }
      }
    }
  }

  async function updateInstance(
    actor: Actor,
    instanceId: string,
    input: UpdateInstanceInput,
  ): Promise<Result<InstanceDto, InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const { id, access } = guarded.value;

    let displayName: string | undefined;
    if (input.displayName !== undefined) {
      const checked = checkDisplayName(input.displayName);
      if (!checked.ok) return checked;
      displayName = checked.value;
    }

    // A new base URL of a user-owned instance is checked against the target-address policy
    // before the transaction: resolving a name must not happen while the row is locked. Input
    // that does not validate is reported by the transaction below.
    if (input.config !== undefined && access.ownerUserId !== null) {
      const current = await loadInAccess(db, id, access);
      const currentDef = current && connectors.get(current.connectorTypeId);
      const parsed = currentDef
        ? parseWithSchema(currentDef.configSchema, input.config, 'config')
        : undefined;
      if (current && parsed?.ok && parsed.value.baseUrl !== current.config.baseUrl) {
        const target = await checkTarget(deps, access, parsed.value);
        if (!target.ok) return target;
      }
    }

    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id, access);
      const def = connectors.get(row.connectorTypeId);
      if (!def) abort(fail(ErrorCode.Internal, 'The connector of this instance is not available'));

      const set: MySqlUpdateSetSource<typeof instances> = {};
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};

      if (displayName !== undefined && displayName !== row.displayName) {
        set.displayName = displayName;
        before.displayName = row.displayName;
        after.displayName = displayName;
      }

      // Wording for a base-URL connector stays as it always was.
      const endpointKeys = connectorEndpointKeys(def);
      const address =
        endpointKeys.length === 1 && endpointKeys[0] === 'baseUrl' ? 'base URL' : 'server address';
      let secretsReplaced = false;
      let newConfig: Record<string, unknown> | undefined;
      let addressChanged = false;
      if (input.config !== undefined) {
        const config = parseWithSchema(def.configSchema, input.config, 'config');
        if (!config.ok) abort(config);
        const urlProblem = checkBaseUrl(def, config.value);
        if (urlProblem) abort(invalid('config.baseUrl', urlProblem));
        const diff = changedKeys(row.config, config.value);
        const configChanged = Object.keys(diff.after).length > 0;
        addressChanged = endpointChanged(row.config, config.value, endpointKeys);

        const loosening = configLoosening(def, row.config, config.value);
        if (loosening && !input.reauthenticated) abort(reauthRequired(loosening));

        if (addressChanged) {
          if (!input.reauthenticated) abort(reauthRequired(`change the ${address}`));
          if (input.secrets === undefined) {
            abort(invalid('secrets', `Re-enter the secret when changing the ${address}`));
          }
        }
        if (configChanged) {
          set.config = config.value;
          newConfig = config.value;
          before.config = diff.before;
          after.config = diff.after;
        }
      }

      let newSecrets: Record<string, unknown> | undefined;
      if (input.secrets !== undefined) {
        // New secrets come with a config change only (a change of the credential alone is a
        // rotation, which tests the new secret first): required with a new server address. A
        // connector with cross-field rules also takes them with any other config change, e.g. a
        // switch of the authentication mode that needs another secret.
        if (!addressChanged && !(def.checkInput && newConfig)) {
          abort(invalid('secrets', 'Use secret rotation to replace the secret'));
        }
        if (!input.reauthenticated) abort(reauthRequired('change the credential'));
        const secrets = parseWithSchema(def.secretSchema, input.secrets, 'secrets');
        if (!secrets.ok) abort(secrets);
        newSecrets = secrets.value;
      }

      // Config and secrets must fit together after the change (the connector's cross-field
      // rules), whichever of the two changed; the stored side is opened for the check.
      if (def.checkInput && newConfig) {
        let secretsAfter = newSecrets;
        if (!secretsAfter) {
          const stored = await openSecrets(deps, def, row);
          if (!stored.ok) abort(stored);
          secretsAfter = stored.value;
        }
        const consistent = checkCrossField(def, newConfig, secretsAfter);
        if (!consistent.ok) abort(consistent);
      }

      if (newSecrets) {
        const sealed = await seal(deps, id, newSecrets);
        set.secretsCiphertext = sealed.ciphertext;
        set.secretsKeyId = sealed.keyId;
        set.secretsRotatedAt = sql`CURRENT_TIMESTAMP(3)`;
        secretsReplaced = true;
        after.secrets = 'replaced';
      }

      if (Object.keys(set).length === 0) return loadDto(tx, id);

      if (set.config) {
        // The stored test result no longer describes the new settings.
        set.lastTestAt = null;
        set.lastTestOk = null;
        set.lastTestError = null;
      }
      await tx.update(instances).set(set).where(eq(instances.id, id));
      if (set.config || secretsReplaced) await bumpInstanceRevision(tx, id);
      // An upstream authorization belongs to one server and one client: a token issued for the
      // old base URL, auth mode or client must never be sent anywhere else.
      if (secretsReplaced || (newConfig && oauthBindingChanged(row.config, newConfig))) {
        await wipeUpstreamOAuth(tx, id);
      }
      await recordInstanceEvent(deps, tx, actor, 'update', row, { before, after });
      return loadDto(tx, id);
    });
  }

  async function rotateSecrets(
    actor: Actor,
    instanceId: string,
    input: RotateSecretsInput,
  ): Promise<Result<InstanceDto, InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const { id, access } = guarded.value;
    if (!input.reauthenticated) return reauthRequired('rotate the secret');

    // Read and probe outside any transaction: the network call must not hold row locks.
    const row = await loadInAccess(db, id, access);
    if (!row || row.deletedAt) return notFound();
    const def = connectors.get(row.connectorTypeId);
    if (!def) return fail(ErrorCode.Internal, 'The connector of this instance is not available');
    const secrets = parseWithSchema(def.secretSchema, input.secrets, 'secrets');
    if (!secrets.ok) return secrets;
    const config = parseWithSchema(def.configSchema, row.config, 'config');
    if (!config.ok) return fail(ErrorCode.Internal, 'The stored configuration is invalid');
    const consistent = checkCrossField(def, config.value, secrets.value);
    if (!consistent.ok) return consistent;

    // An instance with upstream OAuth has no secret a connection test could check on its own
    // (the client secret is only used in an authorization, and the stored tokens go with the
    // rotation), so it is not tested here; the next authorization uses the new secret.
    const oauth = isOAuthInstance(row);
    if (!oauth) {
      const rate = await withinUserRate(deps, access, 'connection_test');
      if (!rate.ok) return rate;
      const tls = rowTls(row, await targetsFor(deps, row.ownerUserId));
      const probe = await runProbe(def, config.value, secrets.value, tls, timeoutMs);
      if (!probe.ok) {
        return fail(
          probe.kind === 'timeout' ? ErrorCode.UpstreamTimeout : ErrorCode.UpstreamError,
          `The new secret was not accepted: ${probe.message}`,
          { probe },
        );
      }
    }
    const sealed = await seal(deps, id, secrets.value);

    return inTransaction(db, async (tx) => {
      const current = await lockLive(tx, id, access);
      if (current.revision !== row.revision) {
        abort(fail(ErrorCode.Conflict, 'The instance changed while the secret was tested; retry'));
      }
      await tx
        .update(instances)
        .set({
          secretsCiphertext: sealed.ciphertext,
          secretsKeyId: sealed.keyId,
          secretsRotatedAt: sql`CURRENT_TIMESTAMP(3)`,
          ...(oauth
            ? { lastTestAt: null, lastTestOk: null, lastTestError: null }
            : { lastTestAt: sql`CURRENT_TIMESTAMP(3)`, lastTestOk: true, lastTestError: null }),
        })
        .where(eq(instances.id, id));
      await bumpInstanceRevision(tx, id);
      // Tokens obtained with the old client secret go with it.
      await wipeUpstreamOAuth(tx, id);
      await recordInstanceEvent(deps, tx, actor, 'rotate_secrets', current, {
        after: { secrets: 'rotated' },
      });
      return loadDto(tx, id);
    });
  }

  async function setTls(
    actor: Actor,
    instanceId: string,
    input: SetTlsInput,
  ): Promise<Result<InstanceDto, InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const { id, access } = guarded.value;
    const tls = normalizeTls(input);
    if (!tls.ok) {
      return fail(ErrorCode.ValidationFailed, 'Invalid TLS settings', { fieldErrors: tls.error });
    }

    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id, access);
      const next = {
        tlsMode: tls.value.mode,
        tlsCaPem: tls.value.caPem,
        tlsFingerprintSha256: tls.value.fingerprint,
      };
      const before = tlsAudit(row);
      const after = tlsAudit(next);
      if (JSON.stringify(before) === JSON.stringify(after)) return loadDto(tx, id);
      // The TLS settings are the trust anchor for the upstream secret: whoever changes the mode,
      // the CA or the pinned fingerprint decides which server receives the API token.
      if (!input.reauthenticated) {
        abort(
          reauthRequired(
            tls.value.mode === 'insecure'
              ? 'disable certificate verification'
              : 'change the certificate trust settings',
          ),
        );
      }

      await tx
        .update(instances)
        .set({
          ...next,
          lastTestAt: null,
          lastTestOk: null,
          lastTestError: null,
          tlsObservedFingerprintSha256: null,
        })
        .where(eq(instances.id, id));
      await bumpInstanceRevision(tx, id);
      await recordInstanceEvent(deps, tx, actor, 'set_tls', row, { before, after });
      return loadDto(tx, id);
    });
  }

  /**
   * Enabling a disabled instance brings every grant on it back at once, so it needs
   * `reauthenticated`; disabling (the emergency stop) does not.
   */
  async function setEnabled(
    actor: Actor,
    instanceId: string,
    enabled: boolean,
    reauthenticated = false,
  ): Promise<Result<InstanceDto, InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const { id, access } = guarded.value;
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id, access);
      if (row.enabled === enabled) return loadDto(tx, id);
      if (enabled && !reauthenticated) abort(reauthRequired('enable the server again'));
      await tx.update(instances).set({ enabled }).where(eq(instances.id, id));
      await bumpPolicyEpoch(tx);
      await recordInstanceEvent(deps, tx, actor, enabled ? 'enable' : 'disable', row, {
        before: { enabled: row.enabled },
        after: { enabled },
      });
      return loadDto(tx, id);
    });
  }

  /**
   * Raising the cap re-activates every grant above the old cap at once, so it needs
   * `reauthenticated`; lowering it (the emergency path) does not.
   */
  async function setMaxRisk(
    actor: Actor,
    instanceId: string,
    maxRisk: Risk,
    reauthenticated = false,
  ): Promise<Result<InstanceDto, InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const { id, access } = guarded.value;
    if (!riskSchema.safeParse(maxRisk).success) return invalid('maxRisk', 'Unknown risk level');
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id, access);
      if (row.maxRisk === maxRisk) return loadDto(tx, id);
      if (compareRisk(maxRisk, row.maxRisk) > 0 && !reauthenticated) {
        abort(reauthRequired('raise the risk cap'));
      }
      await tx.update(instances).set({ maxRisk }).where(eq(instances.id, id));
      await bumpPolicyEpoch(tx);
      await recordInstanceEvent(deps, tx, actor, 'set_max_risk', row, {
        before: { maxRisk: row.maxRisk },
        after: { maxRisk },
      });
      return loadDto(tx, id);
    });
  }

  /** Wipes the secrets and disables the instance. The row and its slug stay reserved forever. */
  async function softDelete(
    actor: Actor,
    instanceId: string,
  ): Promise<Result<InstanceDto, InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const { id, access } = guarded.value;
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id, access);
      await tx
        .update(instances)
        .set({
          secretsCiphertext: null,
          secretsKeyId: null,
          secretsRotatedAt: null,
          enabled: false,
          deletedAt: sql`CURRENT_TIMESTAMP(3)`,
        })
        .where(eq(instances.id, id));
      await bumpInstanceRevision(tx, id);
      await bumpPolicyEpoch(tx);
      // Upstream OAuth tokens are secrets as well: they go with the instance.
      await wipeUpstreamOAuth(tx, id);
      await recordInstanceEvent(deps, tx, actor, 'delete', row, {
        before: { enabled: row.enabled, secretSet: true },
        after: { deleted: true, enabled: false, secretSet: false },
      });
      return loadDto(tx, id);
    });
  }

  return {
    createInstance,
    updateInstance,
    rotateSecrets,
    setTls,
    setEnabled,
    setMaxRisk,
    softDelete,
  };
}

export type InstanceMutations = ReturnType<typeof createMutations>;
