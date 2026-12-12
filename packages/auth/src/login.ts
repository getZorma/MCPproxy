import { users, type Database } from '@zorma/db';
import { USERNAME_MAX_LENGTH, type UserId } from '@zorma/shared';
import { and, eq, gt, isNull, lte, or } from 'drizzle-orm';
import { addMs, HOUR, MINUTE, SECOND, systemClock, type Clock } from './clock.ts';
import { hashPassword, verifyPassword } from './password.ts';
import { createDbRateLimiter, type AuthFailureLimiter, type FixedWindow } from './rate-limit.ts';
import type { SecretBox } from './secret-box.ts';
import {
  createSession,
  DEFAULT_SESSION_TIMEOUTS,
  endSessionIfAttemptsExhausted,
  markSessionReauthenticated,
  revokeSession,
  rotateSession,
  takeSessionAuthAttempt,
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

/*
 * Per-account throttling, and why it is not a lockout.
 *
 * A lock that grows with every wrong password (the earlier design: 1 s doubling to 15 minutes,
 * reset only by a successful login) lets anyone who knows a username keep that account locked
 * with one request every 15 minutes. So the per-account part is only a short throttle: after
 * `n` consecutive failures, attempts for the account are refused (with the same generic failure)
 * for 1 s · 2^(n−1), capped at {@link LOGIN_BACKOFF_MAX_MS}. Refused attempts do not extend the
 * throttle, and once it has passed the correct password works again, whatever happened before.
 *
 * Brute force is bounded elsewhere:
 * - the per-IP failure limit (`AuthFailureLimiter`, keyed by IPv4 address or IPv6 /64), checked
 *   before the account is even looked at, so a blocked IP no longer touches the account;
 * - a per-account ceiling of {@link ACCOUNT_FAILURE_WINDOW} failures per hour, counted from every
 *   IP. Above it the throttle stays at its maximum for every further failure (it no longer starts
 *   again at 1 s after a successful login) instead of locking the account. With the cap at 8 s
 *   this keeps guessing on one account to about one attempt per 8 s, from any number of
 *   addresses;
 * - Argon2id on every password step.
 * An attacker who keeps sending wrong passwords at least every 8 s (which the per-IP limit forces
 * to come from several addresses) can delay a login, but the account is usable again at most 8 s
 * after they stop. Every refusal returns the same `{ status: 'failure' }`.
 *
 * Count before checking. Every limit is taken atomically *before* the credential is checked, so
 * a parallel burst gets no more checks than the limits allow (reading a limit first and counting
 * after the check let thousands of concurrent guesses through):
 * - the per-IP slot is taken with an atomic increment (`takeAuthAttempt`) and refunded when the
 *   credential was right;
 * - the account attempt is claimed with one conditional `UPDATE` that already counts it as a
 *   failure and sets the throttle (`claimAccount`); only the request whose `UPDATE` changed the
 *   row checks its credential, every other one fails unchecked. A right password hands the
 *   attempt back; a completed login resets the counter;
 * - second-factor codes (and re-authentications) are also counted per session, before the check:
 *   after `SESSION_AUTH_FAILURE_LIMIT` wrong ones the session ends, so a pending login
 *   allows at most that many TOTP or recovery-code guesses before the password step (Argon2, the
 *   per-IP limit and the throttle) has to be repeated;
 * - Argon2 runs through a small process-wide semaphore (`argon2Slots`), so a burst queues instead
 *   of occupying every libuv threadpool thread.
 */

/** Throttle after the first failure; doubles per further consecutive failure. */
export const LOGIN_BACKOFF_BASE_MS = SECOND;
/** Upper bound of the per-account throttle. There is no lockout beyond it. */
export const LOGIN_BACKOFF_MAX_MS = 8 * SECOND;
/** Failed attempts per account and hour above which the throttle stays at its maximum. */
export const ACCOUNT_FAILURE_WINDOW: FixedWindow = { limit: 20, windowMs: HOUR };
/** A login that passed the password step must finish the second factor within this time. */
export const PENDING_LOGIN_MS = 10 * MINUTE;

/**
 * Per-account throttle after `failedLogins` consecutive failures: 1 s, 2 s, 4 s, 8 s, 8 s, …
 * With `overHourlyCeiling` it is always the maximum.
 */
export function loginBackoffMs(failedLogins: number, overHourlyCeiling = false): number {
  if (failedLogins <= 0) return 0;
  if (overHourlyCeiling) return LOGIN_BACKOFF_MAX_MS;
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
   * service, disabled or throttled accounts) and returns the same `failure` for every reason.
   */
  beginLogin(
    username: string,
    password: string,
    ip: string | null,
    userAgent?: string | null,
  ): Promise<BeginLoginResult>;
  /**
   * Second step with a TOTP code or a recovery code. Rotates the session id on success. After
   * `SESSION_AUTH_FAILURE_LIMIT` wrong codes the pending login ends.
   */
  completeLogin(
    pendingToken: string,
    code: string,
    ip: string | null,
  ): Promise<CompleteLoginResult>;
  /**
   * For `totp_enrollment_required`: returns the secret and QR URI to show. An unconfirmed secret
   * is shown again; `restart` (an explicit "start over") replaces it with a new one.
   */
  startTotpEnrollment(
    pendingToken: string,
    options?: { restart?: boolean },
  ): Promise<TotpEnrollment | null>;
  /** Confirms the first code, issues recovery codes and completes the login. */
  completeTotpEnrollment(
    pendingToken: string,
    code: string,
    ip: string | null,
  ): Promise<CompleteEnrollmentResult>;
  /**
   * Checks a signed-in user's current password (e.g. before changing it) with the same limits as
   * a login: the per-IP slot and the account claim are taken before the check, failures count
   * towards the account throttle, and exactly one Argon2 verification runs.
   */
  checkPassword(
    userId: UserId,
    password: string,
    ip: string | null,
  ): Promise<
    { status: 'success' } | { status: 'failure' } | { status: 'rate_limited'; retryAfterMs: number }
  >;
  /**
   * Re-authentication (password + TOTP or recovery code) for sensitive actions; valid for
   * five minutes, see `isReauthFresh`. Failures count towards the account throttle, and after
   * `SESSION_AUTH_FAILURE_LIMIT` wrong confirmations in a row the session ends.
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

/** The per-IP slot of one attempt: handed back when the credential was correct. */
interface IpSlot {
  refund(): Promise<void>;
}

const NO_IP_LIMIT: IpSlot = { refund: async () => undefined };

/** A user id that never exists (UUIDv7 ids are never all zero): target of the dummy statements. */
const NO_USER = '00000000-0000-0000-0000-000000000000' as UserId;

/**
 * The account's next attempt, taken by {@link createLoginService}'s `claimAccount`: the values it
 * wrote, so that later updates only apply while no other attempt has taken the account since.
 */
interface AccountClaim {
  userId: UserId;
  failedLogins: number;
  lockedUntil: Date;
}

export function createLoginService(deps: LoginServiceDeps): LoginService {
  const { db, secretBox } = deps;
  const clock = deps.now ?? systemClock;
  const timeouts = deps.sessionTimeouts ?? DEFAULT_SESSION_TIMEOUTS;
  const issuer = deps.totpIssuer ?? 'Zorma MCP';
  const totpDeps = { secretBox, now: clock };
  const accountFailures = createDbRateLimiter(db, { now: clock });

  /**
   * Takes the per-IP slot for one attempt before anything is checked (count before checking):
   * of a parallel burst at most the limit gets through. Refund it when the credential was right.
   */
  async function takeIpSlot(ip: string | null): Promise<IpSlot | Limited> {
    if (!deps.authFailures) return NO_IP_LIMIT;
    const attempt = await deps.authFailures.takeAuthAttempt(ip);
    return attempt.allowed
      ? attempt
      : { status: 'rate_limited', retryAfterMs: attempt.retryAfterMs };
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

  /** Outside the short per-account throttle (a longer value is a lock of the earlier design). */
  const notThrottled = (now: Date) =>
    or(
      isNull(users.lockedUntil),
      lte(users.lockedUntil, now),
      gt(users.lockedUntil, addMs(now, LOGIN_BACKOFF_MAX_MS)),
    );

  /**
   * Takes the account's next attempt atomically, before the credential is checked: one
   * conditional `UPDATE` that counts the attempt as a failure in advance (`failed_logins + 1`,
   * throttle 1 s · 2^n) and only matches while the account is outside its throttle and nobody
   * else took it since `user` was read. Of a parallel burst exactly one request gets the claim and
   * checks its credential; the others fail without a check. Returns `null` when not claimed.
   */
  async function claimAccount(user: {
    id: UserId;
    failedLogins: number;
    lockedUntil: Date | null;
  }): Promise<AccountClaim | null> {
    const now = clock();
    const failedLogins = user.failedLogins + 1;
    const lockedUntil = addMs(now, loginBackoffMs(failedLogins));
    const [result] = await db
      .update(users)
      .set({ failedLogins, lockedUntil })
      .where(
        and(eq(users.id, user.id), eq(users.failedLogins, user.failedLogins), notThrottled(now)),
      );
    return result.affectedRows === 1 ? { userId: user.id, failedLogins, lockedUntil } : null;
  }

  /** The claim's own row state: later writes apply only if no other attempt took the account. */
  const stillClaimed = (claim: AccountClaim) =>
    and(
      eq(users.id, claim.userId),
      eq(users.failedLogins, claim.failedLogins),
      eq(users.lockedUntil, claim.lockedUntil),
    );

  /**
   * The claimed attempt failed. It is already counted; above the hourly per-account ceiling the
   * throttle is raised to its maximum. Without a claim (unknown, disabled, service or throttled
   * account) the same statements run against nothing, so the response time does not tell these
   * cases apart from a wrong password for an existing account.
   */
  async function attemptFailed(claim: AccountClaim | null): Promise<void> {
    const target = claim ?? {
      userId: NO_USER,
      failedLogins: 1,
      lockedUntil: addMs(clock(), loginBackoffMs(1)),
    };
    const hourly = await accountFailures.hit(
      claim ? `login-fail:user:${claim.userId}` : 'login-fail:user:none',
      ACCOUNT_FAILURE_WINDOW,
    );
    await db
      .update(users)
      .set({
        lockedUntil:
          claim && !hourly.allowed ? addMs(clock(), LOGIN_BACKOFF_MAX_MS) : target.lockedUntil,
      })
      .where(stillClaimed(target));
  }

  /** The statement of {@link claimAccount} for an account that cannot be claimed: matches no row. */
  async function dummyClaim(): Promise<null> {
    await claimAccount({ id: NO_USER, failedLogins: 0, lockedUntil: null });
    return null;
  }

  /**
   * The claimed attempt was right, but the login is not complete yet (password step) or the
   * counter is not reset by it (re-authentication): hands the attempt back.
   */
  async function releaseClaim(claim: AccountClaim): Promise<void> {
    await db
      .update(users)
      .set({ failedLogins: claim.failedLogins - 1, lockedUntil: null })
      .where(stillClaimed(claim));
  }

  async function recordAccountSuccess(userId: UserId): Promise<void> {
    await db
      .update(users)
      .set({ failedLogins: 0, lockedUntil: null, lastLoginAt: clock() })
      .where(eq(users.id, userId));
  }

  /** Validates a pending (pre-MFA) session and returns it with the user's throttle state. */
  async function loadPending(pendingToken: string) {
    const session = await validateSession(db, pendingToken, {
      now: clock,
      timeouts,
      touch: false,
      allowPending: true,
    });
    if (!session || session.mfaAt !== null) return null;
    const user = await loadUser({ id: session.userId });
    if (!user || user.status !== 'active') return null;
    return { session, user };
  }

  /**
   * Takes the account claim and then the session's attempt (both counted before the check).
   * `null`: no check may run (throttled, taken by a parallel request, or the session used up its
   * attempts and is gone).
   */
  async function claimForSession(
    user: { id: UserId; failedLogins: number; lockedUntil: Date | null },
    sessionToken: string,
  ): Promise<{ claim: AccountClaim; attempt: number } | null> {
    const claim = await claimAccount(user);
    if (!claim) return null;
    const attempt = await takeSessionAuthAttempt(db, sessionToken);
    if (attempt === null) {
      await releaseClaim(claim);
      return null;
    }
    return { claim, attempt };
  }

  async function sessionAttemptFailed(
    taken: { claim: AccountClaim; attempt: number },
    sessionToken: string,
  ): Promise<void> {
    await attemptFailed(taken.claim);
    await endSessionIfAttemptsExhausted(db, sessionToken, taken.attempt);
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
      const slot = await takeIpSlot(ip);
      if ('status' in slot) return slot;
      const name = username.trim();
      const user =
        name.length > 0 && name.length <= USERNAME_MAX_LENGTH
          ? await loadUser({ username: name })
          : undefined;
      const eligible = user !== undefined && user.kind === 'human' && user.status === 'active';
      // The claim statement runs for every account, matching nothing when it is not eligible.
      const claim = eligible ? await claimAccount(user) : await dummyClaim();
      // Exactly one Argon2 verification, a dummy one without a claim.
      const result = await verifyPassword(claim ? user!.passwordHash : null, password);

      if (!claim || !result.ok) {
        await attemptFailed(claim);
        return { status: 'failure' };
      }
      // The password step alone does not reset the counter; only a completed login does.
      await releaseClaim(claim);
      await slot.refund();
      if (result.needsRehash) {
        await db
          .update(users)
          .set({ passwordHash: await hashPassword(password) })
          .where(eq(users.id, claim.userId));
      }
      const enrolled = await hasConfirmedTotp(db, claim.userId);
      const pending = await createSession(
        db,
        { userId: claim.userId, ip, userAgent, mfaAt: null, absoluteMs: PENDING_LOGIN_MS },
        { now: clock, timeouts },
      );
      return {
        status: enrolled ? 'totp_required' : 'totp_enrollment_required',
        pendingToken: pending.token,
      };
    },

    async completeLogin(pendingToken, code, ip) {
      const slot = await takeIpSlot(ip);
      if ('status' in slot) return slot;
      const pending = await loadPending(pendingToken);
      const taken = pending ? await claimForSession(pending.user, pendingToken) : null;
      if (!pending || !taken) return { status: 'failure' };
      const factor = await verifySecondFactor(pending.user.id, code);
      if (!factor.ok) {
        await sessionAttemptFailed(taken, pendingToken);
        return { status: 'failure' };
      }
      const session = await finishLogin(pendingToken, pending.user.id);
      if (!session) return { status: 'failure' };
      await slot.refund();
      return { status: 'success', session, usedRecoveryCode: factor.recovery };
    },

    async startTotpEnrollment(pendingToken, options = {}) {
      const pending = await loadPending(pendingToken);
      if (!pending) return null;
      const result = await beginTotpEnrollment(
        db,
        pending.user.id,
        { issuer, accountName: pending.user.username },
        totpDeps,
        { restart: options.restart ?? false },
      );
      return result.ok ? result.value : null;
    },

    async completeTotpEnrollment(pendingToken, code, ip) {
      const slot = await takeIpSlot(ip);
      if ('status' in slot) return slot;
      const pending = await loadPending(pendingToken);
      const taken = pending ? await claimForSession(pending.user, pendingToken) : null;
      if (!pending || !taken) return { status: 'failure' };
      const confirmed = await confirmTotpEnrollment(db, pending.user.id, code, totpDeps);
      if (!confirmed.ok) {
        await sessionAttemptFailed(taken, pendingToken);
        return { status: 'failure' };
      }
      const session = await finishLogin(pendingToken, pending.user.id);
      if (!session) return { status: 'failure' };
      await slot.refund();
      return { status: 'success', session, recoveryCodes: confirmed.value.recoveryCodes };
    },

    async checkPassword(userId, password, ip) {
      const slot = await takeIpSlot(ip);
      if ('status' in slot) return slot;
      const user = await loadUser({ id: userId });
      const eligible = user !== undefined && user.kind === 'human' && user.status === 'active';
      const claim = eligible ? await claimAccount(user) : await dummyClaim();
      const result = await verifyPassword(claim ? user!.passwordHash : null, password);
      if (!claim || !result.ok) {
        await attemptFailed(claim);
        return { status: 'failure' };
      }
      await releaseClaim(claim);
      await slot.refund();
      return { status: 'success' };
    },

    async reauthenticate(sessionToken, password, code, ip) {
      const slot = await takeIpSlot(ip);
      if ('status' in slot) return slot;
      const session: Session | null = await validateSession(db, sessionToken, {
        now: clock,
        timeouts,
      });
      const user = session?.mfaAt ? await loadUser({ id: session.userId }) : undefined;
      const taken =
        user !== undefined && user.status === 'active'
          ? await claimForSession(user, sessionToken)
          : null;
      const pw = await verifyPassword(taken ? user!.passwordHash : null, password);
      const factor = taken && pw.ok ? await verifySecondFactor(user!.id, code) : { ok: false };
      if (!taken || !pw.ok || !factor.ok) {
        if (taken) await sessionAttemptFailed(taken, sessionToken);
        else await attemptFailed(null);
        return { status: 'failure' };
      }
      await markSessionReauthenticated(db, sessionToken, { now: clock });
      await releaseClaim(taken.claim);
      await slot.refund();
      return { status: 'success' };
    },
  };
}

/** Ends a session (logout). */
export async function logout(db: Database, sessionToken: string): Promise<void> {
  await revokeSession(db, sessionToken);
}
