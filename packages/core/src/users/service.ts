import { createHash, randomBytes } from 'node:crypto';
import {
  apiTokens,
  bumpPolicyEpoch,
  grants,
  groupMembers,
  instances,
  userGroups,
  userInvites,
  userRecoveryCodes,
  userTotp,
  users,
  type Database,
} from '@zorma/db';
import {
  ErrorCode,
  Result,
  newId,
  USERNAME_MAX_LENGTH,
  usernameSchema,
  uuidSchema,
  type InviteId,
  type UserId,
  type UserRole,
  type UserStatus,
} from '@zorma/shared';
import { and, count, eq, inArray, isNull, gt, isNotNull, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Actor } from '../actor.ts';
import type { AuditSink } from '../audit.ts';
import type { PasswordHasher, SessionRevoker } from './ports.ts';
import {
  actorUserId,
  diffOf,
  fail,
  isDuplicateKey,
  notFound,
  requireAdmin,
  requireReauth,
  transact,
  type IdentityResult,
  type DbTransaction,
} from './support.ts';
import type { CreateUserInput, CreateUserOutput, InviteLink, UserDto } from './types.ts';

export const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
/** Lifetime of the link issued by the operator's `admin-recover` command. */
export const RECOVERY_INVITE_TTL_MS = 30 * 60 * 1000;

export interface RecoverAdminResult {
  userId: UserId;
  username: string;
  invite: InviteLink;
  /** Dashboard sessions that were ended (pending logins included). */
  revokedSessions: boolean;
  /** Personal access tokens revoked because `revokeTokens` was set (0 otherwise). */
  revokedTokens: number;
}

export interface UserServiceDeps {
  db: Database;
  audit: AuditSink;
  hasher: PasswordHasher;
  sessions: SessionRevoker;
  /** Clock; tests inject a fixed one. */
  now?: () => Date;
}

export interface AcceptInviteMeta {
  requestId?: string;
  ip?: string | null;
}

const emailSchema = z.email().max(320);

type Queryable = Database | DbTransaction;

const sha256 = (value: string) => createHash('sha256').update(value).digest();

function parseId(value: string): UserId | null {
  const parsed = uuidSchema.safeParse(value);
  return parsed.success ? (parsed.data as UserId) : null;
}

function normalizeEmail(email: string | null | undefined): IdentityResult<string | null> {
  const trimmed = email?.trim();
  if (!trimmed) return Result.ok(null);
  const parsed = emailSchema.safeParse(trimmed);
  if (!parsed.success) return fail(ErrorCode.ValidationFailed, 'Invalid email address');
  return Result.ok(parsed.data);
}

/** Loads DTOs for the given users (all users when `ids` is undefined), ordered by username. */
async function loadUserDtos(q: Queryable, now: Date, ids?: UserId[]): Promise<UserDto[]> {
  const rows = await q
    .select()
    .from(users)
    .where(ids ? inArray(users.id, ids) : undefined)
    .orderBy(users.username);
  if (rows.length === 0) return [];
  const idList = rows.map((r) => r.id);

  const [groupRows, tokenRows, totpRows] = await Promise.all([
    q
      .select({ userId: groupMembers.userId, name: userGroups.name })
      .from(groupMembers)
      .innerJoin(userGroups, eq(userGroups.id, groupMembers.groupId))
      .where(inArray(groupMembers.userId, idList))
      .orderBy(userGroups.name),
    q
      .select({ userId: apiTokens.userId, n: count() })
      .from(apiTokens)
      .where(
        and(
          inArray(apiTokens.userId, idList),
          isNull(apiTokens.revokedAt),
          or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, now)),
        ),
      )
      .groupBy(apiTokens.userId),
    q
      .select({ userId: userTotp.userId })
      .from(userTotp)
      .where(and(inArray(userTotp.userId, idList), isNotNull(userTotp.confirmedAt))),
  ]);

  const groupNames = new Map<UserId, string[]>();
  for (const g of groupRows)
    groupNames.set(g.userId, [...(groupNames.get(g.userId) ?? []), g.name]);
  const tokens = new Map(tokenRows.map((t) => [t.userId, Number(t.n)]));
  const totp = new Set(totpRows.map((t) => t.userId));

  return rows.map((r) => ({
    id: r.id,
    username: r.username,
    email: r.email,
    kind: r.kind,
    role: r.role,
    status: r.status,
    groupNames: groupNames.get(r.id) ?? [],
    tokenCount: tokens.get(r.id) ?? 0,
    totpEnrolled: totp.has(r.id),
    passwordSet: r.passwordHash !== null,
    lastLoginAt: r.lastLoginAt,
    createdAt: r.createdAt,
  }));
}

