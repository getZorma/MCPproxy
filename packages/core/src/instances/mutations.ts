import { connectorEndpointKeys, type AnyConnectorDefinition } from '@zorma/connector-sdk';
import { bumpInstanceRevision, bumpPolicyEpoch, connectorTypes, instances } from '@zorma/db';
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
import { eq, sql } from 'drizzle-orm';
import type { MySqlUpdateSetSource } from 'drizzle-orm/mysql-core';
import type { Actor } from '../actor.ts';
import {
  abort,
  fail,
  forbidden,
  invalid,
  isAdmin,
  isDuplicateKey,
  notFound,
  reauthRequired,
} from './errors.ts';
import {
  checkBaseUrl,
  guardInstance,
  inTransaction,
  loadDto,
  loadRow,
  lockLive,
  parseWithSchema,
  recordInstanceEvent,
  rowTls,
  seal,
  tlsColumns,
  type InstanceRow,
  type InstanceServiceDeps,
} from './internal.ts';
import { runProbe, DEFAULT_PROBE_TIMEOUT_MS } from './probe.ts';
import { validateSlug } from './slug.ts';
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
   * Required exactly when an endpoint key of the connector changes (`baseUrl` unless the
   * connector declares `endpointKeys`); replaces the stored secrets.
   */
  secrets?: unknown;
  /** Required when an endpoint key changes. */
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

