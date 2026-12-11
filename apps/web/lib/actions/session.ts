import type { UserRole } from '@zorma/shared';

/** What the action wrapper needs to know about the caller. */
export interface ActionSession {
  user: { id: string; username: string; role: UserRole; totpEnrolled: boolean };
  /** When the user last confirmed password + TOTP in this session; `null` if never. */
  reauthAt: Date | null;
}

/** Supplies the session of the current request. The real implementation reads the session cookie. */
export interface SessionProvider {
  getSession(): Promise<ActionSession | null>;
}

/** Re-authentication stays valid for five minutes (docs/architecture.md). */
export const REAUTH_WINDOW_MS = 5 * 60 * 1000;

const KEY = Symbol.for('zorma.ui.sessionProvider');
type Holder = { [KEY]?: SessionProvider };

/** Development fake: a fixed admin whose re-authentication is always fresh. */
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
        ...overrides,
      };
    },
  };
}

/** Registers the provider. Call once at start-up (or in a test). Pass `null` to reset. */
export function setSessionProvider(provider: SessionProvider | null): void {
  const holder = globalThis as Holder;
  if (provider) holder[KEY] = provider;
  else delete holder[KEY];
}

/**
 * Returns the registered provider. Outside production an unregistered provider falls back to the
 * development fake; in production it fails closed (no session, so every action is refused).
 */
export function getSessionProvider(): SessionProvider {
  const registered = (globalThis as Holder)[KEY];
  if (registered) return registered;
  if (process.env.NODE_ENV === 'production') return { getSession: async () => null };
  return createDevSessionProvider();
}
