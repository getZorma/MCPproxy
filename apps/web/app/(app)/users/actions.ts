'use server';

import { ErrorCode, Result, type ApiTokenId, type UserId } from '@zorma/shared';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';
import { resetTwoFactor } from '@/lib/server/identity-admin';
import { ROUTES } from '@/lib/server/routes';

const id = z.uuid();
const role = z.enum(['admin', 'user']);

function refresh(userId?: string) {
  revalidatePath('/users');
  if (userId) revalidatePath(`/users/${userId}`);
}

async function inviteUrl(token: string): Promise<string> {
  const { config } = await getServices();
  return `${config.publicBaseUrl}${ROUTES.invite}/${token}`;
}

export const createUserAction = action(
  z.object({
    username: z.string().trim().min(1, 'Enter a username.').max(64),
    email: z.string().trim().max(320).optional(),
    role,
    kind: z.enum(['human', 'service']),
  }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    const { user, invite } = unwrap(
      await services.users.createUser(
        ctx.actor,
        {
          username: input.username,
          email: input.email || null,
          role: input.role,
          kind: input.kind,
        },
        ctx.reauthenticated,
      ),
    );
    refresh();
    return {
      id: user.id,
      username: user.username,
      invite: invite
        ? { url: await inviteUrl(invite.token), expiresAt: invite.expiresAt.toISOString() }
        : null,
    };
  },
);

export const updateEmailAction = action(
  z.object({ id, email: z.string().trim().max(320) }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    unwrap(await services.users.updateEmail(ctx.actor, input.id, input.email || null));
    refresh(input.id);
    return { saved: true };
  },
);

export const setRoleAction = action(
  z.object({ id, role }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    unwrap(await services.users.setRole(ctx.actor, input.id, input.role, ctx.reauthenticated));
    refresh(input.id);
    return { saved: true };
  },
);

export const setStatusAction = action(
  z.object({ id, status: z.enum(['active', 'disabled']) }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    unwrap(await services.users.setStatus(ctx.actor, input.id, input.status, ctx.reauthenticated));
    refresh(input.id);
    return { saved: true };
  },
);

export const deleteUserAction = action(z.object({ id }), { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  const { deletedGrants } = unwrap(
    await services.users.deleteUser(ctx.actor, input.id, ctx.reauthenticated),
  );
  refresh();
  revalidatePath('/groups');
  return { deletedGrants };
});

/** A fresh invite link: the password reset of an existing user. */
export const newInviteAction = action(z.object({ id }), { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  const invite = unwrap(
    await services.users.resetPassword(ctx.actor, input.id, ctx.reauthenticated),
  );
  return { url: await inviteUrl(invite.token), expiresAt: invite.expiresAt.toISOString() };
});

export const resetTwoFactorAction = action(
  z.object({ id }),
  { role: 'admin', reauth: true },
  async (input, ctx) => {
    const services = await getServices();
    unwrap(await resetTwoFactor(services, ctx.actor, input.id));
    refresh(input.id);
    return { reset: true };
  },
);

export const revokeTokenAction = action(
  z.object({ userId: id, tokenId: id }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    // `tokens.revoke` is not scoped to a user for admins, so check the token belongs to this page's user.
    const listed = unwrap(
      await services.tokens.list(ctx.actor, { userId: input.userId as UserId }),
    );
    if (!listed.some((token) => token.id === input.tokenId)) {
      unwrap(Result.err({ code: ErrorCode.NotFound, message: 'Token not found' }));
    }
    unwrap(await services.tokens.revoke(ctx.actor, input.tokenId as ApiTokenId));
    refresh(input.userId);
    return { revoked: true };
  },
);
