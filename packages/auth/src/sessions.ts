import { randomBytes } from 'node:crypto';
import { sessions, users, type Database } from '@zorma/db';
import type { UserId, UserRole } from '@zorma/shared';
import { and, eq, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { addMs, HOUR, MINUTE, systemClock, type Clock } from './clock.ts';
import { constantTimeEqual, sha256 } from './crypto.ts';

/** Idle and absolute session lifetime; read from settings by the caller. */
export interface SessionTimeouts {
  idleMs: number;
  absoluteMs: number;
}

export const DEFAULT_SESSION_TIMEOUTS: SessionTimeouts = {
  idleMs: 30 * MINUTE,
  absoluteMs: 12 * HOUR,
};

/** A re-authentication (password + TOTP) unlocks sensitive actions for this long. */
export const REAUTH_VALIDITY_MS = 5 * MINUTE;

/**
 * Wrong credentials entered through one session before it ends: second-factor codes while the
 * login is pending (then the password step must be repeated), password/code confirmations once
 * signed in (then the user must sign in again). See {@link takeSessionAuthAttempt}.
 */
export const SESSION_AUTH_FAILURE_LIMIT = 5;

/** `last_seen_at` is written at most this often per session. */
export const SESSION_TOUCH_INTERVAL_MS = MINUTE;

const SESSION_TOKEN_BYTES = 32;
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface SessionOptions {
  timeouts?: SessionTimeouts;
  now?: Clock;
}

export interface Session {
  userId: UserId;
  username: string;
  role: UserRole;
  /** When the second factor was verified for this session; `null` = password step only. */
  mfaAt: Date | null;
  reauthAt: Date | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  /** Absolute expiry. */
  expiresAt: Date;
  /** Token to embed in forms; compare with {@link verifyCsrfToken}. */
  csrfToken: string;
}

export interface IssuedSession {
  /** Cookie value; shown to the client only. The database stores its SHA-256. */
  token: string;
  session: Session;
}

export interface CreateSessionInput {
  userId: UserId;
  ip?: string | null;
  userAgent?: string | null;
  /** Set when the second factor is already verified. */
  mfaAt?: Date | null;
  /** Override the absolute lifetime, e.g. a short one for a pending login. */
  absoluteMs?: number;
}

function sessionKey(token: string): Buffer | null {
  return SESSION_TOKEN_RE.test(token) ? sha256(token) : null;
}

function truncate(value: string | null | undefined, max: number): string | null {
  return value ? value.slice(0, max) : null;
}

/** Creates a session for a user. Returns the cookie value once. */
export async function createSession(
  db: Database,
  input: CreateSessionInput,
  options: SessionOptions = {},
): Promise<IssuedSession> {
  const now = (options.now ?? systemClock)();
  const timeouts = options.timeouts ?? DEFAULT_SESSION_TIMEOUTS;
  const token = randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
  const csrfSecret = randomBytes(32);
  const row = {
    idSha256: sha256(token),
    userId: input.userId,
    csrfSecret,
    mfaAt: input.mfaAt ?? null,
    reauthAt: null,
    ip: truncate(input.ip, 45),
    userAgent: truncate(input.userAgent, 255),
    createdAt: now,
    lastSeenAt: now,
    expiresAt: addMs(now, input.absoluteMs ?? timeouts.absoluteMs),
  };
  await db.insert(sessions).values(row);
  const [user] = await db
    .select({ username: users.username, role: users.role })
    .from(users)
    .where(eq(users.id, input.userId));
  if (!user) throw new Error('Session user not found');
  return {
    token,
    session: {
      userId: row.userId,
      username: user.username,
      role: user.role,
      mfaAt: row.mfaAt,
      reauthAt: null,
      ip: row.ip,
      userAgent: row.userAgent,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: row.expiresAt,
      csrfToken: csrfSecret.toString('base64url'),
    },
  };
}

export interface ValidateSessionOptions extends SessionOptions {
  /** Refresh the idle timer (default true), writing at most once per minute. */
  touch?: boolean;
  /**
   * Also return sessions whose second factor is still pending (`mfaAt === null`). Only the
   * login flow (TOTP and enrollment steps) should set this.
   */
  allowPending?: boolean;
}

/**
 * Validates a session cookie: the session must exist, be within its absolute and idle timeout,
 * have completed the second factor, and belong to an active user. A non-null result therefore
 * means "signed in". Sessions that only passed the password step return `null` unless
 * `allowPending` is set. Expired sessions are deleted. With `touch` (default), the idle timer is
 * refreshed, writing at most once per minute.
 */
export async function validateSession(
  db: Database,
  token: string,
  options: ValidateSessionOptions = {},
): Promise<Session | null> {
  const key = sessionKey(token);
  if (!key) return null;
  const now = (options.now ?? systemClock)();
  const timeouts = options.timeouts ?? DEFAULT_SESSION_TIMEOUTS;
  const [row] = await db
    .select({
      userId: sessions.userId,
      csrfSecret: sessions.csrfSecret,
      mfaAt: sessions.mfaAt,
      reauthAt: sessions.reauthAt,
      ip: sessions.ip,
      userAgent: sessions.userAgent,
      createdAt: sessions.createdAt,
      lastSeenAt: sessions.lastSeenAt,
      expiresAt: sessions.expiresAt,
      username: users.username,
      role: users.role,
      status: users.status,
      kind: users.kind,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.idSha256, key))
    .limit(1);
  if (!row) return null;

  const t = now.getTime();
  const expired = row.expiresAt.getTime() <= t || row.lastSeenAt.getTime() + timeouts.idleMs <= t;
  if (expired) {
    await db.delete(sessions).where(eq(sessions.idSha256, key));
    return null;
  }
  if (row.status !== 'active') return null;
  // Service accounts have no password and never sign in; a session row for one is never valid.
  if (row.kind !== 'human') return null;
  // A password alone is not a sign-in: TOTP is mandatory.
  if (row.mfaAt === null && !options.allowPending) return null;

  let lastSeenAt = row.lastSeenAt;
  if ((options.touch ?? true) && t - lastSeenAt.getTime() >= SESSION_TOUCH_INTERVAL_MS) {
    await db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.idSha256, key));
    lastSeenAt = now;
  }
  return {
    userId: row.userId,
    username: row.username,
    role: row.role,
    mfaAt: row.mfaAt,
    reauthAt: row.reauthAt,
    ip: row.ip,
    userAgent: row.userAgent,
    createdAt: row.createdAt,
    lastSeenAt,
    expiresAt: row.expiresAt,
    csrfToken: row.csrfSecret.toString('base64url'),
  };
}

