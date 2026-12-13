import { connectorTools, connectorTypes, instanceToolOverrides, instances } from '@zorma/db';
import { ErrorCode, Result } from '@zorma/shared';
import { and, asc, eq, isNull, like, sql } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import { fail, forbidden, isAdmin, notFound } from './errors.ts';
import {
  accessCondition,
  accessFor,
  loadInAccess,
  loadWithType,
  locate,
  parseInstanceId,
  targetsFor,
  toDto,
  type AccessMode,
  type InstanceServiceDeps,
} from './internal.ts';
import { nextFreeSlug, slugBase } from './slug.ts';
import type {
  GatewayInstanceView,
  InstanceDto,
  InstanceError,
  InstanceSummaryDto,
  InstanceToolDto,
} from './types.ts';

/**
 * The read side of one set of instances (see `AccessMode`): `admin` returns admin-managed
 * instances only, `owner` only the acting user's own. A row of the other set is "not found".
 */
export function createQueries(deps: InstanceServiceDeps, mode: AccessMode = 'admin') {
  const { db, connectors } = deps;

  /**
   * `proxmox-1`, `proxmox-2`, …; skips slugs of existing and soft-deleted instances.
   * Administrators only (user-owned slugs are generated, never suggested).
   */
  async function suggestSlug(
    actor: Actor,
    connectorType: string,
  ): Promise<Result<string, InstanceError>> {
    if (!isAdmin(actor)) return forbidden();
    if (!connectors.get(connectorType)) {
      return fail(ErrorCode.ValidationFailed, 'Unknown connector type', {
        fieldErrors: { connectorType: ['Unknown connector type'] },
      });
    }
    const rows = await db
      .select({ slug: instances.slug })
      .from(instances)
      .where(like(instances.slug, `${slugBase(connectorType)}-%`));
    return Result.ok(nextFreeSlug(connectorType, new Set(rows.map((r) => r.slug))));
  }

  async function listInstances(
    actor: Actor,
    options: { includeDeleted?: boolean } = {},
  ): Promise<Result<InstanceSummaryDto[], InstanceError>> {
    const access = accessFor(mode, actor);
    if (!access.ok) return access;
    const rows = await db
      .select({ instance: instances, connectorDisplayName: connectorTypes.displayName })
      .from(instances)
      .innerJoin(connectorTypes, eq(instances.connectorTypeId, connectorTypes.id))
      .where(
        and(
          accessCondition(access.value),
          options.includeDeleted ? undefined : isNull(instances.deletedAt),
        ),
      )
      .orderBy(asc(instances.slug));

    const totals = await db
      .select({ type: connectorTools.connectorTypeId, total: sql<number>`COUNT(*)` })
      .from(connectorTools)
      .where(isNull(connectorTools.removedAt))
      .groupBy(connectorTools.connectorTypeId);
    const totalByType = new Map(totals.map((t) => [t.type, Number(t.total)]));

    const disabled = await db
      .select({ instanceId: instanceToolOverrides.instanceId, n: sql<number>`COUNT(*)` })
      .from(instanceToolOverrides)
      .innerJoin(instances, eq(instances.id, instanceToolOverrides.instanceId))
      .innerJoin(
        connectorTools,
        and(
          eq(connectorTools.connectorTypeId, instances.connectorTypeId),
          eq(connectorTools.name, instanceToolOverrides.toolName),
          isNull(connectorTools.removedAt),
        ),
      )
      .where(eq(instanceToolOverrides.enabled, false))
      .groupBy(instanceToolOverrides.instanceId);
    const disabledById = new Map(disabled.map((d) => [d.instanceId as string, Number(d.n)]));

    return Result.ok(
      rows.map(({ instance, connectorDisplayName }) => {
        const total = totalByType.get(instance.connectorTypeId) ?? 0;
        const off = disabledById.get(instance.id) ?? 0;
        return {
          ...toDto(instance, connectorDisplayName),
          toolCounts: { total, enabled: total - off, disabled: off },
        };
      }),
    );
  }

  /** By id (UUID) or slug. Returns soft-deleted instances too (see `deletedAt`). */
  async function getInstance(
    actor: Actor,
    idOrSlug: string,
  ): Promise<Result<InstanceDto, InstanceError>> {
    const access = accessFor(mode, actor);
    if (!access.ok) return access;
    const id = parseInstanceId(idOrSlug);
    const found = await loadWithType(
      db,
      and(id ? eq(instances.id, id) : eq(instances.slug, idOrSlug), accessCondition(access.value)),
    );
    return found ? Result.ok(toDto(found.instance, found.connectorDisplayName)) : notFound();
  }

  /** Tool catalogue of the instance's connector joined with the per-instance switch. */
  async function listInstanceTools(
    actor: Actor,
    instanceId: string,
  ): Promise<Result<InstanceToolDto[], InstanceError>> {
    const guarded = await locate(db, mode, actor, instanceId);
    if (!guarded.ok) return guarded;
    const { id } = guarded.value;
    const row = await loadInAccess(db, id, guarded.value.access);
    if (!row) return notFound();

    const catalogue = await db
      .select({
        name: connectorTools.name,
        title: connectorTools.title,
        risk: connectorTools.risk,
      })
      .from(connectorTools)
      .where(
        and(
          eq(connectorTools.connectorTypeId, row.connectorTypeId),
          isNull(connectorTools.removedAt),
        ),
      )
      .orderBy(asc(connectorTools.name));
    const off = await db
      .select({ name: instanceToolOverrides.toolName })
      .from(instanceToolOverrides)
      .where(
        and(eq(instanceToolOverrides.instanceId, id), eq(instanceToolOverrides.enabled, false)),
      );
    const disabled = new Set(off.map((o) => o.name));

    const descriptions = new Map(
      (connectors.get(row.connectorTypeId)?.tools ?? []).map((t) => [t.name, t.description]),
    );
    return Result.ok(
      catalogue.map((tool) => ({
        ...tool,
        description: descriptions.get(tool.name) ?? null,
        enabled: !disabled.has(tool.name),
      })),
    );
  }

  /**
   * For the MCP gateway (no actor; callers are request handlers that already authenticated the
   * token). Returns null for an unknown slug. Never decrypts: the sealed secret is returned as is.
   * One primary-key lookup; tool switches and `max_risk` are applied by the policy engine.
   *
   * Returns user-owned instances too, with `ownerUserId` set: the gateway answers everybody but
   * the owner as if the slug did not exist. For those, `tls.targets` carries the target-address
   * policy from the `user_instances.allow_private_targets` setting.
   */
  async function getGatewayView(slug: string): Promise<GatewayInstanceView | null> {
    const [row] = await db.select().from(instances).where(eq(instances.slug, slug)).limit(1);
    if (!row) return null;
    const tls: GatewayInstanceView['tls'] = { mode: row.tlsMode };
    if (row.tlsCaPem) tls.caPem = row.tlsCaPem;
    if (row.tlsFingerprintSha256) tls.fingerprintSha256 = row.tlsFingerprintSha256.toString('hex');
    if ((await targetsFor(deps, row.ownerUserId)) === 'public') tls.targets = 'public';
    return {
      id: row.id,
      slug: row.slug,
      ownerUserId: row.ownerUserId,
      connectorType: row.connectorTypeId,
      enabled: row.enabled,
      deleted: row.deletedAt !== null,
      revision: row.revision,
      maxRisk: row.maxRisk,
      config: row.config,
      sealedSecrets:
        row.secretsCiphertext && row.secretsKeyId
          ? { keyId: row.secretsKeyId, ciphertext: row.secretsCiphertext }
          : null,
      tls,
    };
  }

  return { suggestSlug, listInstances, getInstance, listInstanceTools, getGatewayView };
}
