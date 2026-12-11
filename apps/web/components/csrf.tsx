'use client';

import { createContext, useCallback, useContext, type ReactNode } from 'react';
import { CSRF_FIELD } from '@/lib/actions/csrf';

const CsrfContext = createContext<string | null>(null);

/** Provides the session's CSRF token to client components; rendered by the dashboard layout. */
export function CsrfProvider({ token, children }: { token: string; children: ReactNode }) {
  return <CsrfContext.Provider value={token}>{children}</CsrfContext.Provider>;
}

/** The CSRF token of the signed-in session (throws outside the dashboard layout). */
export function useCsrfToken(): string {
  const token = useContext(CsrfContext);
  if (token === null) throw new Error('useCsrfToken() used outside <CsrfProvider>');
  return token;
}

/**
 * Adds `_csrf` to an object passed to an `action()`-wrapped Server Action:
 * `const withCsrf = useWithCsrf(); await createGroup(withCsrf({ name }))`.
 */
export function useWithCsrf(): <T extends object>(input: T) => T & { _csrf: string } {
  const token = useCsrfToken();
  return useCallback(
    <T extends object>(input: T) => ({ ...input, [CSRF_FIELD]: token }) as T & { _csrf: string },
    [token],
  );
}

/** The token, or `null` outside the dashboard layout. */
export function useOptionalCsrfToken(): string | null {
  return useContext(CsrfContext);
}

/** Hidden input for `<form action={serverAction}>`. */
export function CsrfField() {
  return <input type="hidden" name={CSRF_FIELD} value={useCsrfToken()} />;
}
