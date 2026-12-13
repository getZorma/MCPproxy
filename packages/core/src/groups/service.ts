import {
  bumpPolicyEpoch,
  connectorTools,
  grants,
  groupMembers,
  instances,
  userGroups,
  users,
  type Database,
} from '@zorma/db';
import {
  ErrorCode,
  Result,
  newId,
  riskRank,
  uuidSchema,
  type GroupId,
  type InstanceId,
  type Risk,
  type UserId,
} from '@zorma/shared';
import { and, count, eq, gt, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Actor } from '../actor.ts';
import type { AuditSink } from '../audit.ts';
import {
  actorUserId,
  diffOf,
  fail,
  isDuplicateKey,
  isForeignKeyViolation,
  notFound,
  requireAdmin,
  transact,
  type IdentityResult,
  type DbTransaction,
} from '../users/support.ts';

export interface GroupDto {
  id: GroupId;
  name: string;
  description: string | null;
  memberCount: number;
  grantCount: number;
  createdAt: Date;
}

export interface GroupMemberDto {
  userId: UserId;
  username: string;
  status: 'active' | 'disabled';
  addedAt: Date;
}

export interface GroupDetailDto extends GroupDto {
  members: GroupMemberDto[];
}

export interface GroupServiceDeps {
  db: Database;
  audit: AuditSink;
  now?: () => Date;
}

/** Access a membership in the group gives, per instance; for the confirmation in the UI. */
export interface MembershipAccess {
  /** Highest risk over all instances; null when the group holds no live grant. */
  highestRisk: Risk | null;
  /** Ordered by slug. */
  instances: { instanceId: InstanceId; slug: string; displayName: string; highestRisk: Risk }[];
  /** Joining needs a recent re-authentication (write level or above), like a direct grant. */
  requiresReauth: boolean;
}

export interface AddMemberOutput {
  added: boolean;
  /** What the group's grants give a member (also when nothing was added). */
  access: MembershipAccess;
}

const nameSchema = z.string().trim().min(1, 'Name is required').max(128, 'Name is too long');
const descriptionSchema = z.string().trim().max(2000, 'Description is too long');

function parseId<T extends string>(value: string): T | null {
  const parsed = uuidSchema.safeParse(value);
  return parsed.success ? (parsed.data as T) : null;
}

type Queryable = Database | DbTransaction;

async function loadGroupDtos(q: Queryable, ids?: GroupId[]): Promise<GroupDto[]> {
  const rows = await q
    .select()
    .from(userGroups)
    .where(ids ? inArray(userGroups.id, ids) : undefined)
    .orderBy(userGroups.name);
  if (rows.length === 0) return [];
  const idList = rows.map((r) => r.id);
  const [members, grantRows] = await Promise.all([
    q
      .select({ groupId: groupMembers.groupId, n: count() })
      .from(groupMembers)
      .where(inArray(groupMembers.groupId, idList))
      .groupBy(groupMembers.groupId),
    q
      .select({ groupId: grants.groupId, n: count() })
      .from(grants)
      .where(inArray(grants.groupId, idList))
      .groupBy(grants.groupId),
  ]);
  const memberCounts = new Map(members.map((m) => [m.groupId, Number(m.n)]));
  const grantCounts = new Map(grantRows.map((g) => [g.groupId, Number(g.n)]));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    memberCount: memberCounts.get(r.id) ?? 0,
    grantCount: grantCounts.get(r.id) ?? 0,
    createdAt: r.createdAt,
  }));
}

const maxRisk = (a: Risk, b: Risk): Risk => (riskRank(a) >= riskRank(b) ? a : b);

/**
 * Highest risk the group's live grants confer per instance, measured like `createGrant` does: a
 * whole-instance grant covers everything (also tools added later), a risk grant its level, a
 * tool grant the tool's risk (unknown tools count as destructive). Instance caps are ignored,
 * because they can be raised later without touching the membership.
 */
