import { bumpPolicyEpoch, grants, groupMembers, userGroups, users, type Database } from '@zorma/db';
import { ErrorCode, Result, newId, uuidSchema, type GroupId, type UserId } from '@zorma/shared';
import { and, count, eq, inArray } from 'drizzle-orm';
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

export function createGroupService(deps: GroupServiceDeps) {
  const { db, audit } = deps;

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

    /** Idempotent: adding an existing member succeeds with `added: false` and records nothing. */
    async addMember(
      actor: Actor,
      groupId: string,
      userId: string,
    ): Promise<IdentityResult<{ added: boolean }>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const gid = parseId<GroupId>(groupId);
      const uid = parseId<UserId>(userId);
      if (!gid) return notFound('Group');
      if (!uid) return notFound('User');

      return transact<{ added: boolean }>(db, async (tx) => {
        const group = await lockGroup(tx, gid);
        if (!group) return notFound('Group');
        const [user] = await tx.select().from(users).where(eq(users.id, uid));
        if (!user) return notFound('User');
        const [existing] = await tx
          .select({ userId: groupMembers.userId })
          .from(groupMembers)
          .where(and(eq(groupMembers.groupId, gid), eq(groupMembers.userId, uid)));
        if (existing) return Result.ok({ added: false });

        try {
          await tx
            .insert(groupMembers)
            .values({ groupId: gid, userId: uid, addedBy: actorUserId(actor) });
        } catch (error) {
          if (isDuplicateKey(error)) return Result.ok({ added: false });
          if (isForeignKeyViolation(error)) return notFound('User');
          throw error;
        }
        await bumpPolicyEpoch(tx);
        await record(tx, actor, 'group.add_member', group, {
          before: null,
          after: { userId: uid, username: user.username },
        });
        return Result.ok({ added: true });
      });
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