type UserRow = typeof users.$inferSelect;
type LockedUser = UserRow & { totpConfirmed: boolean };

/**
 * An administrator who can actually sign in and administer: active, with a password and a
 * confirmed TOTP enrolment (TOTP is mandatory). Invited admins who never set a password, and
 * admins whose TOTP was reset, cannot sign in and must not count as "another admin".
 */
const isUsableAdmin = (u: LockedUser) =>
  u.role === 'admin' && u.status === 'active' && u.passwordHash !== null && u.totpConfirmed;

/**
 * Locks every active admin plus the target in one statement, in primary-key order, so that two
 * transactions demoting, disabling or deleting admins serialise instead of both passing the guard
 * (and cannot deadlock on each other). Their `user_totp` rows are locked by the same statement, so
 * a concurrent TOTP reset cannot slip past the guard either.
 */
async function lockAdminsAndTarget(
  tx: DbTransaction,
  targetId: UserId,
): Promise<{ target: LockedUser | undefined; otherUsableAdmins: number }> {
  const rows = await tx
    .select({ user: users, totpConfirmedAt: userTotp.confirmedAt })
    .from(users)
    .leftJoin(userTotp, eq(userTotp.userId, users.id))
    .where(or(and(eq(users.role, 'admin'), eq(users.status, 'active')), eq(users.id, targetId)))
    .orderBy(users.id)
    .for('update');
  const locked = rows.map((r) => ({ ...r.user, totpConfirmed: r.totpConfirmedAt !== null }));
  const target = locked.find((r) => r.id === targetId);
  const otherUsableAdmins = locked.filter((r) => r.id !== targetId && isUsableAdmin(r)).length;
  return { target, otherUsableAdmins };
}

/**
 * True when demoting, disabling or deleting `target` is refused: it is an active administrator
 * and no *other* administrator can sign in. That keeps the system from ever ending up with no
 * administrator who can sign in, and when it is already in that state (every remaining admin is
 * invited, or lost their authenticator), it keeps the admins that are left: they are the way
 * back (accepting the invite, enrolling again). Removing an admin who cannot sign in stays
 * possible as long as someone who can is left. Disabled admins do not count either way.
 */
const wouldRemoveLastAdmin = (target: LockedUser, otherUsableAdmins: number) =>
  target.role === 'admin' && target.status === 'active' && otherUsableAdmins === 0;

const lastAdminError = (target: LockedUser) =>
  fail(
    ErrorCode.Conflict,
    isUsableAdmin(target)
      ? 'This is the last administrator who can sign in'
      : 'No other administrator can sign in, so this administrator cannot be removed',
    { reason: 'last_admin' },
  );