/** Refreshes the idle timer unconditionally. Returns false for unknown sessions. */
export async function touchSession(
  db: Database,
  token: string,
  options: { now?: Clock } = {},
): Promise<boolean> {
  const key = sessionKey(token);
  if (!key) return false;
  const [result] = await db
    .update(sessions)
    .set({ lastSeenAt: (options.now ?? systemClock)() })
    .where(eq(sessions.idSha256, key));
  return result.affectedRows === 1;
}

/**
 * Replaces the session id and CSRF secret, keeping user, MFA and re-auth state (call after login
 * steps and privilege changes to prevent session fixation). `absoluteMs` restarts the absolute
 * lifetime from now; by default the old expiry is kept. Returns `null` for unknown sessions.
 */
export async function rotateSession(
  db: Database,
  token: string,
  options: SessionOptions & { absoluteMs?: number; mfaAt?: Date } = {},
): Promise<IssuedSession | null> {
  const key = sessionKey(token);
  if (!key) return null;
  const now = (options.now ?? systemClock)();
  return db.transaction(async (tx) => {
    const [old] = await tx.select().from(sessions).where(eq(sessions.idSha256, key)).for('update');
    if (!old) return null;
    await tx.delete(sessions).where(eq(sessions.idSha256, key));
    const issued = await createSession(
      tx,
      {
        userId: old.userId,
        ip: old.ip,
        userAgent: old.userAgent,
        mfaAt: options.mfaAt ?? old.mfaAt,
        absoluteMs: options.absoluteMs ?? Math.max(0, old.expiresAt.getTime() - now.getTime()),
      },
      { now: () => now, timeouts: options.timeouts },
    );
    if (old.reauthAt) {
      await tx
        .update(sessions)
        .set({ reauthAt: old.reauthAt })
        .where(eq(sessions.idSha256, sha256(issued.token)));
      issued.session.reauthAt = old.reauthAt;
    }
    return issued;
  });
}

export async function revokeSession(db: Database, token: string): Promise<boolean> {
  const key = sessionKey(token);
  if (!key) return false;
  const [result] = await db.delete(sessions).where(eq(sessions.idSha256, key));
  return result.affectedRows === 1;
}

