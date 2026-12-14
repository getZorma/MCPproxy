import {
  connectorTools,
  grants,
  groupMembers,
  instances,
  instanceToolOverrides,
  userGroups,
  type Database,
} from '@zorma/db';
import {
  normalizeRisk,
  type DenyReason,
  type GrantId,
  type GroupId,
  type InstanceId,
  type Risk,
  type UserId,
} from '@zorma/shared';
import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/mysql-core';
import { SECOND, systemClock, type Clock } from './clock.ts';
import { FULL_ACCESS_TOOL, type PolicyEngine, type ToolPolicy } from './policy.ts';
import {
  createToolPolicy,
  grantScope,
  resolveInstanceAccess,
  resolvePolicy,
  type GrantScope,
  type PolicyContext,
  type PolicyGrant,
  type PolicyInstance,
} from './policy-resolve.ts';
import type { Principal } from './principal.ts';

/** Grants, instance state and tool switches of one user on one instance (token-independent). */
interface CachedContext {
  epoch: number;
  loadedAt: number;
  instance: PolicyInstance | null;
  toolOverrides: ReadonlyMap<string, boolean>;
  grants: readonly PolicyGrant[];
}

export interface DbPolicyEngineOptions {
  now?: Clock;
  /**
   * Backstop TTL for cached entries. Correctness relies on the policy epoch; the TTL only bounds
   * staleness for writes that forgot to bump it. Default 30 s; `0` disables caching.
   */
  ttlMs?: number;
  /** Maximum cached (user, instance) pairs. Default 10 000. */
  maxEntries?: number;
}

export interface DbPolicyEngine extends PolicyEngine {
  /** Drops every cached entry. */
  clear(): void;
  readonly cacheSize: number;
}

function unexpired(expiresAt: typeof grants.expiresAt, now: Date) {
  return or(isNull(expiresAt), gt(expiresAt, now));
}

/**
 * Loads the unexpired grants of a user on one instance: `UNION ALL` of direct grants
 * (`ix_grants_user`) and grants of the user's groups (`ix_gm_user` → `ix_grants_group`); both
 * branches are served from the covering indexes.
 */
export async function loadUserInstanceGrants(
  db: Database,
  userId: UserId,
  instanceId: InstanceId,
  now: Date,
): Promise<PolicyGrant[]> {
  const rows = await userInstanceGrantsQuery(db, userId, instanceId, now);
  return rows.map((r) => ({
    id: r.id,
    via: r.groupId ? { kind: 'group', groupId: r.groupId } : { kind: 'direct' },
    toolName: r.toolName,
    maxRisk: r.maxRisk,
    expiresAt: r.expiresAt,
  }));
}

/** The query behind {@link loadUserInstanceGrants}; exported for plan checks in tests. */
export function userInstanceGrantsQuery(
  db: Database,
  userId: UserId,
  instanceId: InstanceId,
  now: Date,
) {
  // Group branch first: drizzle maps union rows with the first branch's column decoders, and
  // only that branch has a real `group_id` column (always NULL for direct grants). Selecting the
  // literal NULL in the direct branch keeps it inside `ix_grants_user`, which has no group_id.
  const viaGroups = db
    .select({
      id: grants.id,
      groupId: grants.groupId,
      toolName: grants.toolName,
      maxRisk: grants.maxRisk,
      expiresAt: grants.expiresAt,
    })
    .from(groupMembers, { useIndex: 'ix_gm_user' })
    .innerJoin(
      grants,
      and(eq(grants.groupId, groupMembers.groupId), eq(grants.instanceId, instanceId)),
      { useIndex: 'ix_grants_group' },
    )
    .where(and(eq(groupMembers.userId, userId), unexpired(grants.expiresAt, now)));
  const direct = db
    .select({
      id: grants.id,
      groupId: sql<GroupId | null>`NULL`.as('group_id'),
      toolName: grants.toolName,
      maxRisk: grants.maxRisk,
      expiresAt: grants.expiresAt,
    })
    .from(grants, { useIndex: 'ix_grants_user' })
    .where(
      and(
        eq(grants.userId, userId),
        eq(grants.instanceId, instanceId),
        unexpired(grants.expiresAt, now),
      ),
    );
  return unionAll(viaGroups, direct);
}