export function createUserService(deps: UserServiceDeps) {
  const { db, audit, hasher, sessions } = deps;
  const now = deps.now ?? (() => new Date());

  /** Called inside the transaction: if the sink fails, the change rolls back with it. */
  function record(
    tx: DbTransaction,
    actor: Actor,
    action: string,
    target: { id: UserId; username: string },
    diff: unknown,
  ) {
    return audit.recordAdminEvent(
      {
        actor,
        action,
        targetType: 'user',
        targetId: target.id,
        targetLabel: target.username,
        diff,
      },
      tx,
    );
  }

  /** Replaces any outstanding invite of the user with a fresh one. */
  async function issueInvite(
    tx: DbTransaction,
    userId: UserId,
    createdBy: UserId | null,
    ttlMs = INVITE_TTL_MS,
  ): Promise<InviteLink> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now().getTime() + ttlMs);
    await tx
      .delete(userInvites)
      .where(and(eq(userInvites.userId, userId), isNull(userInvites.usedAt)));
    await tx.insert(userInvites).values({
      id: newId<InviteId>(),
      userId,
      tokenSha256: sha256(token),
      expiresAt,
      createdBy,
    });
    return { token, expiresAt };
  }

  async function dtoOf(tx: Queryable, id: UserId): Promise<UserDto> {
    const [dto] = await loadUserDtos(tx, now(), [id]);
    if (!dto) throw new Error(`user ${id} vanished inside its transaction`);
    return dto;
  }

  return {
    /** Creating an administrator needs a recent re-authentication, like promoting one. */
    async createUser(
      actor: Actor,
      input: CreateUserInput,
      reauthenticated = false,
    ): Promise<IdentityResult<CreateUserOutput>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;

      const username = usernameSchema.safeParse(input.username);
      if (!username.success) {
        return fail(
          ErrorCode.ValidationFailed,
          username.error.issues[0]?.message ?? 'Invalid username',
        );
      }
      const email = normalizeEmail(input.email);
      if (!email.ok) return email;
      if (input.kind === 'service' && input.role === 'admin') {
        return fail(ErrorCode.ValidationFailed, 'A service account cannot be an administrator');
      }
      if (input.role !== 'admin' && input.role !== 'user') {
        return fail(ErrorCode.ValidationFailed, 'Invalid role');
      }
      if (input.kind !== 'human' && input.kind !== 'service') {
        return fail(ErrorCode.ValidationFailed, 'Invalid kind');
      }
      if (input.role === 'admin') {
        const reauth = requireReauth(reauthenticated);
        if (!reauth.ok) return reauth;
      }

      return transact(db, async (tx) => {
        const id = newId<UserId>();
        try {
          await tx.insert(users).values({
            id,
            username: username.data,
            email: email.value,
            kind: input.kind,
            role: input.role,
          });
        } catch (error) {
          if (isDuplicateKey(error)) return fail(ErrorCode.Conflict, 'Username is already taken');
          throw error;
        }
        const invite =
          input.kind === 'human' ? await issueInvite(tx, id, actorUserId(actor)) : null;
        const user = await dtoOf(tx, id);
        await record(tx, actor, 'user.create', user, {
          before: null,
          after: { username: user.username, email: user.email, kind: user.kind, role: user.role },
        });
        return Result.ok({ user, invite });
      });
    },

    /**
     * Sets the password from an invite link. No actor: the token is the credential. The failure
     * is the same for unknown, used and expired tokens.
     */
    async acceptInvite(
      token: string,
      password: string,
      meta: AcceptInviteMeta = {},
    ): Promise<IdentityResult<{ userId: UserId; username: string }>> {
      const invalid = () => fail(ErrorCode.NotFound, 'Invite is invalid or has expired');
      if (typeof token !== 'string' || token.length === 0 || token.length > 256) return invalid();
      const tokenHash = sha256(token);

      // Cheap pre-check so that hashing is not reachable with a bogus token.
      const [pre] = await db
        .select({ id: userInvites.id, username: users.username })
        .from(userInvites)
        .innerJoin(users, eq(users.id, userInvites.userId))
        .where(
          and(
            eq(userInvites.tokenSha256, tokenHash),
            isNull(userInvites.usedAt),
            gt(userInvites.expiresAt, now()),
          ),
        );
      if (!pre) return invalid();

      // The username cannot change while the invite is open (usernames are immutable).
      const policy = hasher.checkPolicy(password, { username: pre.username });
      if (!policy.ok) return fail(ErrorCode.ValidationFailed, policy.error);
      const passwordHash = await hasher.hash(password);

      return transact(db, async (tx) => {
        const [invite] = await tx
          .select()
          .from(userInvites)
          .where(eq(userInvites.tokenSha256, tokenHash))
          .for('update');
        if (!invite || invite.usedAt !== null || invite.expiresAt.getTime() <= now().getTime()) {
          return invalid();
        }
        const [user] = await tx
          .select()
          .from(users)
          .where(eq(users.id, invite.userId))
          .for('update');
        if (!user || user.kind !== 'human' || user.status !== 'active') return invalid();

        await tx
          .update(users)
          .set({ passwordHash, failedLogins: 0, lockedUntil: null })
          .where(eq(users.id, user.id));
        await tx.update(userInvites).set({ usedAt: now() }).where(eq(userInvites.id, invite.id));
        await tx
          .delete(userInvites)
          .where(and(eq(userInvites.userId, user.id), isNull(userInvites.usedAt)));
        // A new password ends every session that was opened with the old one.
        await sessions.revokeAllForUser(tx, user.id);

        const actor: Actor = {
          kind: 'user',
          userId: user.id,
          username: user.username,
          role: user.role,
          ip: meta.ip ?? null,
          requestId: meta.requestId ?? `invite-${invite.id}`,
        };
        await record(tx, actor, 'user.invite_accepted', user, {
          before: { passwordSet: user.passwordHash !== null },
          after: { passwordSet: true },
        });
        return Result.ok({ userId: user.id, username: user.username });
      });
    },

    async listUsers(actor: Actor): Promise<IdentityResult<UserDto[]>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      return Result.ok(await loadUserDtos(db, now()));
    },

    async getUser(actor: Actor, userId: string): Promise<IdentityResult<UserDto>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const id = parseId(userId);
      if (!id) return notFound('User');
      const [dto] = await loadUserDtos(db, now(), [id]);
      return dto ? Result.ok(dto) : notFound('User');
    },

    async updateEmail(
      actor: Actor,
      userId: string,
      email: string | null,
    ): Promise<IdentityResult<UserDto>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const id = parseId(userId);
      if (!id) return notFound('User');
      const normalized = normalizeEmail(email);
      if (!normalized.ok) return normalized;

      return transact(db, async (tx) => {
        const [user] = await tx.select().from(users).where(eq(users.id, id)).for('update');
        if (!user) return notFound('User');
        if (user.email !== normalized.value) {
          await tx.update(users).set({ email: normalized.value }).where(eq(users.id, id));
          await record(
            tx,
            actor,
            'user.update_email',
            user,
            diffOf({ email: user.email }, { email: normalized.value }),
          );
        }
        return Result.ok(await dtoOf(tx, id));
      });
    },

    /**
     * Disabling also ends all sessions of the user. Changing the status of an administrator
     * (disabling one, or bringing one back) needs a recent re-authentication.
     */
    async setStatus(
      actor: Actor,
      userId: string,
      status: UserStatus,
      reauthenticated = false,
    ): Promise<IdentityResult<UserDto>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const id = parseId(userId);
      if (!id) return notFound('User');
      if (status !== 'active' && status !== 'disabled') {
        return fail(ErrorCode.ValidationFailed, 'Invalid status');
      }

      return transact(db, async (tx) => {
        const { target, otherUsableAdmins } = await lockAdminsAndTarget(tx, id);
        if (!target) return notFound('User');
        if (target.status === status) return Result.ok(await dtoOf(tx, id));
        if (target.role === 'admin') {
          const reauth = requireReauth(reauthenticated);
          if (!reauth.ok) return reauth;
        }
        if (status === 'disabled' && wouldRemoveLastAdmin(target, otherUsableAdmins)) {
          return lastAdminError(target);
        }

        await tx.update(users).set({ status }).where(eq(users.id, id));
        if (status === 'disabled') await sessions.revokeAllForUser(tx, id);
        await bumpPolicyEpoch(tx);
        await record(
          tx,
          actor,
          status === 'disabled' ? 'user.disable' : 'user.enable',
          target,
          diffOf({ status: target.status }, { status }),
        );
        return Result.ok(await dtoOf(tx, id));
      });
    },

    async setRole(
      actor: Actor,
      userId: string,
      role: UserRole,
      reauthenticated: boolean,
    ): Promise<IdentityResult<UserDto>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const reauth = requireReauth(reauthenticated);
      if (!reauth.ok) return reauth;
      const id = parseId(userId);
      if (!id) return notFound('User');
      if (role !== 'admin' && role !== 'user')
        return fail(ErrorCode.ValidationFailed, 'Invalid role');

      return transact(db, async (tx) => {
        const { target, otherUsableAdmins } = await lockAdminsAndTarget(tx, id);
        if (!target) return notFound('User');
        if (target.role === role) return Result.ok(await dtoOf(tx, id));
        if (role === 'admin' && target.kind === 'service') {
          return fail(ErrorCode.ValidationFailed, 'A service account cannot be an administrator');
        }
        if (role === 'user' && wouldRemoveLastAdmin(target, otherUsableAdmins)) {
          return lastAdminError(target);
        }

        await tx.update(users).set({ role }).where(eq(users.id, id));
        // A demoted administrator must not keep an admin session.
        if (role === 'user') await sessions.revokeAllForUser(tx, id);
        await bumpPolicyEpoch(tx);
        await record(tx, actor, 'user.set_role', target, diffOf({ role: target.role }, { role }));
        return Result.ok(await dtoOf(tx, id));
      });
    },

    /** Removes the user's grants explicitly (NO ACTION foreign keys), then the user. */
    async deleteUser(
      actor: Actor,
      userId: string,
      reauthenticated: boolean,
    ): Promise<IdentityResult<{ deletedGrants: number }>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const reauth = requireReauth(reauthenticated);
      if (!reauth.ok) return reauth;
      const id = parseId(userId);
      if (!id) return notFound('User');

      return transact(db, async (tx) => {
        const { target, otherUsableAdmins } = await lockAdminsAndTarget(tx, id);
        if (!target) return notFound('User');
        if (wouldRemoveLastAdmin(target, otherUsableAdmins)) return lastAdminError(target);

        const [removed] = await tx.delete(grants).where(eq(grants.userId, id));
        const deletedGrants = removed.affectedRows;
        // The user's own MCP servers go with the account, rows and stored secrets included: only
        // their owner may ever see them, so nothing of them may be left for anybody else. (The
        // foreign key would cascade as well; deleting here makes the count part of the audit row.)
        const [ownInstances] = await tx.delete(instances).where(eq(instances.ownerUserId, id));
        const deletedUserInstances = ownInstances.affectedRows;
        // Memberships, sessions, tokens, invites and TOTP cascade.
        await tx.delete(users).where(eq(users.id, id));
        await bumpPolicyEpoch(tx);
        await record(tx, actor, 'user.delete', target, {
          before: {
            username: target.username,
            email: target.email,
            kind: target.kind,
            role: target.role,
            status: target.status,
            deletedGrants,
            deletedUserInstances,
          },
          after: null,
        });
        return Result.ok({ deletedGrants });
      });
    },

    /**
     * Admin-triggered password reset: a new invite link (replaces any outstanding one). Whoever
     * holds the link can take the account over, so resetting an administrator's password needs a
     * recent re-authentication.
     */
    async resetPassword(
      actor: Actor,
      userId: string,
      reauthenticated = false,
    ): Promise<IdentityResult<InviteLink>> {
      const admin = requireAdmin(actor);
      if (!admin.ok) return admin;
      const id = parseId(userId);
      if (!id) return notFound('User');

      return transact(db, async (tx) => {
        const [user] = await tx.select().from(users).where(eq(users.id, id)).for('update');
        if (!user) return notFound('User');
        if (user.kind !== 'human') {
          return fail(ErrorCode.ValidationFailed, 'Service accounts have no password');
        }
        if (user.status !== 'active') {
          return fail(
            ErrorCode.ValidationFailed,
            'Enable the account before resetting its password',
          );
        }
        if (user.role === 'admin') {
          const reauth = requireReauth(reauthenticated);
          if (!reauth.ok) return reauth;
        }
        const invite = await issueInvite(tx, id, actorUserId(actor));
        await record(tx, actor, 'user.password_reset', user, {
          before: null,
          after: { inviteExpiresAt: invite.expiresAt },
        });
        return Result.ok(invite);
      });
    },

    /**
     * Operator recovery of an administrator who lost the password and/or the authenticator (the
     * `admin-recover` command; only a `system` actor, i.e. someone with shell access to the host,
     * database and master key — the trust level of the setup code). In one transaction: deletes
     * the TOTP secret and recovery codes, ends every dashboard session (pending logins included),
     * optionally revokes every personal access token, and replaces any open invite with a
     * one-time link valid {@link RECOVERY_INVITE_TTL_MS}. The admin sets a new password through
     * the invite page and enrolls a new authenticator at the next sign-in.
     *
     * Tokens stay valid by default: they are MCP credentials of clients and automations, losing a
     * password or phone does not expose them, and they only reach what the account's explicit
     * grants allow. `revokeTokens` is for a suspected compromise.
     *
     * Unknown users, non-administrators, service accounts and disabled accounts get the same
     * `not_found`, without writing anything.
     */
    async recoverAdmin(
      actor: Actor,
      username: string,
      options: { revokeTokens?: boolean } = {},
    ): Promise<IdentityResult<RecoverAdminResult>> {
      if (actor.kind !== 'system') {
        return fail(ErrorCode.Forbidden, 'Only the operator command may recover an administrator');
      }
      const refused = () =>
        fail(ErrorCode.NotFound, 'No active administrator account with this username');
      // Looked up, not validated: an administrator created before the shared username rule may
      // have a name that would not be accepted today.
      const name = typeof username === 'string' ? username.trim() : '';
      if (name.length === 0 || name.length > USERNAME_MAX_LENGTH) return refused();

      return transact(db, async (tx) => {
        const [user] = await tx
          .select({ user: users, totpConfirmedAt: userTotp.confirmedAt })
          .from(users)
          .leftJoin(userTotp, eq(userTotp.userId, users.id))
          .where(eq(users.username, name))
          .for('update');
        if (
          !user ||
          user.user.role !== 'admin' ||
          user.user.kind !== 'human' ||
          user.user.status !== 'active'
        ) {
          return refused();
        }
        const target = user.user;

        await tx.delete(userTotp).where(eq(userTotp.userId, target.id));
        await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, target.id));
        await sessions.revokeAllForUser(tx, target.id);
        let revokedTokens = 0;
        if (options.revokeTokens) {
          const [result] = await tx
            .update(apiTokens)
            .set({ revokedAt: now() })
            .where(and(eq(apiTokens.userId, target.id), isNull(apiTokens.revokedAt)));
          revokedTokens = result.affectedRows;
        }
        await tx
          .update(users)
          .set({ failedLogins: 0, lockedUntil: null })
          .where(eq(users.id, target.id));
        await bumpPolicyEpoch(tx);
        const invite = await issueInvite(tx, target.id, null, RECOVERY_INVITE_TTL_MS);
        await record(tx, actor, 'user.admin_recovery', target, {
          before: { totpEnrolled: user.totpConfirmedAt !== null },
          after: {
            totpEnrolled: false,
            sessionsRevoked: true,
            tokensRevoked: revokedTokens,
            inviteExpiresAt: invite.expiresAt,
          },
        });
        return Result.ok({
          userId: target.id,
          username: target.username,
          invite,
          revokedSessions: true,
          revokedTokens,
        });
      });
    },
  };
}

export type UserService = ReturnType<typeof createUserService>;
