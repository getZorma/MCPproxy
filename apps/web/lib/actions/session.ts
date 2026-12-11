import type { UserRole } from '@zorma/shared';

/** What the action wrapper needs to know about the caller. */
export interface ActionSession {
  user: { id: string; username: string; role: UserRole; totpEnrolled: boolean };
  /** When the user last confirmed password + TOTP in this session; `null` if never. */
  reauthAt: Date | null;
  /**
   * The session's CSRF token; every action call must carry it as `_csrf`. `null` switches the
   * check off and is only used by the test fake.
   */
  csrfToken: string | null;
  /** Client IP of the request, for the audit `Actor`. */
  ip: string | null;
  /** Request id, for the audit `Actor` and log correlation. */
  requestId: string;
}

/** Supplies the session of the current request. The real implementation reads the session cookie. */
export interface SessionProvider {
  getSession(): Promise<ActionSession | null>;
}

/** Re-authentication stays valid for five minutes (docs/architecture.md). */
export const REAUTH_WINDOW_MS = 5 * 60 * 1000;

const KEY = Symbol.for('zorma.ui.sessionProvider');
type Holder = { [KEY]?: SessionProvider };

/** Test fake: a fixed admin whose re-authentication is always fresh and who skips the CSRF check. */
export function createDevSessionProvider(overrides?: Partial<ActionSession>): SessionProvider {
  return {
    async getSession() {
      return {
        user: {
          id: '00000000-0000-7000-8000-000000000001',
          username: 'dev-admin',
          role: 'admin',
          totpEnrolled: true,
        },
        reauthAt: new Date(),
        csrfToken: null,
        ip: null,
        requestId: 'test-request',
        ...overrides,
      };
    },
  };
}

/** Overrides the provider (tests). Pass `null` to go back to the real cookie-backed one. */
export function setSessionProvider(provider: SessionProvider | null): void {
  const holder = globalThis as Holder;
  if (provider) holder[KEY] = provider;
  else delete holder[KEY];
}

/** The real provider, loaded on first use so this module stays free of server-only imports. */
const cookieSessionProvider: SessionProvider = {
  async getSession() {
    const { sessionProvider } = await import('../server/session');
    return sessionProvider.getSession();
  },
};

/** Returns the overriding provider if one is set, otherwise the real cookie-backed one. */
export function getSessionProvider(): SessionProvider {
  return (globalThis as Holder)[KEY] ?? cookieSessionProvider;
}
