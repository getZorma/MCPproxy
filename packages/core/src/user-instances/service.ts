import { instances } from '@zorma/db';
import { Result } from '@zorma/shared';
import { and, count, eq, isNull } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import type { Page } from '../audit-log/pagination.ts';
import { AuditLogQueries } from '../audit-log/queries.ts';
import { fail, notFound } from '../instances/errors.ts';
import {
  accessFor,
  loadInAccess,
  locate,
  userInstanceSettings,
  type InstanceServiceDeps,
} from '../instances/internal.ts';
import { createMutations } from '../instances/mutations.ts';
import { createProbes } from '../instances/probes.ts';
import { createQueries } from '../instances/queries.ts';
import { createToolMutations } from '../instances/tools.ts';
import type { InstanceError } from '../instances/types.ts';
import type { UserInstanceService } from './types.ts';

/**
 * Same dependencies as the admin instance service. `userInstanceSettings` should be wired to the
 * settings service; without it the settings' defaults apply (creating on, 10 per user, private
 * target addresses refused).
 */
export type UserInstanceServiceDeps = InstanceServiceDeps;

/**
 * `services.userInstances`: a user's own MCP servers. The contract is `UserInstanceService` in
 * `./types.ts`.
 *
 * This is the instance service of the administrators run in `owner` mode: the same queries,
 * mutations, connection tests and tool switches, restricted to rows whose `owner_user_id` is the
 * acting user. Nothing here looks at the actor's role, and the admin service (`admin` mode) only
 * ever sees rows without an owner, so the two sets of instances cannot leak into each other.
 */
export function createUserInstanceService(deps: UserInstanceServiceDeps): UserInstanceService {
  const { db } = deps;
  const queries = createQueries(deps, 'owner');
  const probes = createProbes(deps, 'owner');
  const mutations = createMutations(deps, 'owner');
  const tools = createToolMutations(deps, 'owner');
  const auditLog = new AuditLogQueries(
    db,
    deps.recordToolArguments ? { recordToolArguments: deps.recordToolArguments } : {},
  );

  /** The actor's own instance behind `idOrSlug`, soft-deleted ones included. */
  async function own(actor: Actor, idOrSlug: string) {
    const located = await locate(db, 'owner', actor, idOrSlug);
    if (!located.ok) return located;
    const row = await loadInAccess(db, located.value.id, located.value.access);
    // `locate` only resolves the id; this is the ownership check.
    if (!row || row.ownerUserId === null) return notFound();
    return Result.ok({ id: row.id, ownerUserId: row.ownerUserId });
  }

  function paged<T>(result: Result<Page<T>, { message: string }>): Result<Page<T>, InstanceError> {
    return result.ok ? result : fail('validation_failed', result.error.message);
  }

  return {
    list: queries.listInstances,
    get: queries.getInstance,

    async limits(actor) {
      const access = accessFor('owner', actor);
      if (!access.ok) return access;
      const owner = access.value.ownerUserId;
      if (owner === null) return notFound();
      const settings = await userInstanceSettings(deps);
      const [row] = await db
        .select({ n: count() })
        .from(instances)
        .where(and(eq(instances.ownerUserId, owner), isNull(instances.deletedAt)));
      return Result.ok({
        enabled: settings.enabled,
        maxPerUser: settings.maxPerUser,
        used: Number(row?.n ?? 0),
        allowPrivateTargets: settings.allowPrivateTargets,
      });
    },

    create: mutations.createInstance,
    update: mutations.updateInstance,
    rotateSecrets: mutations.rotateSecrets,
    setTls: mutations.setTls,
    setEnabled: mutations.setEnabled,
    setMaxRisk: mutations.setMaxRisk,
    delete: mutations.softDelete,

    probe: probes.probeInstance,
    test: probes.probeExisting,

    listTools: queries.listInstanceTools,
    setToolEnabled: tools.setToolEnabled,
    setToolsEnabledByRisk: tools.setToolsEnabledByRisk,

    async listToolCalls(actor, idOrSlug, filter = {}, page = {}) {
      const instance = await own(actor, idOrSlug);
      if (!instance.ok) return instance;
      return paged(
        await auditLog.listOwnedInstanceToolCalls(
          instance.value.ownerUserId,
          instance.value.id,
          filter,
          page,
        ),
      );
    },

    async listEvents(actor, idOrSlug, page = {}) {
      const instance = await own(actor, idOrSlug);
      if (!instance.ok) return instance;
      return paged(
        await auditLog.listOwnedInstanceEvents(instance.value.ownerUserId, instance.value.id, page),
      );
    },
  };
}