async function loadContext(
  db: Database,
  userId: UserId,
  instanceId: InstanceId,
  now: Date,
): Promise<Omit<CachedContext, 'epoch' | 'loadedAt'>> {
  const [instanceRows, overrideRows, grantRows] = await Promise.all([
    db
      .select({
        id: instances.id,
        enabled: instances.enabled,
        deletedAt: instances.deletedAt,
        maxRisk: instances.maxRisk,
        ownerUserId: instances.ownerUserId,
      })
      .from(instances)
      .where(eq(instances.id, instanceId))
      .limit(1),
    db
      .select({ toolName: instanceToolOverrides.toolName, enabled: instanceToolOverrides.enabled })
      .from(instanceToolOverrides)
      .where(eq(instanceToolOverrides.instanceId, instanceId)),
    loadUserInstanceGrants(db, userId, instanceId, now),
  ]);
  const row = instanceRows[0];
  return {
    instance: row
      ? {
          id: row.id,
          enabled: row.enabled,
          deleted: row.deletedAt !== null,
          maxRisk: normalizeRisk(row.maxRisk),
          ownerUserId: row.ownerUserId,
        }
      : null,
    toolOverrides: new Map(overrideRows.map((o) => [o.toolName, o.enabled])),
    // A user-owned instance takes no grants; rows that reference one anyway are never used.
    grants: row && row.ownerUserId !== null ? [] : grantRows,
  };
}

/**
 * DB-backed {@link PolicyEngine}. Contexts are cached per (user, instance) and reused while the
 * principal's policy epoch is not newer than the one they were loaded under, with a short TTL as
 * backstop. Token caps come from the principal and are applied on every call, never cached.
 */
