import type { SealedSecret, SecretBox } from '@zorma/auth';
import {
  assertHttpsUrl,
  isUpstreamError,
  type AnyConnectorDefinition,
  type UpstreamTls,
} from '@zorma/connector-sdk';
import { connectorTypes, instances, type Database } from '@zorma/db';
import { ErrorCode, isUuid, Result, type InstanceId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { Actor } from '../actor.ts';
import type { AuditSink } from '../audit.ts';
import type { ConnectorRegistry } from '../connectors/registry.ts';
import { abort, fail, forbidden, isAdmin, notFound, TxAbort } from './errors.ts';
import type { NormalizedTls } from './tls.ts';
import type { InstanceDto, InstanceError } from './types.ts';

export interface InstanceServiceDeps {
  db: Database;
  secretBox: SecretBox;
  audit: AuditSink;
  connectors: ConnectorRegistry;
  /** Connection test limit; default 10 seconds. */
  probeTimeoutMs?: number;
}

export type InstanceRow = typeof instances.$inferSelect;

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

export function rowTls(row: InstanceRow): UpstreamTls {
  const tls: UpstreamTls = { mode: row.tlsMode };
  if (row.tlsCaPem) tls.caPem = row.tlsCaPem;
  if (row.tlsFingerprintSha256) tls.fingerprintSha256 = row.tlsFingerprintSha256.toString('hex');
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
 * Upstream URLs must be `https://` without embedded credentials. Connectors keep their endpoint
 * in `config.baseUrl`; a connector without that key is not checked. The rule itself is
 * `assertHttpsUrl` from `@zorma/connector-sdk` (the one place that refuses plain `http://`); this
 * applies it to dashboard input on create, update and probe, and the SDK's HTTP transport applies
 * it again to every outgoing request.
 */
export function checkBaseUrl(config: Record<string, unknown>): string | null {
  const value = config.baseUrl;
  if (value === undefined) return null;
  if (typeof value !== 'string') return 'Base URL must be a string';
  try {
    assertHttpsUrl(value);
  } catch (error) {
    if (!isUpstreamError(error)) throw error;
    return error.message.startsWith('Upstream URL must use https')
      ? 'Base URL must use https://'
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
  where: ReturnType<typeof eq>,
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

/** Records an admin event for an instance with the open transaction, so a failure rolls back. */
export function recordInstanceEvent(
  deps: InstanceServiceDeps,
  tx: Database,
  actor: Actor,
  action: string,
  row: Pick<InstanceRow, 'id' | 'slug'>,
  diff: unknown,
): Promise<void> {
  return deps.audit.recordAdminEvent(
    { actor, action, targetType: 'instance', targetId: row.id, targetLabel: row.slug, diff },
    tx,
  );
}

/** Admin check and id parsing shared by every mutation of an existing instance. */
export function guardInstance(actor: Actor, instanceId: string): Result<InstanceId, InstanceError> {
  if (!isAdmin(actor)) return forbidden();
  const id = parseInstanceId(instanceId);
  return id ? Result.ok(id) : notFound();
}

/** Locks the row; aborts the transaction when it is missing or soft-deleted. */
export async function lockLive(tx: Database, id: InstanceId): Promise<InstanceRow> {
  const row = await loadRow(tx, id, { lock: true });
  if (!row || row.deletedAt) abort(notFound());
  return row;
}
