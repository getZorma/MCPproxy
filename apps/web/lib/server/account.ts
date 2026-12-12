/**
 * Self-service account operations of the signed-in user: profile, e-mail, password, sessions and
 * recovery codes. The services in `@zorma/core` only offer these to administrators acting on
 * other users, so the personal variants live here as thin helpers over `@zorma/auth` and the
 * database. Every function acts on the `actor` itself and nothing else; callers pass the actor of
 * the current request. Failures are plain results with a message that is safe to show.
 */
import { createHash } from 'node:crypto';
import {
  checkPasswordPolicy,
  countUnusedRecoveryCodes,
  hashPassword,
  regenerateRecoveryCodes,
  revokeAllSessionsForUser,
} from '@zorma/auth';
import { sessions as sessionsTable, userTotp, users } from '@zorma/db';
import { and, eq, gt, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { getServices } from './container';
import type { UserActor } from './services';
import { passwordPolicyMessage } from './services';

export interface OwnProfile {
  username: string;
  role: 'admin' | 'user';
  email: string | null;
  lastLoginAt: Date | null;
  createdAt: Date;
}

export async function getOwnProfile(actor: UserActor): Promise<OwnProfile | null> {
  const { db } = await getServices();
  const [row] = await db
    .select({
      username: users.username,
      role: users.role,
      email: users.email,
      lastLoginAt: users.lastLoginAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(eq(users.id, actor.userId));
  return row ?? null;
}

const emailSchema = z.email().max(320);

export type UpdateEmailResult = { ok: true; email: string | null } | { ok: false; message: string };

/** Sets or clears the actor's own e-mail address. */
export async function updateOwnEmail(
  actor: UserActor,
  input: string | null,
): Promise<UpdateEmailResult> {
  const trimmed = input?.trim() ?? '';
  let email: string | null = null;
  if (trimmed !== '') {
    const parsed = emailSchema.safeParse(trimmed);
    if (!parsed.success) return { ok: false, message: 'Enter a valid email address.' };
    email = parsed.data;
  }
  const { db, audit } = await getServices();
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, actor.userId))
      .for('update');
    if (!row || row.email === email) return;
    await tx.update(users).set({ email }).where(eq(users.id, actor.userId));
    await audit.recordAdminEvent(
      {
        actor,
        action: 'user.update_email',
        targetType: 'user',
        targetId: actor.userId,
        targetLabel: actor.username,
        diff: { before: { email: row.email }, after: { email } },
      },
      tx,
    );
  });
  return { ok: true, email };
}

export type ChangePasswordResult =
  | { ok: true; signedOutSessions: number }
  | { ok: false; field: 'currentPassword' | 'newPassword' | 'form'; message: string };

/**
 * Changes the actor's password after checking the current one. Every other session of the user
 * ends; the one given by `currentToken` stays. Wrong current passwords count like failed
 * sign-ins: towards the per-address failure limit and the per-account throttle.
 */
export async function changeOwnPassword(
  actor: UserActor,
  currentToken: string,
  input: { currentPassword: string; newPassword: string },
): Promise<ChangePasswordResult> {
  const services = await getServices();
  const { db, audit } = services;

  // The policy first: a typo in the new password must not cost an attempt.
  const policy = checkPasswordPolicy(input.newPassword, { username: actor.username });
  if (!policy.ok) {
    return { ok: false, field: 'newPassword', message: passwordPolicyMessage(policy.error) };
  }

  // Same limits as a sign-in: the per-IP slot and the account throttle are taken before the
  // check, so a burst (from one address or many) gets at most one check per throttle window.
  const checked = await (
    await services.login()
  ).checkPassword(actor.userId, input.currentPassword, actor.ip);
  if (checked.status === 'rate_limited') {
    return { ok: false, field: 'form', message: 'Too many attempts. Try again later.' };
  }
  if (checked.status !== 'success') {
    return { ok: false, field: 'currentPassword', message: 'The current password is not correct.' };
  }

  const passwordHash = await hashPassword(input.newPassword);

  const signedOutSessions = await db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash }).where(eq(users.id, actor.userId));
    // A drizzle transaction is structurally a `Database`; the revocation joins it.
    const revoked = await revokeAllSessionsForUser(tx as unknown as typeof db, actor.userId, {
      exceptToken: currentToken,
    });
    await audit.recordAdminEvent(
      {
        actor,
        action: 'user.change_password',
        targetType: 'user',
        targetId: actor.userId,
        targetLabel: actor.username,
        diff: { after: { passwordChanged: true, otherSessionsEnded: revoked } },
      },
      tx,
    );
    return revoked;
  });
  return { ok: true, signedOutSessions };
}

