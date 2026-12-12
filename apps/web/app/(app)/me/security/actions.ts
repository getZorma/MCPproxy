'use server';

import { redirect } from 'next/navigation';
import { AppError, ErrorCode } from '@zorma/shared';
import { z } from 'zod';
import { action } from '@/lib/actions/action';
import {
  changeOwnPassword,
  regenerateOwnRecoveryCodes,
  revokeAllOwnSessions,
  revokeOwnSession,
} from '@/lib/server/account';
import { clearSessionCookie, getSessionToken } from '@/lib/server/session';
import { ROUTES } from '@/lib/server/routes';

/** New recovery codes; they replace the old ones. Needs a recent password + code confirmation. */
/** Actions without parameters still receive `_csrf`, which `action()` strips before parsing. */
const noInput = z.record(z.string(), z.unknown());

export const regenerateRecoveryCodesAction = action(
  noInput,
  { reauth: true },
  async (_input, ctx) => ({ codes: await regenerateOwnRecoveryCodes(ctx.actor) }),
);

function invalid(message: string, fieldErrors?: Record<string, string>): never {
  throw new AppError(ErrorCode.ValidationFailed, message, {
    ...(fieldErrors && { details: { fieldErrors } }),
  });
}

/** Changes the password (current one required); the user's other sessions end. */
export const changePasswordAction = action(
  z.object({
    currentPassword: z.string().min(1, 'Enter your current password.').max(4096),
    newPassword: z.string().min(1, 'Choose a new password.').max(4096),
    confirm: z.string().max(4096),
  }),
  {},
  async (input, ctx) => {
    if (input.newPassword !== input.confirm) {
      invalid('The passwords do not match.', { confirm: 'The passwords do not match.' });
    }
    const token = await getSessionToken();
    if (!token) invalid('Your session has changed. Reload the page.');
    const result = await changeOwnPassword(ctx.actor, token, input);
    if (!result.ok) {
      invalid(
        result.message,
        result.field === 'form' ? undefined : { [result.field]: result.message },
      );
    }
    return { signedOutSessions: result.signedOutSessions };
  },
);

export const revokeSessionAction = action(
  z.object({ id: z.string().regex(/^[0-9a-f]{64}$/) }),
  {},
  async ({ id }, ctx) => {
    const token = await getSessionToken();
    return { revoked: token ? await revokeOwnSession(ctx.actor, token, id) : false };
  },
);

/** Ends every session of the user, this one included, and returns to the sign-in page. */
export const signOutEverywhereAction = action(noInput, {}, async (_input, ctx) => {
  await revokeAllOwnSessions(ctx.actor);
  await clearSessionCookie();
  redirect(ROUTES.login);
});