export function createDbPolicyEngine(
  db: Database,
  options: DbPolicyEngineOptions = {},
): DbPolicyEngine {
  const clock = options.now ?? systemClock;
  const ttlMs = options.ttlMs ?? 30 * SECOND;
  const maxEntries = options.maxEntries ?? 10_000;
  const cache = new Map<string, CachedContext>();

  async function getContext(principal: Principal, instanceId: InstanceId): Promise<CachedContext> {
    const key = `${principal.userId}|${instanceId}`;
    const nowMs = clock().getTime();
    const hit = cache.get(key);
    if (hit && hit.epoch >= principal.policyEpoch && nowMs - hit.loadedAt < ttlMs) {
      // Refresh recency for the eviction order.
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const loaded = await loadContext(db, principal.userId, instanceId, new Date(nowMs));
    const entry: CachedContext = { ...loaded, epoch: principal.policyEpoch, loadedAt: nowMs };
    if (ttlMs > 0) {
      cache.delete(key);
      cache.set(key, entry);
      while (cache.size > maxEntries) cache.delete(cache.keys().next().value!);
    }
    return entry;
  }

  return {
    async forInstance(principal: Principal, instanceId: InstanceId): Promise<ToolPolicy | null> {
      // The allow-list needs no database round trip.
      if (principal.tokenInstanceIds !== null && !principal.tokenInstanceIds.includes(instanceId)) {
        return null;
      }
      const cached = await getContext(principal, instanceId);
      if (!cached.instance) return null;
      const context: PolicyContext = {
        userId: principal.userId,
        instance: cached.instance,
        token: { maxRisk: principal.tokenMaxRisk, instanceIds: principal.tokenInstanceIds },
        toolOverrides: cached.toolOverrides,
        grants: cached.grants,
      };
      if (resolveInstanceAccess(context, clock()) !== null) return null;
      return createToolPolicy(context, clock);
    },
    clear() {
      cache.clear();
    },
    get cacheSize() {
      return cache.size;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Dashboard explanation

export type ExplainedVia =
  { kind: 'direct' } | { kind: 'group'; groupId: GroupId; groupName: string };

export interface ExplainedGrant {
  id: GrantId;
  via: ExplainedVia;
  scope: GrantScope;
  expiresAt: Date | null;
}

export interface ExplainedTool {
  name: string;
  title: string;
  risk: Risk;
  /** Instance tool switch. */
  enabled: boolean;
  /** Allowed for the user ignoring token caps (those depend on the token used). */
  allowed: boolean;
  denyReason?: DenyReason;
  /** Grants that give access to this tool (empty when denied). */
  grantIds: GrantId[];
}

export interface InstanceAccessExplanation {
  instanceId: InstanceId;
  slug: string;
  displayName: string;
  enabled: boolean;
  maxRisk: Risk;
  /**
   * True for an instance the user owns (a user-owned instance): access is implicit, `grants` is
   * empty and allowed tools list no grant ids.
   */
  owned: boolean;
  /** Connector type id (`connector_types.id`), e.g. `proxmox` or `remote-mcp`. */
  connectorType: string;
  /**
   * The all-or-nothing decision a passthrough instance is authorized with (`decideFullAccess`):
   * may the user use every tool of the instance, unclassified ones included? Computed for every
   * instance; it is what counts for a passthrough connector, whose `tools` list is empty. Token
   * caps are not applied.
   */
  fullAccess: { allowed: boolean; denyReason?: DenyReason; grantIds: GrantId[] };
  grants: ExplainedGrant[];
  tools: ExplainedTool[];
}

export interface ExplainAccessOptions {
  now?: Clock;
  /**
   * Also list the instances the user owns. Off by default, and to be switched on only when the
   * explanation is shown to that very user: nobody else, administrators included, may learn that
   * these instances exist.
   */
  includeOwned?: boolean;
}

/**
 * For the dashboard: per admin-managed instance the user has any unexpired grant on (deleted
 * instances excluded), every current tool of the connector, whether the user may use it, and
 * which grants (direct or via which group) give that access. With `includeOwned`, the user's own
 * instances as well. Token caps are not applied.
 */
export async function explainAccess(
  db: Database,
  userId: UserId,
  options: ExplainAccessOptions = {},
): Promise<InstanceAccessExplanation[]> {
  const now = (options.now ?? systemClock)();
  const columns = {
    id: grants.id,
    instanceId: grants.instanceId,
    groupId: grants.groupId,
    groupName: userGroups.name,
    toolName: grants.toolName,
    maxRisk: grants.maxRisk,
    expiresAt: grants.expiresAt,
  };
  const direct = db
    .select(columns)
    .from(grants)
    .leftJoin(userGroups, eq(userGroups.id, grants.groupId))
    .where(and(eq(grants.userId, userId), unexpired(grants.expiresAt, now)));
  const viaGroups = db
    .select(columns)
    .from(groupMembers)
    .innerJoin(grants, eq(grants.groupId, groupMembers.groupId))
    .leftJoin(userGroups, eq(userGroups.id, grants.groupId))
    .where(and(eq(groupMembers.userId, userId), unexpired(grants.expiresAt, now)));
  const grantRows = await unionAll(direct, viaGroups);
  if (grantRows.length === 0 && !options.includeOwned) return [];

  const instanceIds = [...new Set(grantRows.map((g) => g.instanceId))];
  // Granted instances count only while admin-managed: a grant row on a user-owned instance gives
  // nothing and must not make that instance show up here.
  const granted =
    instanceIds.length > 0
      ? and(inArray(instances.id, instanceIds), isNull(instances.ownerUserId))
      : undefined;
  const owned = options.includeOwned ? eq(instances.ownerUserId, userId) : undefined;
  const instanceRows = await db
    .select({
      id: instances.id,
      slug: instances.slug,
      displayName: instances.displayName,
      connectorTypeId: instances.connectorTypeId,
      enabled: instances.enabled,
      maxRisk: instances.maxRisk,
      ownerUserId: instances.ownerUserId,
    })
    .from(instances)
    .where(and(or(granted, owned), isNull(instances.deletedAt)))
    .orderBy(asc(instances.slug));
  if (instanceRows.length === 0) return [];

  const [overrideRows, toolRows] = await Promise.all([
    db
      .select({
        instanceId: instanceToolOverrides.instanceId,
        toolName: instanceToolOverrides.toolName,
        enabled: instanceToolOverrides.enabled,
      })
      .from(instanceToolOverrides)
      .where(
        inArray(
          instanceToolOverrides.instanceId,
          instanceRows.map((i) => i.id),
        ),
      ),
    db
      .select({
        connectorTypeId: connectorTools.connectorTypeId,
        name: connectorTools.name,
        title: connectorTools.title,
        risk: connectorTools.risk,
      })
      .from(connectorTools)
      .where(
        and(
          inArray(connectorTools.connectorTypeId, [
            ...new Set(instanceRows.map((i) => i.connectorTypeId)),
          ]),
          isNull(connectorTools.removedAt),
        ),
      )
      .orderBy(asc(connectorTools.name)),
  ]);

  return instanceRows.map((inst) => {
    const instGrants =
      inst.ownerUserId === null ? grantRows.filter((g) => g.instanceId === inst.id) : [];
    const policyGrants: PolicyGrant[] = instGrants.map((g) => ({
      id: g.id,
      via: g.groupId ? { kind: 'group', groupId: g.groupId } : { kind: 'direct' },
      toolName: g.toolName,
      maxRisk: g.maxRisk,
      expiresAt: g.expiresAt,
    }));
    const context: PolicyContext = {
      userId,
      instance: {
        id: inst.id,
        enabled: inst.enabled,
        deleted: false,
        maxRisk: normalizeRisk(inst.maxRisk),
        ownerUserId: inst.ownerUserId,
      },
      token: { maxRisk: null, instanceIds: null },
      toolOverrides: new Map(
        overrideRows.filter((o) => o.instanceId === inst.id).map((o) => [o.toolName, o.enabled]),
      ),
      grants: policyGrants,
    };
    const tools = toolRows
      .filter((t) => t.connectorTypeId === inst.connectorTypeId)
      .map((t): ExplainedTool => {
        const decision = resolvePolicy({ ...context, tool: t, now });
        return {
          name: t.name,
          title: t.title,
          risk: normalizeRisk(t.risk),
          enabled: context.toolOverrides.get(t.name) !== false,
          allowed: decision.allowed,
          ...(decision.denyReason ? { denyReason: decision.denyReason } : {}),
          grantIds: [...decision.matchedGrantIds],
        };
      });
    const explained: ExplainedGrant[] = instGrants.flatMap((g) => {
      const scope = grantScope(g);
      if (!scope) return [];
      const via: ExplainedVia = g.groupId
        ? { kind: 'group', groupId: g.groupId, groupName: g.groupName ?? '' }
        : { kind: 'direct' };
      return [{ id: g.id, via, scope, expiresAt: g.expiresAt }];
    });
    explained.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const full = resolvePolicy({ ...context, tool: FULL_ACCESS_TOOL, now });
    return {
      instanceId: inst.id,
      slug: inst.slug,
      displayName: inst.displayName,
      enabled: inst.enabled,
      maxRisk: normalizeRisk(inst.maxRisk),
      owned: inst.ownerUserId !== null,
      connectorType: inst.connectorTypeId,
      fullAccess: {
        allowed: full.allowed,
        ...(full.denyReason ? { denyReason: full.denyReason } : {}),
        grantIds: [...full.matchedGrantIds],
      },
      grants: explained,
      tools,
    };
  });
}
