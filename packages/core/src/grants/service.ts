import {
  bumpPolicyEpoch,
  connectorTools,
  grants,
  groupMembers,
  instanceToolOverrides,
  instances,
  userGroups,
  users,
  type Database,
} from '@zorma/db';
import {
  ErrorCode,
  RISKS,
  Result,
  newId,
  riskRank,
  riskWithin,
  uuidSchema,
  type GrantId,
  type GroupId,
  type InstanceId,
  type Risk,
  type UserId,
} from '@zorma/shared';
import { and, count, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import type { Actor } from '../actor.ts';
import type { AuditSink } from '../audit.ts';
import {
  actorUserId,
  fail,
  isDuplicateKey,
  isForeignKeyViolation,
  notFound,
  requireAdmin,
  requireReauth,
  transact,
  type IdentityResult,
  type DbTransaction,
} from '../users/support.ts';
import {
  grantScopeSchema,
  grantSubjectSchema,
  type CreateGrantInput,
  type CreateGrantOutput,
  type GrantDto,
  type GrantPreview,
  type GrantScope,
  type GrantSubject,
} from './types.ts';

export interface GrantServiceDeps {
  db: Database;
  audit: AuditSink;
  now?: () => Date;
}

type Queryable = Database | DbTransaction;

interface InstanceContext {
  id: InstanceId;
  slug: string;
  displayName: string;
  maxRisk: Risk;
  /** Live tools of the connector (not removed), with whether they are switched on. */
  tools: { name: string; risk: Risk; enabled: boolean }[];
}

interface ParsedSubject {
  kind: 'user' | 'group';
  id: UserId | GroupId;
}

/** Highest risk the scope can ever cover; whole-instance grants cover everything, also later tools. */
function scopeLevel(scope: GrantScope, ctx: InstanceContext): Risk | undefined {
  switch (scope.kind) {
    case 'instance':
      return 'destructive';
    case 'risk':
      return scope.maxRisk;
    case 'tool':
      return ctx.tools.find((t) => t.name === scope.toolName)?.risk;
  }
}

function covers(scope: GrantScope, tool: { name: string; risk: Risk }): boolean {
  switch (scope.kind) {
    case 'instance':
      return true;
    case 'risk':
      return riskWithin(tool.risk, scope.maxRisk);
    case 'tool':
      return tool.name === scope.toolName;
  }
}

/** True if `candidate` expires later than `current` (null = never) at the time `now`. */
function extendsExpiry(current: Date | null, candidate: Date | null, now: Date): boolean {
  if (current !== null && current.getTime() <= now.getTime()) return true; // was expired
  if (current === null) return false;
  if (candidate === null) return true;
  return candidate.getTime() > current.getTime();
}

function sameExpiry(a: Date | null, b: Date | null): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}

function scopeLabel(scope: GrantScope): string {
  return scope.kind === 'instance'
    ? 'instance'
    : scope.kind === 'risk'
      ? `risk<=${scope.maxRisk}`
      : `tool:${scope.toolName}`;
}

function scopeFromRow(row: { toolName: string | null; maxRisk: Risk | null }): GrantScope {
  if (row.toolName !== null) return { kind: 'tool', toolName: row.toolName };
  if (row.maxRisk !== null) return { kind: 'risk', maxRisk: row.maxRisk };
  return { kind: 'instance' };
}

function scopeCondition(scope: GrantScope): SQL | undefined {
  switch (scope.kind) {
    case 'instance':
      return and(isNull(grants.toolName), isNull(grants.maxRisk));
    case 'risk':
      return and(isNull(grants.toolName), eq(grants.maxRisk, scope.maxRisk));
    case 'tool':
      return eq(grants.toolName, scope.toolName);
  }
}

/**
 * The instance a grant may refer to: live and admin-managed. A user-owned instance
 * (`owner_user_id` set) takes no grants of any kind, for users or groups, whole, by risk or by
 * tool; it is reported like an instance that does not exist, so its id leaks nothing either.
 */
