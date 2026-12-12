import type { ProbeResult } from '@zorma/connector-sdk';
import { instances } from '@zorma/db';
import { ErrorCode, Result } from '@zorma/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import { fail, forbidden, invalid, isAdmin, notFound } from './errors.ts';
import {
  checkBaseUrl,
  guardInstance,
  loadRow,
  openSecrets,
  parseWithSchema,
  rowTls,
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

export function createProbes(deps: InstanceServiceDeps) {
  const { db, connectors } = deps;
  const timeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  /**
   * Tests a connection before an instance exists. Persists nothing. A failed connection is a
   * successful call returning `{ ok: false, … }`; `Result.err` is for invalid input.
   */
  async function probeInstance(
    actor: Actor,
    input: ProbeInstanceInput,
  ): Promise<Result<ProbeResult, InstanceError>> {
    if (!isAdmin(actor)) return forbidden();
    const def = connectors.get(input.connectorType);
    if (!def) return invalid('connectorType', 'Unknown connector type');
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
    return Result.ok(
      await runProbe(def, config.value, secrets.value, toUpstreamTls(tls.value), timeoutMs),
    );
  }

  /**
   * Tests a stored instance with its stored secrets and records the outcome in `last_test_*`,
   * plus the certificate a failed TLS check saw (offered in the settings, e.g. to re-pin a renewed
   * certificate); nothing else changes.
   */
  async function probeExisting(
    actor: Actor,
    instanceId: string,
  ): Promise<Result<ProbeResult, InstanceError>> {
    const guarded = guardInstance(actor, instanceId);
    if (!guarded.ok) return guarded;
    const row = await loadRow(db, guarded.value);
    if (!row || row.deletedAt) return notFound();
    const def = connectors.get(row.connectorTypeId);
    if (!def) return fail(ErrorCode.Internal, 'The connector of this instance is not available');
    const config = parseWithSchema(def.configSchema, row.config, 'config');
    if (!config.ok) return fail(ErrorCode.Internal, 'The stored configuration is invalid');
    const secrets = await openSecrets(deps, def, row);
    if (!secrets.ok) return secrets;

    const result = await runProbe(def, config.value, secrets.value, rowTls(row), timeoutMs);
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

  return { probeInstance, probeExisting };
}

/** The certificate a failed TLS check saw, as stored bytes; null otherwise. */
function observedFingerprint(result: ProbeResult): Buffer | null {
  if (result.ok || result.kind !== 'tls') return null;
  const hex = result.observedFingerprintSha256?.replaceAll(':', '').toLowerCase();
  return hex && /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
}
