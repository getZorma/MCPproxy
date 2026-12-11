import type { AppConfig } from '@zorma/shared';

type CookieConfig = Pick<AppConfig, 'secureCookies'>;

/**
 * Name of the session cookie. With an https `PUBLIC_BASE_URL` it carries the `__Host-` prefix
 * (Secure, no Domain, Path=/ are then enforced by the browser); plain-http development cannot use
 * that prefix, so it gets a plain name there. Derived from the configuration, never from request
 * headers.
 */
export function sessionCookieName(config: CookieConfig): string {
  return config.secureCookies ? '__Host-zorma_session' : 'zorma_session';
}

export interface SessionCookieOptions {
  httpOnly: true;
  secure: boolean;
  sameSite: 'lax';
  path: '/';
  expires: Date;
}

/**
 * Attributes of the session cookie. `SameSite=Lax` keeps the user signed in when following a link
 * to the dashboard; cross-site writes are stopped by the Origin check in `proxy.ts` and the CSRF
 * token in the action wrapper.
 */
export function sessionCookieOptions(config: CookieConfig, expires: Date): SessionCookieOptions {
  return { httpOnly: true, secure: config.secureCookies, sameSite: 'lax', path: '/', expires };
}