async function loadInstanceContext(
  q: Queryable,
  instanceId: InstanceId,
): Promise<InstanceContext | undefined> {
  const [instance] = await q.select().from(instances).where(eq(instances.id, instanceId));
  if (!instance || instance.deletedAt !== null || instance.ownerUserId !== null) return undefined;
  const [tools, overrides] = await Promise.all([
    q
      .select({ name: connectorTools.name, risk: connectorTools.risk })
      .from(connectorTools)
      .where(
        and(
          eq(connectorTools.connectorTypeId, instance.connectorTypeId),
          isNull(connectorTools.removedAt),
        ),
      ),
    q.select().from(instanceToolOverrides).where(eq(instanceToolOverrides.instanceId, instanceId)),
  ]);
  const disabled = new Set(overrides.filter((o) => !o.enabled).map((o) => o.toolName));
  return {
    id: instance.id,
    slug: instance.slug,
    displayName: instance.displayName,
    maxRisk: instance.maxRisk,
    tools: tools.map((t) => ({ ...t, enabled: !disabled.has(t.name) })),
  };
}

async function loadGrantDtos(q: Queryable, where: SQL | undefined, now: Date): Promise<GrantDto[]> {
  const rows = await q
    .select({
      id: grants.id,
      instanceId: grants.instanceId,
      instanceSlug: instances.slug,
      instanceName: instances.displayName,
      userId: grants.userId,
      groupId: grants.groupId,
      username: users.username,
      userStatus: users.status,
      groupName: userGroups.name,
      toolName: grants.toolName,
      maxRisk: grants.maxRisk,
      expiresAt: grants.expiresAt,
      createdAt: grants.createdAt,
    })
    .from(grants)
    // Grants exist on admin-managed instances only; a row that references a user-owned instance
    // anyway (written past the service) must not put that instance's slug and name in a list.
    .innerJoin(instances, and(eq(instances.id, grants.instanceId), isNull(instances.ownerUserId)))
    .leftJoin(users, eq(users.id, grants.userId))
    .leftJoin(userGroups, eq(userGroups.id, grants.groupId))
    .where(where);

  const groupIds = [...new Set(rows.flatMap((r) => (r.groupId ? [r.groupId] : [])))];
  const memberCounts = new Map<GroupId, number>();
  if (groupIds.length > 0) {
    const counts = await q
      .select({ groupId: groupMembers.groupId, n: count() })
      .from(groupMembers)
      .where(inArray(groupMembers.groupId, groupIds))
      .groupBy(groupMembers.groupId);
    for (const c of counts) memberCounts.set(c.groupId, Number(c.n));
  }

  const dtos = rows.map((r): GrantDto => {
    const subject: GrantDto['subject'] = r.userId
      ? {
          kind: 'user',
          userId: r.userId,
          username: r.username ?? '',
          status: r.userStatus ?? 'active',
        }
      : {
          kind: 'group',
          groupId: r.groupId!,
          name: r.groupName ?? '',
          memberCount: memberCounts.get(r.groupId!) ?? 0,
        };
    return {
      id: r.id,
      instanceId: r.instanceId,
      instanceSlug: r.instanceSlug,
      instanceName: r.instanceName,
      subject,
      scope: scopeFromRow(r),
      expiresAt: r.expiresAt,
      expired: r.expiresAt !== null && r.expiresAt.getTime() <= now.getTime(),
      createdAt: r.createdAt,
    };
  });

  const scopeOrder = (g: GrantDto) =>
    g.scope.kind === 'instance'
      ? '0'
      : g.scope.kind === 'risk'
        ? `1${riskRank(g.scope.maxRisk)}`
        : `2${g.scope.toolName}`;
  const subjectName = (g: GrantDto) =>
    (g.subject.kind === 'user' ? g.subject.username : g.subject.name).toLowerCase();
  return dtos.sort(
    (a, b) =>
      a.instanceSlug.localeCompare(b.instanceSlug) ||
      a.subject.kind.localeCompare(b.subject.kind) ||
      subjectName(a).localeCompare(subjectName(b)) ||
      scopeOrder(a).localeCompare(scopeOrder(b)),
  );
}