/** Deletes every session of a user, optionally keeping the current one. Returns the count. */
export async function revokeAllSessionsForUser(
  db: Database,
  userId: UserId,
  options: { exceptToken?: string } = {},
): Promise<number> {
  const keep = options.exceptToken ? sessionKey(options.exceptToken) : null;
  const where: SQL | undefined = keep
    ? and(eq(sessions.userId, userId), ne(sessions.idSha256, keep))
    : eq(sessions.userId, userId);
  const [result] = await db.delete(sessions).where(where);
  return result.affectedRows;
}

/**
 * Counts one credential attempt through this session **before** it is checked (a single
 * conditional `UPDATE`, so a parallel burst cannot overshoot). Returns the attempt's number
 * (1 … {@link SESSION_AUTH_FAILURE_LIMIT}), or `null` when the session is unknown or has used up
 * its attempts, in which case it is deleted. After a failed check, call
 * {@link endSessionIfAttemptsExhausted}; a successful one resets the count
 * ({@link markSessionReauthenticated}, or a new session from {@link rotateSession}).
 */
export async function takeSessionAuthAttempt(db: Database, token: string): Promise<number | null> {
  const key = sessionKey(token);
  if (!key) return null;
  const [result] = await db
    .update(sessions)
    .set({ authFailures: sql`${sessions.authFailures} + 1` })
    .where(and(eq(sessions.idSha256, key), lt(sessions.authFailures, SESSION_AUTH_FAILURE_LIMIT)));
  if (result.affectedRows !== 1) {
    await db.delete(sessions).where(eq(sessions.idSha256, key));
    return null;
  }
  const [row] = await db
    .select({ n: sessions.authFailures })
    .from(sessions)
    .where(eq(sessions.idSha256, key));
  return row?.n ?? SESSION_AUTH_FAILURE_LIMIT;
}

/** Ends the session after a failed check that used its last attempt. */
export async function endSessionIfAttemptsExhausted(
  db: Database,
  token: string,
  attempt: number,
): Promise<boolean> {
  if (attempt < SESSION_AUTH_FAILURE_LIMIT) return false;
  return revokeSession(db, token);
}

/** Records that the second factor was verified for this session. */
export async function markSessionMfa(
  db: Database,
  token: string,
  options: { now?: Clock } = {},
): Promise<boolean> {
  const key = sessionKey(token);
  if (!key) return false;
  const [result] = await db
    .update(sessions)
    .set({ mfaAt: (options.now ?? systemClock)() })
    .where(eq(sessions.idSha256, key));
  return result.affectedRows === 1;
}

/** Records a successful re-authentication (password + TOTP) for this session; resets its count of wrong attempts. */
export async function markSessionReauthenticated(
  db: Database,
  token: string,
  options: { now?: Clock } = {},
): Promise<boolean> {
  const key = sessionKey(token);
  if (!key) return false;
  const now = (options.now ?? systemClock)();
  const [result] = await db
    .update(sessions)
    .set({ reauthAt: now, mfaAt: now, authFailures: 0 })
    .where(eq(sessions.idSha256, key));
  return result.affectedRows === 1;
}

/** True if the session completed the second factor. */
export function isSessionMfaComplete(session: Pick<Session, 'mfaAt'>): boolean {
  return session.mfaAt !== null;
}

/** True if the session re-authenticated within the last {@link REAUTH_VALIDITY_MS}. */
export function isReauthFresh(session: Pick<Session, 'reauthAt'>, now: Date = new Date()): boolean {
  if (!session.reauthAt) return false;
  const age = now.getTime() - session.reauthAt.getTime();
  return age >= 0 && age < REAUTH_VALIDITY_MS;
}

/** Constant-time comparison of a submitted CSRF token with the session's. */
export function verifyCsrfToken(session: Pick<Session, 'csrfToken'>, presented: string): boolean {
  return constantTimeEqual(Buffer.from(session.csrfToken), Buffer.from(presented));
}

/** Deletes sessions past their absolute or idle timeout. For the `sessions.purge` job. */
export async function purgeExpiredSessions(
  db: Database,
  options: SessionOptions = {},
): Promise<number> {
  const now = (options.now ?? systemClock)();
  const timeouts = options.timeouts ?? DEFAULT_SESSION_TIMEOUTS;
  const [result] = await db
    .delete(sessions)
    .where(or(lt(sessions.expiresAt, now), lt(sessions.lastSeenAt, addMs(now, -timeouts.idleMs))));
  return result.affectedRows;
}
