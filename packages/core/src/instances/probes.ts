import type { ProbeResult, UpstreamTokenBinding } from '@zorma/connector-sdk';
import { instances } from '@zorma/db';
import { ErrorCode, Result, type InstanceId } from '@zorma/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import { fail, invalid, notFound } from './errors.ts';
import {
  accessFor,
  checkBaseUrl,
  checkCrossField,
  checkTarget,
  loadInAccess,
  loadRow,
  locate,
  openSecrets,
  parseWithSchema,
  rowTls,
  targetsFor,
  userInstanceSettings,
  withinUserRate,
  type AccessMode,
  type InstanceRow,
  type InstanceServiceDeps,
} from './internal.ts';
import { DEFAULT_PROBE_TIMEOUT_MS, runProbe } from './probe.ts';
import { normalizeTls, toUpstreamTls } from './tls.ts';
import type { InstanceError, TlsInput } from './types.ts';

export interface ProbeInstanceInput {
  connectorType: string;
  config: unknown;
  secrets: unknown;
  /** Default `{ mode: 'system' }`. */
  tls?: TlsInput;
}

/** The base URL of the configuration a client is built from, for binding its access tokens. */
function bindingOf(config: Record<string, unknown>): UpstreamTokenBinding {
  return typeof config.baseUrl === 'string' ? { baseUrl: config.baseUrl } : {};
}

export function createProbes(deps: InstanceServiceDeps, mode: AccessMode = 'admin') {
  const { db, connectors } = deps;
  const timeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  /**
   * Tests a connection before an instance exists. Persists nothing. A failed connection is a
   * successful call returning `{ ok: false, … }`; `Result.err` is for invalid input. For a user
   * (`owner` mode) creating must be switched on, and the base URL must pass the target-address
   * check (`validation_failed` on `config.baseUrl`).
   */
  async function probeInstance(
    actor: Actor,
    input: ProbeInstanceInput,
  ): Promise<Result<ProbeResult, InstanceError>> {
    const granted = accessFor(mode, actor);
    if (!granted.ok) return granted;
    const access = granted.value;
    if (access.ownerUserId !== null && !(await userInstanceSettings(deps)).enabled) {
      return fail(ErrorCode.Forbidden, 'Creating your own servers is switched off');
    }
    const def = connectors.get(input.connectorType);
    if (!def) return invalid('connectorType', 'Unknown connector type');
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
    // One unit of the user's budget covers the name resolution and the connection.
    const rate = await withinUserRate(deps, access, 'connection_test');
    if (!rate.ok) return rate;
    const target = await checkTarget(deps, access, config.value, { alreadyCounted: true });
    if (!target.ok) return target;
    const upstreamTls = toUpstreamTls(tls.value);
    if ((await targetsFor(deps, access.ownerUserId)) === 'public') upstreamTls.targets = 'public';
    return Result.ok(await runProbe(def, config.value, secrets.value, upstreamTls, timeoutMs));
  }

  /**
   * Probes a stored instance with its stored secrets and records the outcome in `last_test_*`,
   * plus the certificate a failed TLS check saw (offered in the settings, e.g. to re-pin a renewed
   * certificate); nothing else changes. A user-owned instance is probed under the target-address
   * policy: a refused address is a failed probe, recorded like any other.
   */
  async function probeRow(row: InstanceRow): Promise<Result<ProbeResult, InstanceError>> {
    const def = connectors.get(row.connectorTypeId);
    if (!def) return fail(ErrorCode.Internal, 'The connector of this instance is not available');
    const config = parseWithSchema(def.configSchema, row.config, 'config');
    if (!config.ok) return fail(ErrorCode.Internal, 'The stored configuration is invalid');
    const secrets = await openSecrets(deps, def, row);
    if (!secrets.ok) return secrets;

    const tls = rowTls(row, await targetsFor(deps, row.ownerUserId));
    const result = await runProbe(
      def,
      config.value,
      secrets.value,
      tls,
      timeoutMs,
      deps.accessTokens
        ? { accessTokens: deps.accessTokens(row.id, bindingOf(config.value)) }
        : undefined,
    );
    // Skip the write if the instance changed meanwhile: the result describes the old settings.
    await db
      .update(instances)
      .set({
        lastTestAt: sql`CURRENT_TIMESTAMP(3)`,
        lastTestOk: result.ok,
        lastTestError: result.ok ? null : result.message,
        tlsObservedFingerprintSha256: observedFingerprint(result),
      })
      .where(
        and(
          eq(instances.id, row.id),
          eq(instances.revision, row.revision),
          isNull(instances.deletedAt),
        ),
      );
    return Result.ok(result);
  }

  /** Tests a stored instance of the caller's set; see {@link probeRow}. */
  async function probeExisting(
    actor: Actor,
    instanceId: string,
  ): Promise<Result<ProbeResult, InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const row = await loadInAccess(db, guarded.value.id, guarded.value.access);
    if (!row || row.deletedAt) return notFound();
    const rate = await withinUserRate(deps, guarded.value.access, 'connection_test');
    if (!rate.ok) return rate;
    return probeRow(row);
  }

  /**
   * For the health-check job only (no actor, any live instance, admin-managed or user-owned): the
   * same probe as {@link probeExisting}. The result is stored on the row and must not be shown to
   * anybody by the caller.
   */
  async function probeForHealth(
    instanceId: InstanceId,
  ): Promise<Result<ProbeResult, InstanceError>> {
    const row = await loadRow(db, instanceId);
    if (!row || row.deletedAt) return notFound();
    return probeRow(row);
  }

  return { probeInstance, probeExisting, probeForHealth };
}

/** The certificate a failed TLS check saw, as stored bytes; null otherwise. */
function observedFingerprint(result: ProbeResult): Buffer | null {
  if (result.ok || result.kind !== 'tls') return null;
  const hex = result.observedFingerprintSha256?.replaceAll(':', '').toLowerCase();
  return hex && /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
}
