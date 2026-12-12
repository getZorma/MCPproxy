/**
 * Login, second factor, enrollment, re-authentication, sign-out and first-run setup, with the
 * session cookie handled. Call these from Server Actions only (they write cookies). They return
 * plain result objects; the pages decide what to show and where to `redirect()`.
 */
import { PENDING_LOGIN_MS, type TotpEnrollment } from '@zorma/auth';
import { getServices } from './container';
import { getRequestMeta } from './request';
import { ROUTES } from './routes';
import { passwordPolicyMessage } from './services';
import {
  clearSessionCookie,
  getSession,
  getSessionToken,
  setSessionCookie,
  setSessionCookieToken,
} from './session';

type RateLimited = { status: 'rate_limited'; retryAfterMs: number };

type SignInNext = typeof ROUTES.loginVerify | typeof ROUTES.loginEnroll;

export type SignInResult =
  { status: 'second_factor'; next: SignInNext } | { status: 'failure' } | RateLimited;

/**
 * Password step. On success a pending session (second factor outstanding, 10 minutes) is stored
 * in the cookie and `next` names the page to continue on. Every failure reason is the same
 * `failure`.
 */
export async function signIn(username: string, password: string): Promise<SignInResult> {
  const [services, meta] = await Promise.all([getServices(), getRequestMeta()]);
  const previous = await getSessionToken();
  const result = await (
    await services.login()
  ).beginLogin(username, password, meta.ip, meta.userAgent);
  if (result.status === 'failure' || result.status === 'rate_limited') return result;
  // A new login replaces whatever session the browser had.
  if (previous) await services.sessions.revoke(previous);
  await setSessionCookieToken(result.pendingToken, new Date(Date.now() + PENDING_LOGIN_MS));
  return {
    status: 'second_factor',
    next: result.status === 'totp_required' ? ROUTES.loginVerify : ROUTES.loginEnroll,
  };
}

/** Second step with a TOTP or recovery code. On success the cookie holds the full session. */
export async function verifySecondFactor(
  code: string,
): Promise<{ status: 'success'; usedRecoveryCode: boolean } | { status: 'failure' } | RateLimited> {
  const [services, meta, token] = await Promise.all([
    getServices(),
    getRequestMeta(),
    getSessionToken(),
  ]);
  if (!token) return { status: 'failure' };
  const result = await (await services.login()).completeLogin(token, code, meta.ip);
  if (result.status !== 'success') return result;
  await setSessionCookie(result.session);
  return { status: 'success', usedRecoveryCode: result.usedRecoveryCode };
}

/**
 * The TOTP secret of the pending login's enrollment: the `otpauth://` URI for the QR code and the
 * base32 secret. Creates one when there is none and otherwise shows the unconfirmed one again,
 * so reloading the page (or arriving from another site) does not invalidate a QR code the user
 * has already scanned. May be called from a Server Component.
 */
export async function beginEnrollment(): Promise<TotpEnrollment | null> {
  const current = await getSession();
  if (!current || current.session.mfaAt !== null) return null;
  const services = await getServices();
  return (await services.login()).startTotpEnrollment(current.token);
}

/**
 * Replaces the unconfirmed TOTP secret with a new one ("start over"). Only from a Server Action
 * (a POST, which the Origin check protects), never while rendering. False without a pending
 * login that is enrolling.
 */
export async function restartEnrollment(): Promise<boolean> {
  const current = await getSession();
  if (!current || current.session.mfaAt !== null) return false;
  const services = await getServices();
  const enrollment = await (
    await services.login()
  ).startTotpEnrollment(current.token, { restart: true });
  return enrollment !== null;
}

/** Confirms the first code; on success the cookie holds the full session. Show the codes once. */
export async function completeEnrollment(
  code: string,
): Promise<{ status: 'success'; recoveryCodes: string[] } | { status: 'failure' } | RateLimited> {
  const [services, meta, token] = await Promise.all([
    getServices(),
    getRequestMeta(),
    getSessionToken(),
  ]);
  if (!token) return { status: 'failure' };
  const result = await (await services.login()).completeTotpEnrollment(token, code, meta.ip);
  if (result.status !== 'success') return result;
  await setSessionCookie(result.session);
  return { status: 'success', recoveryCodes: result.recoveryCodes };
}

/**
 * Password + TOTP (or recovery code) for sensitive actions; afterwards actions with
 * `{ reauth: true }` pass for five minutes. The session id does not change.
 */
export async function reauthenticate(
  password: string,
  code: string,
): Promise<{ status: 'success' } | { status: 'failure' } | RateLimited> {
  const [services, meta, token] = await Promise.all([
    getServices(),
    getRequestMeta(),
    getSessionToken(),
  ]);
  if (!token) return { status: 'failure' };
  return (await services.login()).reauthenticate(token, password, code, meta.ip);
}

/** Ends the session and clears the cookie. */
export async function signOut(): Promise<void> {
  const token = await getSessionToken();
  if (token) await (await getServices()).sessions.revoke(token);
  await clearSessionCookie();
}

export type SetupResult =
  | { status: 'created'; next: SignInNext | typeof ROUTES.login }
  | { status: 'setup_unavailable' }
  | { status: 'invalid_code' }
  | { status: 'invalid_username' }
  | { status: 'username_taken' }
  | { status: 'weak_password'; message: string }
  | RateLimited;

/**
 * Creates the first admin with the setup code from the server log, then signs them in up to the
 * TOTP enrollment (pending session in the cookie, `next` = the enrollment page).
 */
export async function completeSetup(
  setupCode: string,
  username: string,
  password: string,
): Promise<SetupResult> {
  const [services, meta] = await Promise.all([getServices(), getRequestMeta()]);
  const created = await services.setup.createFirstAdmin(setupCode, username, password, meta.ip);
  if (!created.ok) {
    const error = created.error;
    switch (error.kind) {
      case 'rate_limited':
        return { status: 'rate_limited', retryAfterMs: error.retryAfterMs };
      case 'weak_password':
        return { status: 'weak_password', message: passwordPolicyMessage(error.violation) };
      default:
        return { status: error.kind };
    }
  }
  const signedIn = await signIn(username, password);
  return {
    status: 'created',
    next: signedIn.status === 'second_factor' ? signedIn.next : ROUTES.login,
  };
}
