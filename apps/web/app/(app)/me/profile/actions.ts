'use server';

import { AppError, ErrorCode } from '@zorma/shared';
import { z } from 'zod';
import { action } from '@/lib/actions/action';
import { updateOwnEmail } from '@/lib/server/account';

/** Sets or clears the user's own email address. */
export const updateEmailAction = action(
  z.object({ email: z.string().max(320) }),
  {},
  async ({ email }, ctx) => {
    const result = await updateOwnEmail(ctx.actor, email);
    if (!result.ok) {
      throw new AppError(ErrorCode.ValidationFailed, result.message, {
        details: { fieldErrors: { email: result.message } },
      });
    }
    return { email: result.email };
  },
);
