import type { UserRole } from '@zorma/shared';
import { getSignedInUser } from '@/lib/server/session';

/** The signed-in user as the dashboard shell needs to know them. */
export interface CurrentUser {
  id: string;
  username: string;
  role: UserRole;
  totpEnrolled: boolean;
}

/**
 * Returns the user of the current request, or `null` when nobody is fully signed in (no or an
 * invalid session cookie, or the second factor is still pending). Never redirects; pages that
 * need a user call `requireUser()` / `requireAdmin()` from `@/lib/server/session` instead.
 */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  return getSignedInUser();
}