async function loadMembershipAccess(
  q: Queryable,
  groupId: GroupId,
  now: Date,
): Promise<MembershipAccess> {
  const rows = await q
    .select({
      instanceId: grants.instanceId,
      slug: instances.slug,
      displayName: instances.displayName,
      connectorTypeId: instances.connectorTypeId,
      toolName: grants.toolName,
      maxRisk: grants.maxRisk,
    })
    .from(grants)
    .innerJoin(instances, eq(instances.id, grants.instanceId))
    .where(
      and(
        eq(grants.groupId, groupId),
        isNull(instances.deletedAt),
        // Grants give nothing on a user-owned instance; never list one here.
        isNull(instances.ownerUserId),
        or(isNull(grants.expiresAt), gt(grants.expiresAt, now)),
      ),
    );
  const toolNames = [...new Set(rows.flatMap((r) => (r.toolName ? [r.toolName] : [])))];
  const toolRisks = new Map<string, Risk>();
  if (toolNames.length > 0) {
    const tools = await q
      .select({
        connectorTypeId: connectorTools.connectorTypeId,
        name: connectorTools.name,
        risk: connectorTools.risk,
      })
      .from(connectorTools)
      .where(inArray(connectorTools.name, toolNames));
    for (const t of tools) toolRisks.set(`${t.connectorTypeId}/${t.name}`, t.risk);
  }

  const perInstance = new Map<InstanceId, MembershipAccess['instances'][number]>();
  for (const r of rows) {
    const level: Risk =
      r.toolName !== null
        ? (toolRisks.get(`${r.connectorTypeId}/${r.toolName}`) ?? 'destructive')
        : (r.maxRisk ?? 'destructive');
    const entry = perInstance.get(r.instanceId);
    if (entry) entry.highestRisk = maxRisk(entry.highestRisk, level);
    else {
      perInstance.set(r.instanceId, {
        instanceId: r.instanceId,
        slug: r.slug,
        displayName: r.displayName,
        highestRisk: level,
      });
    }
  }
  const list = [...perInstance.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  const highestRisk = list.reduce<Risk | null>(
    (acc, i) => (acc === null ? i.highestRisk : maxRisk(acc, i.highestRisk)),
    null,
  );
  return {
    highestRisk,
    instances: list,
    requiresReauth: highestRisk !== null && riskRank(highestRisk) >= riskRank('write'),
  };
}

export function createGroupService(deps: GroupServiceDeps) {
  const { db, audit } = deps;
  const now = deps.now ?? (() => new Date());

  /** Called inside the transaction: if the sink fails, the change rolls back with it. */
  function record(
    tx: DbTransaction,
    actor: Actor,
    action: string,
    target: { id: GroupId; name: string },
    diff: unknown,
  ) {
    return audit.recordAdminEvent(
      {
        actor,
        action,
        targetType: 'group',
        targetId: target.id,
        targetLabel: target.name,
        diff,
      },
      tx,
    );
  }

  async function lockGroup(tx: DbTransaction, id: GroupId) {
    const [group] = await tx.select().from(userGroups).where(eq(userGroups.id, id)).for('update');
    return group;
  }

  async function dtoOf(tx: Queryable, id: GroupId): Promise<GroupDto> {
    const [dto] = await loadGroupDtos(tx, [id]);
    if (!dto) throw new Error(`group ${id} vanished inside its transaction`);
    return dto;
  }

  return {
    async createGroup(
      actor: Actor,
      input: { name: string; description?: string | null },
    ): Promise<IdentityResult<GroupDto>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const name = nameSchema.safeParse(input.name);
      if (!name.success) return fail(ErrorCode.ValidationFailed, name.error.issues[0]!.message);
      const description = descriptionSchema.safeParse(input.description ?? '');
      if (!description.success) {
        return fail(ErrorCode.ValidationFailed, description.error.issues[0]!.message);
      }

      return transact(db, async (tx) => {
        const id = newId<GroupId>();
        try {
          await tx.insert(userGroups).values({
            id,
            name: name.data,
            description: description.data || null,
          });
        } catch (error) {
          if (isDuplicateKey(error))
            return fail(ErrorCode.Conflict, 'A group with this name exists');
          throw error;
        }
        await record(
          tx,
          actor,
          'group.create',
          { id, name: name.data },
          {
            before: null,
            after: { name: name.data, description: description.data || null },
          },
        );
        return Result.ok(await dtoOf(tx, id));
      });
    },

    async renameGroup(
      actor: Actor,
      groupId: string,
      newName: string,
    ): Promise<IdentityResult<GroupDto>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const id = parseId<GroupId>(groupId);
      if (!id) return notFound('Group');
      const name = nameSchema.safeParse(newName);
      if (!name.success) return fail(ErrorCode.ValidationFailed, name.error.issues[0]!.message);

      return transact(db, async (tx) => {
        const group = await lockGroup(tx, id);
        if (!group) return notFound('Group');
        if (group.name !== name.data) {
          try {
            await tx.update(userGroups).set({ name: name.data }).where(eq(userGroups.id, id));
          } catch (error) {
            if (isDuplicateKey(error)) {
              return fail(ErrorCode.Conflict, 'A group with this name exists');
            }
            throw error;
          }
          await record(
            tx,
            actor,
            'group.rename',
            { id, name: name.data },
            diffOf({ name: group.name }, { name: name.data }),
          );
        }
        return Result.ok(await dtoOf(tx, id));
      });
    },

    async describeGroup(
      actor: Actor,
      groupId: string,
      description: string | null,
    ): Promise<IdentityResult<GroupDto>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const id = parseId<GroupId>(groupId);
      if (!id) return notFound('Group');
      const parsed = descriptionSchema.safeParse(description ?? '');
      if (!parsed.success) return fail(ErrorCode.ValidationFailed, parsed.error.issues[0]!.message);
      const next = parsed.data || null;

      return transact(db, async (tx) => {
        const group = await lockGroup(tx, id);
        if (!group) return notFound('Group');
        if (group.description !== next) {
          await tx.update(userGroups).set({ description: next }).where(eq(userGroups.id, id));
          await record(
            tx,
            actor,
            'group.describe',
            group,
            diffOf({ description: group.description }, { description: next }),
          );
        }
        return Result.ok(await dtoOf(tx, id));
      });
    },

    /** Removes the group's grants explicitly (NO ACTION foreign keys); memberships cascade. */
    async deleteGroup(
      actor: Actor,
      groupId: string,
    ): Promise<IdentityResult<{ deletedGrants: number; removedMembers: number }>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const id = parseId<GroupId>(groupId);
      if (!id) return notFound('Group');

      return transact(db, async (tx) => {
        const group = await lockGroup(tx, id);
        if (!group) return notFound('Group');
        const [memberRow] = await tx
          .select({ n: count() })
          .from(groupMembers)
          .where(eq(groupMembers.groupId, id));
        const removedMembers = Number(memberRow?.n ?? 0);
        const [removed] = await tx.delete(grants).where(eq(grants.groupId, id));
        const deletedGrants = removed.affectedRows;
        await tx.delete(userGroups).where(eq(userGroups.id, id));
        await bumpPolicyEpoch(tx);
        await record(tx, actor, 'group.delete', group, {
          before: {
            name: group.name,
            description: group.description,
            removedMembers,
            deletedGrants,
          },
          after: null,
        });
        return Result.ok({ deletedGrants, removedMembers });
      });
    },

    /**
     * Idempotent: adding an existing member succeeds with `added: false` and records nothing.
     *
     * Joining a group gives the user all of the group's grants, so it carries the same safeguard
     * as granting directly: when the group's grants reach `write` or above, the caller must have
     * re-authenticated. A refusal carries the conferred access in `details.access`, and the
     * result reports it too, so the UI can show which instances and risk the membership gives.
     * Adding oneself is additionally recorded as `grant.self_granted`.
     */
    async addMember(
      actor: Actor,
      groupId: string,
      userId: string,
      reauthenticated = false,
    ): Promise<IdentityResult<AddMemberOutput>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const gid = parseId<GroupId>(groupId);
      const uid = parseId<UserId>(userId);
      if (!gid) return notFound('Group');
      if (!uid) return notFound('User');

      return transact<AddMemberOutput>(db, async (tx) => {
        const group = await lockGroup(tx, gid);
        if (!group) return notFound('Group');
        const [user] = await tx.select().from(users).where(eq(users.id, uid));
        if (!user) return notFound('User');
        const access = await loadMembershipAccess(tx, gid, now());
        const [existing] = await tx
          .select({ userId: groupMembers.userId })
          .from(groupMembers)
          .where(and(eq(groupMembers.groupId, gid), eq(groupMembers.userId, uid)));
        if (existing) return Result.ok({ added: false, access });

        if (access.requiresReauth && !reauthenticated) {
          return fail(ErrorCode.ReauthRequired, 'Re-authentication required', {
            reason: 'group_grants',
            access,
          });
        }

        try {
          await tx
            .insert(groupMembers)
            .values({ groupId: gid, userId: uid, addedBy: actorUserId(actor) });
        } catch (error) {
          if (isDuplicateKey(error)) return Result.ok({ added: false, access });
          if (isForeignKeyViolation(error)) return notFound('User');
          throw error;
        }
        await bumpPolicyEpoch(tx);
        await record(tx, actor, 'group.add_member', group, {
          before: null,
          after: { userId: uid, username: user.username },
        });
        if (actorUserId(actor) === uid) {
          await record(tx, actor, 'grant.self_granted', group, {
            before: null,
            after: {
              via: 'group_membership',
              group: group.name,
              username: user.username,
              highestRisk: access.highestRisk,
              instances: access.instances.map((i) => ({
                slug: i.slug,
                highestRisk: i.highestRisk,
              })),
            },
          });
        }
        return Result.ok({ added: true, access });
      });
    },

    /** What joining the group would give a member, for the confirmation before `addMember`. */
    async previewMembership(
      actor: Actor,
      groupId: string,
    ): Promise<IdentityResult<MembershipAccess>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const gid = parseId<GroupId>(groupId);
      if (!gid) return notFound('Group');
      const [group] = await db.select().from(userGroups).where(eq(userGroups.id, gid));
      if (!group) return notFound('Group');
      return Result.ok(await loadMembershipAccess(db, gid, now()));
    },

    /** Idempotent: removing a non-member succeeds with `removed: false` and records nothing. */
    async removeMember(
      actor: Actor,
      groupId: string,
      userId: string,
    ): Promise<IdentityResult<{ removed: boolean }>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const gid = parseId<GroupId>(groupId);
      const uid = parseId<UserId>(userId);
      if (!gid) return notFound('Group');
      if (!uid) return notFound('User');

      return transact<{ removed: boolean }>(db, async (tx) => {
        const group = await lockGroup(tx, gid);
        if (!group) return notFound('Group');
        const [user] = await tx.select().from(users).where(eq(users.id, uid));
        const [result] = await tx
          .delete(groupMembers)
          .where(and(eq(groupMembers.groupId, gid), eq(groupMembers.userId, uid)));
        if (result.affectedRows === 0) return Result.ok({ removed: false });
        await bumpPolicyEpoch(tx);
        await record(tx, actor, 'group.remove_member', group, {
          before: { userId: uid, username: user?.username ?? null },
          after: null,
        });
        return Result.ok({ removed: true });
      });
    },

    async listGroups(actor: Actor): Promise<IdentityResult<GroupDto[]>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      return Result.ok(await loadGroupDtos(db));
    },

    async getGroup(actor: Actor, groupId: string): Promise<IdentityResult<GroupDetailDto>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const id = parseId<GroupId>(groupId);
      if (!id) return notFound('Group');
      const [dto] = await loadGroupDtos(db, [id]);
      if (!dto) return notFound('Group');
      const members = await db
        .select({
          userId: groupMembers.userId,
          username: users.username,
          status: users.status,
          addedAt: groupMembers.addedAt,
        })
        .from(groupMembers)
        .innerJoin(users, eq(users.id, groupMembers.userId))
        .where(eq(groupMembers.groupId, id))
        .orderBy(users.username);
      return Result.ok({ ...dto, members });
    },
  };
}

export type GroupService = ReturnType<typeof createGroupService>;
