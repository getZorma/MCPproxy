import { users, type Database } from '@zorma/db';
import type { UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { addMs, MINUTE, SECOND, systemClock, type Clock } from './clock.ts';
import { hashPassword, verifyPassword } from './password.ts';
import type { AuthFailureLimiter } from './rate-limit.ts';
import type { SecretBox } from './secret-box.ts';
import {
  createSession,
  DEFAULT_SESSION_TIMEOUTS,
  markSessionReauthenticated,
  revokeSession,
  rotateSession,
  validateSession,
  type IssuedSession,
  type Session,
  type SessionTimeouts,
} from './sessions.ts';
import {
  beginTotpEnrollment,
  confirmTotpEnrollment,
  consumeRecoveryCode,
  hasConfirmedTotp,
  looksLikeRecoveryCode,
  verifyTotpCode,
  type TotpEnrollment,
} from './totp.ts';

/** First lockout after one failure; doubles per further failure. */
export const LOGIN_BACKOFF_BASE_MS = SECOND;
/** Upper bound of the per-account delay. There is no permanent lockout. */
export const LOGIN_BACKOFF_MAX_MS = 15 * MINUTE;
/** A login that passed the password step must finish the second factor within this time. */
export const PENDING_LOGIN_MS = 10 * MINUTE;

/** Per-account delay after `failedLogins` consecutive failures: 1 s, 2 s, 4 s, … up to 15 min. */
export function loginBackoffMs(failedLogins: number): number {
  if (failedLogins <= 0) return 0;
  const exponent = Math.min(failedLogins - 1, 30);
  return Math.min(LOGIN_BACKOFF_BASE_MS * 2 ** exponent, LOGIN_BACKOFF_MAX_MS);
}

export interface LoginServiceDeps {
  db: Database;
  secretBox: SecretBox;
  now?: Clock;
  sessionTimeouts?: SessionTimeouts;
  /** Per-IP limit for failed attempts; optional so tests and tools can omit it. */
  authFailures?: AuthFailureLimiter;
  /** Issuer shown in authenticator apps. */
  totpIssuer?: string;
}

/** The pending login is a real session with `mfa_at = NULL`, valid for {@link PENDING_LOGIN_MS}. */
export type BeginLoginResult =
  | { status: 'totp_required'; pendingToken: string }
  | { status: 'totp_enrollment_required'; pendingToken: string }
  | { status: 'failure' }
  | { status: 'rate_limited'; retryAfterMs: number };

export type CompleteLoginResult =
  | { status: 'success'; session: IssuedSession; usedRecoveryCode: boolean }
  | { status: 'failure' }
  | { status: 'rate_limited'; retryAfterMs: number };

export type CompleteEnrollmentResult =
  | { status: 'success'; session: IssuedSession; recoveryCodes: string[] }
  | { status: 'failure' }
  | { status: 'rate_limited'; retryAfterMs: number };

export interface LoginService {
  /**
   * Password step. Always performs exactly one Argon2 verification (a dummy one for unknown,
   * service, disabled or locked accounts) and returns the same `failure` for every reason.
   */
  beginLogin(
    username: string,
    password: string,
    ip: string | null,
    userAgent?: string | null,
  ): Promise<BeginLoginResult>;
  /** Second step with a TOTP code or a recovery code. Rotates the session id on success. */
  completeLogin(
    pendingToken: string,
    code: string,
    ip: string | null,
  ): Promise<CompleteLoginResult>;
  /** For `totp_enrollment_required`: creates the secret and returns the QR URI. */
  startTotpEnrollment(pendingToken: string): Promise<TotpEnrollment | null>;
  /** Confirms the first code, issues recovery codes and completes the login. */
  completeTotpEnrollment(
    pendingToken: string,
    code: string,
    ip: string | null,
  ): Promise<CompleteEnrollmentResult>;
  /**
   * Re-authentication (password + TOTP or recovery code) for sensitive actions; valid for
   * five minutes, see `isReauthFresh`. Failures count towards the account backoff.
   */
  reauthenticate(
    sessionToken: string,
    password: string,
    code: string,
    ip: string | null,
  ): Promise<
    { status: 'success' } | { status: 'failure' } | { status: 'rate_limited'; retryAfterMs: number }
  >;
}

type Limited = { status: 'rate_limited'; retryAfterMs: number };

export function createLoginService(deps: LoginServiceDeps): LoginService {
  const { db, secretBox } = deps;
  const clock = deps.now ?? systemClock;
  const timeouts = deps.sessionTimeouts ?? DEFAULT_SESSION_TIMEOUTS;
  const issuer = deps.totpIssuer ?? 'Zorma MCP';
  const totpDeps = { secretBox, now: clock };

  async function ipBlocked(ip: string | null): Promise<Limited | null> {
    if (!deps.authFailures) return null;
    const decision = await deps.authFailures.checkAuthFailures(ip);
    return decision.allowed
      ? null
      : { status: 'rate_limited', retryAfterMs: decision.retryAfterMs };
  }

  async function countIpFailure(ip: string | null): Promise<void> {
    await deps.authFailures?.takeAuthFailure(ip);
  }

  async function loadUser(where: { username: string } | { id: UserId }) {
    const [row] = await db
      .select({
        id: users.id,
        username: users.username,
        passwordHash: users.passwordHash,
        kind: users.kind,
        status: users.status,
        failedLogins: users.failedLogins,
        lockedUntil: users.lockedUntil,
      })
      .from(users)
      .where('id' in where ? eq(users.id, where.id) : eq(users.username, where.username))
      .limit(1);
    return row;
  }

  function isLocked(user: { lockedUntil: Date | null }, now: Date): boolean {
    return user.lockedUntil !== null && user.lockedUntil.getTime() > now.getTime();
  }

  /** Increments `failed_logins` and sets `locked_until` atomically (row lock). */
  async function recordAccountFailure(userId: UserId): Promise<void> {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ failedLogins: users.failedLogins })
        .from(users)
        .where(eq(users.id, userId))
        .for('update');
      if (!row) return;
      const failed = row.failedLogins + 1;
      await tx
        .update(users)
        .set({ failedLogins: failed, lockedUntil: addMs(clock(), loginBackoffMs(failed)) })
        .where(eq(users.id, userId));
    });
  }

  async function recordAccountSuccess(userId: UserId): Promise<void> {
    await db
      .update(users)
      .set({ failedLogins: 0, lockedUntil: null, lastLoginAt: clock() })
      .where(eq(users.id, userId));
  }

  /** Validates a pending (pre-MFA) session and returns it with the user's lock state. */
  async function loadPending(pendingToken: string) {
    const session = await validateSession(db, pendingToken, { now: clock, timeouts, touch: false });
    if (!session || session.mfaAt !== null) return null;
    const user = await loadUser({ id: session.userId });
    if (!user || user.status !== 'active') return null;
    return { session, user };
  }

  async function finishLogin(pendingToken: string, userId: UserId): Promise<IssuedSession | null> {
    const now = clock();
    const rotated = await rotateSession(db, pendingToken, {
      now: () => now,
      timeouts,
      mfaAt: now,
      absoluteMs: timeouts.absoluteMs,
    });
    if (rotated) await recordAccountSuccess(userId);
    return rotated;
  }

  async function verifySecondFactor(
    userId: UserId,
    code: string,
  ): Promise<{ ok: boolean; recovery: boolean }> {
    if (looksLikeRecoveryCode(code)) {
      return { ok: await consumeRecoveryCode(db, userId, code, { now: clock }), recovery: true };
    }
    return { ok: await verifyTotpCode(db, userId, code, totpDeps), recovery: false };
  }

  return {
    async beginLogin(username, password, ip, userAgent) {
      const limited = await ipBlocked(ip);
      if (limited) return limited;
      const now = clock();
      const name = username.trim();
      const user =
        name.length > 0 && name.length <= 64 ? await loadUser({ username: name }) : undefined;
      const usable =
        user !== undefined &&
        user.kind === 'human' &&
        user.status === 'active' &&
        !isLocked(user, now);
      const result = await verifyPassword(usable ? user.passwordHash : null, password);

      if (!usable || !result.ok) {
        await countIpFailure(ip);
        // Locked accounts are not extended by further attempts; there is no permanent lockout.
        if (user && usable) await recordAccountFailure(user.id);
        return { status: 'failure' };
      }
      if (result.needsRehash) {
        await db
          .update(users)
          .set({ passwordHash: await hashPassword(password) })
          .where(eq(users.id, user.id));
      }
      const enrolled = await hasConfirmedTotp(db, user.id);
      const pending = await createSession(
        db,
        { userId: user.id, ip, userAgent, mfaAt: null, absoluteMs: PENDING_LOGIN_MS },
        { now: clock, timeouts },
      );
      return {
        status: enrolled ? 'totp_required' : 'totp_enrollment_required',
        pendingToken: pending.token,
      };
    },

    async completeLogin(pendingToken, code, ip) {
      const limited = await ipBlocked(ip);
      if (limited) return limited;
      const pending = await loadPending(pendingToken);
      if (!pending || isLocked(pending.user, clock())) {
        await countIpFailure(ip);
        return { status: 'failure' };
      }
      const factor = await verifySecondFactor(pending.user.id, code);
      if (!factor.ok) {
        await countIpFailure(ip);
        await recordAccountFailure(pending.user.id);
        return { status: 'failure' };
      }
      const session = await finishLogin(pendingToken, pending.user.id);
      if (!session) return { status: 'failure' };
      return { status: 'success', session, usedRecoveryCode: factor.recovery };
    },

    async startTotpEnrollment(pendingToken) {
      const pending = await loadPending(pendingToken);
      if (!pending) return null;
      const result = await beginTotpEnrollment(
        db,
        pending.user.id,
        { issuer, accountName: pending.user.username },
        totpDeps,
      );
      return result.ok ? result.value : null;
    },

    async completeTotpEnrollment(pendingToken, code, ip) {
      const limited = await ipBlocked(ip);
      if (limited) return limited;
      const pending = await loadPending(pendingToken);
      if (!pending || isLocked(pending.user, clock())) {
        await countIpFailure(ip);
        return { status: 'failure' };
      }
      const confirmed = await confirmTotpEnrollment(db, pending.user.id, code, totpDeps);
      if (!confirmed.ok) {
        await countIpFailure(ip);
        await recordAccountFailure(pending.user.id);
        return { status: 'failure' };
      }
      const session = await finishLogin(pendingToken, pending.user.id);
      if (!session) return { status: 'failure' };
      return { status: 'success', session, recoveryCodes: confirmed.value.recoveryCodes };
    },

    async reauthenticate(sessionToken, password, code, ip) {
      const limited = await ipBlocked(ip);
      if (limited) return limited;
      const session: Session | null = await validateSession(db, sessionToken, {
        now: clock,
        timeouts,
      });
      const user = session?.mfaAt ? await loadUser({ id: session.userId }) : undefined;
      const usable = user !== undefined && user.status === 'active' && !isLocked(user, clock());
      const pw = await verifyPassword(usable ? user.passwordHash : null, password);
      const factor = usable && pw.ok ? await verifySecondFactor(user.id, code) : { ok: false };
      if (!usable || !pw.ok || !factor.ok) {
        await countIpFailure(ip);
        if (user && usable) await recordAccountFailure(user.id);
        return { status: 'failure' };
      }
      await markSessionReauthenticated(db, sessionToken, { now: clock });
      return { status: 'success' };
    },
  };
}

/** Ends a session (logout). */
export async function logout(db: Database, sessionToken: string): Promise<void> {
  await revokeSession(db, sessionToken);
}