export interface OwnSession {
  /** Opaque handle for {@link revokeOwnSession} (hex of the stored key; not a credential). */
  id: string;
  current: boolean;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
  lastSeenAt: Date;
}

const keyOf = (token: string) => createHash('sha256').update(token).digest();

/** The actor's signed-in sessions (pending logins and expired sessions excluded), newest first. */
export async function listOwnSessions(
  actor: UserActor,
  currentToken: string,
): Promise<OwnSession[]> {
  const services = await getServices();
  const { idleMs } = await services.sessions.timeouts();
  const now = Date.now();
  const rows = await services.db
    .select()
    .from(sessionsTable)
    .where(
      and(
        eq(sessionsTable.userId, actor.userId),
        isNotNull(sessionsTable.mfaAt),
        gt(sessionsTable.expiresAt, new Date(now)),
      ),
    );
  const current = keyOf(currentToken);
  return rows
    .filter((r) => r.lastSeenAt.getTime() + idleMs > now)
    .map((r) => ({
      id: r.idSha256.toString('hex'),
      current: r.idSha256.equals(current),
      ip: r.ip,
      userAgent: r.userAgent,
      createdAt: r.createdAt,
      lastSeenAt: r.lastSeenAt,
    }))
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) || b.lastSeenAt.getTime() - a.lastSeenAt.getTime(),
    );
}

/** Ends one of the actor's other sessions. Returns false when it does not exist or is current. */
export async function revokeOwnSession(
  actor: UserActor,
  currentToken: string,
  id: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(id)) return false;
  const key = Buffer.from(id, 'hex');
  if (key.equals(keyOf(currentToken))) return false;
  const { db, audit } = await getServices();
  const [result] = await db
    .delete(sessionsTable)
    .where(and(eq(sessionsTable.idSha256, key), eq(sessionsTable.userId, actor.userId)));
  if (result.affectedRows === 0) return false;
  await audit.recordAdminEvent({
    actor,
    action: 'user.session_revoke',
    targetType: 'user',
    targetId: actor.userId,
    targetLabel: actor.username,
    diff: null,
  });
  return true;
}

/**
 * Ends every session of the actor, including the current one, and also any half-finished sign-in
 * of the account (password entered, second factor pending): a pending login is not a session the
 * user can see or count, but someone who knows the password could still finish it. Returns the
 * number of signed-in sessions ended (what the session list showed); the audit event records
 * pending logins separately.
 */
export async function revokeAllOwnSessions(actor: UserActor): Promise<number> {
  const { db, audit } = await getServices();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ mfaAt: sessionsTable.mfaAt })
      .from(sessionsTable)
      .where(eq(sessionsTable.userId, actor.userId))
      .for('update');
    const signedIn = rows.filter((r) => r.mfaAt !== null).length;
    const pending = rows.length - signedIn;
    // A drizzle transaction is structurally a `Database`; the deletion joins it.
    await revokeAllSessionsForUser(tx as unknown as typeof db, actor.userId);
    await audit.recordAdminEvent(
      {
        actor,
        action: 'user.sessions_revoke_all',
        targetType: 'user',
        targetId: actor.userId,
        targetLabel: actor.username,
        diff: { after: { sessionsEnded: signedIn, pendingLoginsEnded: pending } },
      },
      tx,
    );
    return signedIn;
  });
}

/** Replaces the actor's recovery codes. The plaintext codes are returned once. */
export async function regenerateOwnRecoveryCodes(actor: UserActor): Promise<string[]> {
  const { db, audit } = await getServices();
  const codes = await regenerateRecoveryCodes(db, actor.userId);
  await audit.recordAdminEvent({
    actor,
    action: 'user.recovery_codes_regenerate',
    targetType: 'user',
    targetId: actor.userId,
    targetLabel: actor.username,
    diff: null,
  });
  return codes;
}

export interface OwnTotpStatus {
  /** When the authenticator was confirmed; `null` while no TOTP is set up. */
  confirmedAt: Date | null;
  unusedRecoveryCodes: number;
}

export async function getOwnTotpStatus(actor: UserActor): Promise<OwnTotpStatus> {
  const { db } = await getServices();
  const [row] = await db
    .select({ confirmedAt: userTotp.confirmedAt })
    .from(userTotp)
    .where(eq(userTotp.userId, actor.userId));
  return {
    confirmedAt: row?.confirmedAt ?? null,
    unusedRecoveryCodes: await countUnusedRecoveryCodes(db, actor.userId),
  };
}