export function createMutations(deps: InstanceServiceDeps) {
  const { db, connectors } = deps;
  const timeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  async function createInstance(
    actor: Actor,
    input: CreateInstanceInput,
  ): Promise<Result<InstanceDto, InstanceError>> {
    if (!isAdmin(actor)) return forbidden();

    const def = connectors.get(input.connectorType);
    if (!def) return invalid('connectorType', 'Unknown connector type');
    const slug = validateSlug(input.slug);
    if (!slug.ok) return invalid('slug', slug.error);
    const displayName = checkDisplayName(input.displayName);
    if (!displayName.ok) return displayName;
    const config = parseWithSchema(def.configSchema, input.config, 'config');
    if (!config.ok) return config;
    const urlProblem = checkBaseUrl(config.value);
    if (urlProblem) return invalid('config.baseUrl', urlProblem);
    const secrets = parseWithSchema(def.secretSchema, input.secrets, 'secrets');
    if (!secrets.ok) return secrets;
    const tls = normalizeTls(input.tls ?? { mode: 'system' });
    if (!tls.ok) {
      return fail(ErrorCode.ValidationFailed, 'Invalid TLS settings', { fieldErrors: tls.error });
    }
    if (tls.value.mode === 'insecure' && !input.reauthenticated) {
      return reauthRequired('disable certificate verification');
    }

    const id = newId<InstanceId>();
    const sealed = await seal(deps, id, secrets.value);

    return inTransaction(db, async (tx) => {
      const [type] = await tx
        .select({ id: connectorTypes.id })
        .from(connectorTypes)
        .where(eq(connectorTypes.id, def.type))
        .limit(1);
      if (!type) abort(fail(ErrorCode.Internal, 'Connector catalogue has not been synced'));

      try {
        await tx.insert(instances).values({
          id,
          slug: slug.value,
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
        'instance.create',
        { id, slug: slug.value },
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
    });
  }

  async function updateInstance(
    actor: Actor,
    instanceId: string,
    input: UpdateInstanceInput,
  ): Promise<Result<InstanceDto, InstanceError>> {
    const guarded = guardInstance(actor, instanceId);
    if (!guarded.ok) return guarded;
    const id = guarded.value;

    let displayName: string | undefined;
    if (input.displayName !== undefined) {
      const checked = checkDisplayName(input.displayName);
      if (!checked.ok) return checked;
      displayName = checked.value;
    }

    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id);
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
      let addressChanged = false;
      if (input.config !== undefined) {
        const config = parseWithSchema(def.configSchema, input.config, 'config');
        if (!config.ok) abort(config);
        const urlProblem = checkBaseUrl(config.value);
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
          before.config = diff.before;
          after.config = diff.after;
        }
      }

      if (input.secrets !== undefined) {
        if (!addressChanged) {
          abort(invalid('secrets', 'Use secret rotation to replace the secret'));
        }
        const secrets = parseWithSchema(def.secretSchema, input.secrets, 'secrets');
        if (!secrets.ok) abort(secrets);
        const sealed = await seal(deps, id, secrets.value);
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
      await recordInstanceEvent(deps, tx, actor, 'instance.update', row, { before, after });
      return loadDto(tx, id);
    });
  }

  async function rotateSecrets(
    actor: Actor,
    instanceId: string,
    input: RotateSecretsInput,
  ): Promise<Result<InstanceDto, InstanceError>> {
    const guarded = guardInstance(actor, instanceId);
    if (!guarded.ok) return guarded;
    const id = guarded.value;
    if (!input.reauthenticated) return reauthRequired('rotate the secret');

    // Read and probe outside any transaction: the network call must not hold row locks.
    const row = await loadRow(db, id);
    if (!row || row.deletedAt) return notFound();
    const def = connectors.get(row.connectorTypeId);
    if (!def) return fail(ErrorCode.Internal, 'The connector of this instance is not available');
    const secrets = parseWithSchema(def.secretSchema, input.secrets, 'secrets');
    if (!secrets.ok) return secrets;
    const config = parseWithSchema(def.configSchema, row.config, 'config');
    if (!config.ok) return fail(ErrorCode.Internal, 'The stored configuration is invalid');

    const probe = await runProbe(def, config.value, secrets.value, rowTls(row), timeoutMs);
    if (!probe.ok) {
      return fail(
        probe.kind === 'timeout' ? ErrorCode.UpstreamTimeout : ErrorCode.UpstreamError,
        `The new secret was not accepted: ${probe.message}`,
        { probe },
      );
    }
    const sealed = await seal(deps, id, secrets.value);

    return inTransaction(db, async (tx) => {
      const current = await lockLive(tx, id);
      if (current.revision !== row.revision) {
        abort(fail(ErrorCode.Conflict, 'The instance changed while the secret was tested; retry'));
      }
      await tx
        .update(instances)
        .set({
          secretsCiphertext: sealed.ciphertext,
          secretsKeyId: sealed.keyId,
          secretsRotatedAt: sql`CURRENT_TIMESTAMP(3)`,
          lastTestAt: sql`CURRENT_TIMESTAMP(3)`,
          lastTestOk: true,
          lastTestError: null,
        })
        .where(eq(instances.id, id));
      await bumpInstanceRevision(tx, id);
      await recordInstanceEvent(deps, tx, actor, 'instance.rotate_secrets', current, {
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
    const guarded = guardInstance(actor, instanceId);
    if (!guarded.ok) return guarded;
    const id = guarded.value;
    const tls = normalizeTls(input);
    if (!tls.ok) {
      return fail(ErrorCode.ValidationFailed, 'Invalid TLS settings', { fieldErrors: tls.error });
    }

    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id);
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
      await recordInstanceEvent(deps, tx, actor, 'instance.set_tls', row, { before, after });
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
    const guarded = guardInstance(actor, instanceId);
    if (!guarded.ok) return guarded;
    const id = guarded.value;
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id);
      if (row.enabled === enabled) return loadDto(tx, id);
      if (enabled && !reauthenticated) abort(reauthRequired('enable the server again'));
      await tx.update(instances).set({ enabled }).where(eq(instances.id, id));
      await bumpPolicyEpoch(tx);
      await recordInstanceEvent(
        deps,
        tx,
        actor,
        enabled ? 'instance.enable' : 'instance.disable',
        row,
        {
          before: { enabled: row.enabled },
          after: { enabled },
        },
      );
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
    const guarded = guardInstance(actor, instanceId);
    if (!guarded.ok) return guarded;
    const id = guarded.value;
    if (!riskSchema.safeParse(maxRisk).success) return invalid('maxRisk', 'Unknown risk level');
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id);
      if (row.maxRisk === maxRisk) return loadDto(tx, id);
      if (compareRisk(maxRisk, row.maxRisk) > 0 && !reauthenticated) {
        abort(reauthRequired('raise the risk cap'));
      }
      await tx.update(instances).set({ maxRisk }).where(eq(instances.id, id));
      await bumpPolicyEpoch(tx);
      await recordInstanceEvent(deps, tx, actor, 'instance.set_max_risk', row, {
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
    const guarded = guardInstance(actor, instanceId);
    if (!guarded.ok) return guarded;
    const id = guarded.value;
    return inTransaction(db, async (tx) => {
      const row = await lockLive(tx, id);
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
      await recordInstanceEvent(deps, tx, actor, 'instance.delete', row, {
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
