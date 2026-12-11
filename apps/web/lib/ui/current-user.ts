import type { UserRole } from '@zorma/shared';

/** The signed-in user as the dashboard shell needs to know them. */
export interface CurrentUser {
  id: string;
  username: string;
  role: UserRole;
  totpEnrolled: boolean;
}

const DEV_USER: CurrentUser = {
  id: '00000000-0000-7000-8000-000000000001',
  username: 'dev-admin',
  role: 'admin',
  totpEnrolled: true,
};

/**
 * Returns the user of the current request, or `null` when nobody is signed in.
 *
 * STUB: until the session service lands this returns a fixed development admin. The real
 * implementation replaces this function body (read the session cookie, load the user). The stub
 * fails closed in production builds so it can never grant access by accident.
 */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  if (process.env.NODE_ENV === 'production') return null;
  return DEV_USER;
}
