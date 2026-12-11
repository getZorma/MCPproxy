/**
 * Dashboard sessions on top of `@zorma/auth`: reading and validating the session cookie, the
 * `requireUser()` / `requireAdmin()` guards for pages, and setting / clearing the cookie (Server
 * Actions and Route Handlers only; Next.js forbids cookie writes during rendering).
 */
import { isReauthFresh, type IssuedSession, type Session } from '@zorma/auth';
import type { Actor } from '@zorma/core';
import { getConfig, type UserId } from '@zorma/shared';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { cache } from 'react';
import type { ActionSession, SessionProvider } from '../actions/session';
import { getServices } from './container';
import { sessionCookieName, sessionCookieOptions } from './cookies';
import { actorFor, getRequestMeta } from './request';
import { ROUTES } from './routes';

/** The signed-in user as pages and the shell see them. */
export interface DashboardUser {
  id: UserId;
  username: string;
  role: Session['role'];
  /** Always true for a full session (TOTP is mandatory); kept for the shell's banner. */
  totpEnrolled: boolean;
}

/** What `requireUser()` returns. */
export interface SignedIn {
  user: DashboardUser;
  session: Session;
  /** For service calls: `services.users.listUsers(signedIn.actor)`. */
  actor: Extract<Actor, { kind: 'user' }>;
  /** Password + TOTP confirmed within the last five minutes (pass to `reauthenticated` inputs). */
  reauthFresh: boolean;
  /** Embed as `_csrf` in forms that post to `action()`-wrapped Server Actions. */
  csrfToken: string;
}

interface CurrentSession {
  token: string;
  session: Session;
}

/** The raw session of this request, including a pending (pre-TOTP) one. Cached per request. */
export const getSession = cache(async (): Promise<CurrentSession | null> => {
  const config = getConfig();
  const token = (await cookies()).get(sessionCookieName(config))?.value;
  if (!token) return null;
  const services = await getServices();
  const session = await services.sessions.validate(token);
  return session ? { token, session } : null;
});

function toUser(session: Session): DashboardUser {
  return {
    id: session.userId,
    username: session.username,
    role: session.role,
    totpEnrolled: session.mfaAt !== null,
  };
}

/** Where a session waiting for its second factor continues. */
async function pendingStep(session: Session): Promise<string> {
  const services = await getServices();
  return (await services.sessions.hasConfirmedTotp(session.userId))
    ? ROUTES.loginVerify
    : ROUTES.loginEnroll;
}

/**
 * The signed-in user, or a redirect: no session → `/login`; second factor pending → the TOTP or
 * enrollment page. Cached per request, so layouts and pages may both call it.
 */
export const requireUser = cache(async (): Promise<SignedIn> => {
  const current = await getSession();
  if (!current) redirect(ROUTES.login);
  const { session } = current;
  if (session.mfaAt === null) redirect(await pendingStep(session));
  const user = toUser(session);
  return {
    user,
    session,
    actor: actorFor(user, await getRequestMeta()),
    reauthFresh: isReauthFresh(session),
    csrfToken: session.csrfToken,
  };
});

/** Like {@link requireUser}, and answers 404 to everyone but admins (admin pages do not exist for them). */
export const requireAdmin = cache(async (): Promise<SignedIn> => {
  const signedIn = await requireUser();
  if (signedIn.user.role !== 'admin') notFound();
  return signedIn;
});

/**
 * For the TOTP and enrollment pages: the pending session, or a redirect (full session → home,
 * none → `/login`). `step` says which of the two pages is the right one.
 */
export async function requirePendingLogin(): Promise<{
  session: Session;
  step: 'verify' | 'enroll';
}> {
  const current = await getSession();
  if (!current) redirect(ROUTES.login);
  if (current.session.mfaAt !== null) redirect(ROUTES.home);
  const next = await pendingStep(current.session);
  return { session: current.session, step: next === ROUTES.loginVerify ? 'verify' : 'enroll' };
}

/** For `/login` and `/setup`: a fully signed-in user goes home instead. */
export async function redirectIfSignedIn(): Promise<void> {
  const current = await getSession();
  if (current && current.session.mfaAt !== null) redirect(ROUTES.home);
}

/** Returns the signed-in user, or `null` (no session or second factor pending). Never redirects. */
export async function getSignedInUser(): Promise<DashboardUser | null> {
  const current = await getSession();
  return current && current.session.mfaAt !== null ? toUser(current.session) : null;
}

// ---------------------------------------------------------------------------------------------
// Cookie writes (Server Actions / Route Handlers only)

/** Stores a session token in the cookie, expiring with the session's absolute lifetime. */
export async function setSessionCookie(issued: Pick<IssuedSession, 'token' | 'session'>) {
  const config = getConfig();
  (await cookies()).set(
    sessionCookieName(config),
    issued.token,
    sessionCookieOptions(config, issued.session.expiresAt),
  );
}

/** Same, for a token whose expiry is known separately (the pending login token). */
export async function setSessionCookieToken(token: string, expires: Date) {
  const config = getConfig();
  (await cookies()).set(sessionCookieName(config), token, sessionCookieOptions(config, expires));
}

export async function clearSessionCookie() {
  const config = getConfig();
  (await cookies()).delete({
    name: sessionCookieName(config),
    path: '/',
    secure: config.secureCookies,
    httpOnly: true,
    sameSite: 'lax',
  });
}

/** The raw cookie value, for flows that hand it to `@zorma/auth` (login steps, re-auth). */
export async function getSessionToken(): Promise<string | null> {
  return (await cookies()).get(sessionCookieName(getConfig()))?.value ?? null;
}

// ---------------------------------------------------------------------------------------------
// Session provider for the `action()` wrapper

/** Reads the session cookie for `action()`. Pending (pre-TOTP) sessions count as signed out. */
export const sessionProvider: SessionProvider = {
  async getSession(): Promise<ActionSession | null> {
    const current = await getSession();
    if (!current || current.session.mfaAt === null) return null;
    const meta = await getRequestMeta();
    return {
      user: toUser(current.session),
      reauthAt: current.session.reauthAt,
      csrfToken: current.session.csrfToken,
      ip: meta.ip,
      requestId: meta.requestId,
    };
  },
};
