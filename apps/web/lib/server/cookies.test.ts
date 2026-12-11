import { describe, expect, it } from 'vitest';
import { sessionCookieName, sessionCookieOptions } from './cookies.ts';
import { isPublicPath } from './routes.ts';

describe('session cookie', () => {
  it('uses the __Host- prefix and Secure for an https public URL', () => {
    const config = { secureCookies: true };
    expect(sessionCookieName(config)).toBe('__Host-zorma_session');
    expect(sessionCookieOptions(config, new Date(0))).toMatchObject({
      secure: true,
      httpOnly: true,
      path: '/',
      sameSite: 'lax',
    });
  });

  it('drops both for plain-http development', () => {
    const config = { secureCookies: false };
    expect(sessionCookieName(config)).toBe('zorma_session');
    expect(sessionCookieOptions(config, new Date(0)).secure).toBe(false);
  });
});

describe('isPublicPath', () => {
  it('allows the login, setup and invite pages only', () => {
    for (const path of ['/login', '/login/verify', '/login/enroll', '/setup', '/invite/abc']) {
      expect(isPublicPath(path), path).toBe(true);
    }
    for (const path of ['/', '/admin/users', '/loginx', '/setup-other', '/me/tokens']) {
      expect(isPublicPath(path), path).toBe(false);
    }
  });
});