function parseSubject(raw: GrantSubject): IdentityResult<ParsedSubject> {
  const parsed = grantSubjectSchema.safeParse(raw);
  if (!parsed.success) return fail(ErrorCode.ValidationFailed, 'Invalid grant subject');
  return Result.ok(
    parsed.data.kind === 'user'
      ? { kind: 'user', id: parsed.data.userId as UserId }
      : { kind: 'group', id: parsed.data.groupId as GroupId },
  );
}

function parseScope(raw: GrantScope): IdentityResult<GrantScope> {
  const parsed = grantScopeSchema.safeParse(raw);
  if (!parsed.success) return fail(ErrorCode.ValidationFailed, 'Invalid grant scope');
  return Result.ok(parsed.data);
}

function parseInstanceId(raw: string): InstanceId | null {
  const parsed = uuidSchema.safeParse(raw);
  return parsed.success ? (parsed.data as InstanceId) : null;
}

export function createGrantService(deps: GrantServiceDeps) {
  const { db, audit } = deps;
  const now = deps.now ?? (() => new Date());

  /** Called inside the transaction: if the sink fails, the change rolls back with it. */
  function record(
    tx: DbTransaction,
    actor: Actor,
    action: string,
    id: GrantId,
    label: string,
    diff: unknown,
  ) {
    return audit.recordAdminEvent(
      { actor, action, targetType: 'grant', targetId: id, targetLabel: label, diff },
      tx,
    );
  }

  async function subjectName(
    tx: Queryable,
    subject: ParsedSubject,
  ): Promise<{ name: string; active: boolean } | undefined> {
    if (subject.kind === 'user') {
      const [u] = await tx
        .select()
        .from(users)
        .where(eq(users.id, subject.id as UserId));
      return u ? { name: u.username, active: u.status === 'active' } : undefined;
    }
    const [g] = await tx
      .select()
      .from(userGroups)
      .where(eq(userGroups.id, subject.id as GroupId));
    return g ? { name: g.name, active: true } : undefined;
  }

  /** A grant to the actor's own account, or to a group the actor belongs to. */
  async function isSelfGrant(
    tx: DbTransaction,
    actor: Actor,
    subject: ParsedSubject,
  ): Promise<boolean> {
    if (actor.kind !== 'user') return false;
    if (subject.kind === 'user') return subject.id === actor.userId;
    const [m] = await tx
      .select({ userId: groupMembers.userId })
      .from(groupMembers)
      .where(
        and(eq(groupMembers.groupId, subject.id as GroupId), eq(groupMembers.userId, actor.userId)),
      );
    return m !== undefined;
  }

  return {
    async createGrant(
      actor: Actor,
      input: CreateGrantInput,
    ): Promise<IdentityResult<CreateGrantOutput>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const instanceId = parseInstanceId(input.instanceId);
      if (!instanceId) return notFound('Instance');
      const subject = parseSubject(input.subject);
      if (!subject.ok) return subject;
      const scope = parseScope(input.scope);
      if (!scope.ok) return scope;
      const expiresAt = input.expiresAt ?? null;
      if (
        expiresAt !== null &&
        !(expiresAt instanceof Date && expiresAt.getTime() > now().getTime())
      ) {
        return fail(ErrorCode.ValidationFailed, 'The expiry must be a date in the future');
      }

      return transact<CreateGrantOutput>(db, async (tx) => {
        const ctx = await loadInstanceContext(tx, instanceId);
        if (!ctx) return notFound('Instance');
        const level = scopeLevel(scope.value, ctx);
        if (level === undefined) {
          return fail(
            ErrorCode.ValidationFailed,
            `Tool "${(scope.value as { toolName: string }).toolName}" does not exist for this connector`,
          );
        }
        const holder = await subjectName(tx, subject.value);
        if (!holder) return notFound(subject.value.kind === 'user' ? 'User' : 'Group');

        const subjectCondition =
          subject.value.kind === 'user'
            ? eq(grants.userId, subject.value.id as UserId)
            : eq(grants.groupId, subject.value.id as GroupId);
        const matchExisting = and(
          eq(grants.instanceId, instanceId),
          subjectCondition,
          scopeCondition(scope.value),
        );
        const selectExisting = async () => {
          const [row] = await tx.select().from(grants).where(matchExisting).for('update');
          return row;
        };

        let existing = await selectExisting();
        const at = now();

        // Only a grant that adds access needs the extra confirmations; shortening or keeping an
        // existing grant never does.
        const addsAccess = !existing || extendsExpiry(existing.expiresAt, expiresAt, at);
        if (addsAccess && riskRank(level) >= riskRank('write')) {
          const reauth = requireReauth(input.reauthenticated);
          if (!reauth.ok) return reauth;
          if (level === 'destructive' && input.confirmSlug !== ctx.slug) {
            return fail(
              ErrorCode.ValidationFailed,
              'Type the instance slug to confirm a grant that includes destructive tools',
              { reason: 'confirm_slug' },
            );
          }
        }

        const selfGranted = await isSelfGrant(tx, actor, subject.value);
        let created = false;
        let grantId: GrantId;
        let before: Date | null | undefined;

        if (!existing) {
          grantId = newId<GrantId>();
          try {
            await tx.insert(grants).values({
              id: grantId,
              instanceId,
              userId: subject.value.kind === 'user' ? (subject.value.id as UserId) : null,
              groupId: subject.value.kind === 'group' ? (subject.value.id as GroupId) : null,
              toolName: scope.value.kind === 'tool' ? scope.value.toolName : null,
              maxRisk: scope.value.kind === 'risk' ? scope.value.maxRisk : null,
              expiresAt,
              createdBy: actorUserId(actor),
            });
            created = true;
          } catch (error) {
            if (isForeignKeyViolation(error)) return notFound('Subject');
            if (!isDuplicateKey(error, 'uq_grants')) throw error;
            // A concurrent request created the same grant first: treat it as "already exists".
            existing = await selectExisting();
            if (!existing) throw error;
          }
        }
        let changed = created;
        if (existing) {
          grantId = existing.id;
          before = existing.expiresAt;
          if (!sameExpiry(existing.expiresAt, expiresAt)) {
            await tx.update(grants).set({ expiresAt }).where(eq(grants.id, existing.id));
            changed = true;
          }
        }

        if (changed) {
          await bumpPolicyEpoch(tx);
          const label = `${ctx.slug}: ${holder.name} / ${scopeLabel(scope.value)}`;
          const action = selfGranted
            ? 'grant.self_granted'
            : created
              ? 'grant.create'
              : 'grant.update_expiry';
          await record(tx, actor, action, grantId!, label, {
            before: created ? null : { expiresAt: before ?? null },
            after: {
              instance: ctx.slug,
              subject:
                subject.value.kind === 'user'
                  ? { kind: 'user', username: holder.name }
                  : { kind: 'group', name: holder.name },
              scope: scope.value,
              expiresAt,
            },
          });
        }

        const [dto] = await loadGrantDtos(tx, eq(grants.id, grantId!), at);
        if (!dto) throw new Error(`grant ${grantId!} vanished inside its transaction`);
        return Result.ok({ grant: dto, created });
      });
    },

    /** Revoking never needs re-authentication: it only takes access away. */
    async deleteGrant(actor: Actor, grantId: string): Promise<IdentityResult<void>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const parsed = uuidSchema.safeParse(grantId);
      if (!parsed.success) return notFound('Grant');
      const id = parsed.data as GrantId;

      return transact<void>(db, async (tx) => {
        const [row] = await tx.select().from(grants).where(eq(grants.id, id)).for('update');
        if (!row) return notFound('Grant');
        const [dto] = await loadGrantDtos(tx, eq(grants.id, id), now());
        await tx.delete(grants).where(eq(grants.id, id));
        await bumpPolicyEpoch(tx);
        const who = dto?.subject.kind === 'user' ? dto.subject.username : dto?.subject.name;
        await record(
          tx,
          actor,
          'grant.delete',
          id,
          `${dto?.instanceSlug ?? ''}: ${who ?? ''} / ${scopeLabel(scopeFromRow(row))}`,
          {
            before: {
              instance: dto?.instanceSlug ?? null,
              subject:
                dto?.subject.kind === 'user'
                  ? { kind: 'user', username: who }
                  : { kind: 'group', name: who },
              scope: scopeFromRow(row),
              expiresAt: row.expiresAt,
            },
            after: null,
          },
        );
        return Result.ok(undefined);
      });
    },

    async listGrantsForInstance(
      actor: Actor,
      instanceId: string,
    ): Promise<IdentityResult<GrantDto[]>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const id = parseInstanceId(instanceId);
      if (!id) return notFound('Instance');
      const [instance] = await db
        .select({ id: instances.id })
        .from(instances)
        .where(and(eq(instances.id, id), isNull(instances.ownerUserId)));
      if (!instance) return notFound('Instance');
      return Result.ok(await loadGrantDtos(db, eq(grants.instanceId, id), now()));
    },

    async listGrantsForSubject(
      actor: Actor,
      rawSubject: GrantSubject,
    ): Promise<IdentityResult<GrantDto[]>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const subject = parseSubject(rawSubject);
      if (!subject.ok) return subject;
      const where =
        subject.value.kind === 'user'
          ? eq(grants.userId, subject.value.id as UserId)
          : eq(grants.groupId, subject.value.id as GroupId);
      return Result.ok(await loadGrantDtos(db, where, now()));
    },

    /** What a grant would give, for the live preview in the create dialog. Writes nothing. */
    async previewGrant(
      actor: Actor,
      input: { instanceId: string; subject: GrantSubject; scope: GrantScope },
    ): Promise<IdentityResult<GrantPreview>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const instanceId = parseInstanceId(input.instanceId);
      if (!instanceId) return notFound('Instance');
      const subject = parseSubject(input.subject);
      if (!subject.ok) return subject;
      const scope = parseScope(input.scope);
      if (!scope.ok) return scope;

      const ctx = await loadInstanceContext(db, instanceId);
      if (!ctx) return notFound('Instance');
      const level = scopeLevel(scope.value, ctx);
      if (level === undefined) {
        return fail(ErrorCode.ValidationFailed, 'Tool does not exist for this connector');
      }

      const toolsByRisk = Object.fromEntries(RISKS.map((r) => [r, 0])) as Record<Risk, number>;
      let disabledTools = 0;
      let cappedTools = 0;
      for (const tool of ctx.tools) {
        if (!covers(scope.value, tool)) continue;
        if (!tool.enabled) disabledTools++;
        else if (!riskWithin(tool.risk, ctx.maxRisk)) cappedTools++;
        else toolsByRisk[tool.risk]++;
      }

      let affectedUsers: number;
      if (subject.value.kind === 'user') {
        const holder = await subjectName(db, subject.value);
        if (!holder) return notFound('User');
        affectedUsers = holder.active ? 1 : 0;
      } else {
        const holder = await subjectName(db, subject.value);
        if (!holder) return notFound('Group');
        const [row] = await db
          .select({ n: count() })
          .from(groupMembers)
          .innerJoin(users, eq(users.id, groupMembers.userId))
          .where(
            and(eq(groupMembers.groupId, subject.value.id as GroupId), eq(users.status, 'active')),
          );
        affectedUsers = Number(row?.n ?? 0);
      }

      return Result.ok({
        toolsByRisk,
        totalTools: toolsByRisk.read + toolsByRisk.write + toolsByRisk.destructive,
        disabledTools,
        cappedTools,
        instanceMaxRisk: ctx.maxRisk,
        affectedUsers,
        requiresReauth: riskRank(level) >= riskRank('write'),
        requiresSlugConfirmation: level === 'destructive',
      });
    },
  };
}

export type GrantService = ReturnType<typeof createGrantService>;
