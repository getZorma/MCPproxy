'use server';

import { ErrorCode } from '@zorma/shared';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { action, type ActionResult } from '../actions/action';
import { reauthenticate, signOut } from './auth-flows';
import { ROUTES } from './routes';

const reauthSchema = z.object({
  password: z.string().min(1, 'Enter your password.').max(4096),
  code: z.string().trim().min(6, 'Enter the code from your authenticator app.').max(32),
});

/**
 * Re-authentication for the `ReauthDialog` (password + TOTP or recovery code). Afterwards actions
 * with `{ reauth: true }` pass for five minutes.
 */
export async function reauthAction(
  input: z.input<typeof reauthSchema> & { _csrf?: string },
): Promise<ActionResult<{ reauthenticated: true }>> {
  const run = action(reauthSchema, {}, async ({ password, code }) => {
    const result = await reauthenticate(password, code);
    if (result.status === 'success') return { reauthenticated: true as const };
    return result;
  });
  const result = await run(input);
  if (!result.ok || 'reauthenticated' in result.data) {
    return result as ActionResult<{ reauthenticated: true }>;
  }
  const failed = result.data;
  return failed.status === 'rate_limited'
    ? {
        ok: false,
        code: ErrorCode.RateLimited,
        message: `Too many attempts. Try again in ${Math.ceil(failed.retryAfterMs / 1000)} seconds.`,
      }
    : { ok: false, code: ErrorCode.ValidationFailed, message: 'Password or code is not correct.' };
}

/** Ends the session and goes to the login page (for the user menu's sign-out form). */
export async function signOutAction(): Promise<void> {
  await signOut();
  redirect(ROUTES.login);
}
