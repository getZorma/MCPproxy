/**
 * Dashboard paths the session layer redirects to. Free of server imports, so `proxy.ts` and client
 * code may use it too.
 */
export const ROUTES = {
  home: '/',
  /** Password step. */
  login: '/login',
  /** Second step for enrolled users: TOTP or recovery code (pending session). */
  loginVerify: '/login/verify',
  /** First TOTP enrollment (pending session). */
  loginEnroll: '/login/enroll',
  /** First-run setup with the setup code from the server log. */
  setup: '/setup',
  /** Invite links: `/invite/<token>`. */
  invite: '/invite',
} as const;

const PUBLIC_PREFIXES = [ROUTES.login, ROUTES.setup, ROUTES.invite];

/** Paths that are reachable without a session cookie (everything else redirects to /login). */
export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

/** Personal security and profile pages of the signed-in user. */
export const ACCOUNT_ROUTES = {
  mySecurity: '/me/security',
  myProfile: '/me/profile',
} as const;
