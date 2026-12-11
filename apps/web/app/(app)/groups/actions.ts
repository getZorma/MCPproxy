'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { ErrorCode, Result } from '@zorma/shared';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';
import { membershipAccess } from '@/lib/server/identity-admin';

const id = z.uuid();

function refresh(groupId?: string, userId?: string) {
  revalidatePath('/groups');
  if (groupId) revalidatePath(`/groups/${groupId}`);
  if (userId) revalidatePath(`/users/${userId}`);
  revalidatePath('/users');
}

const nameField = z.string().trim().min(1, 'Enter a name.').max(128);
const descriptionField = z.string().trim().max(2000);

export const createGroupAction = action(
  z.object({ name: nameField, description: descriptionField.optional() }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    const group = unwrap(await services.groups.createGroup(ctx.actor, input));
    refresh();
    return { id: group.id, name: group.name };
  },
);

export const updateGroupAction = action(
  z.object({ id, name: nameField, description: descriptionField }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    unwrap(await services.groups.renameGroup(ctx.actor, input.id, input.name));
    unwrap(await services.groups.describeGroup(ctx.actor, input.id, input.description || null));
    refresh(input.id);
    return { saved: true };
  },
);

export const deleteGroupAction = action(z.object({ id }), { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  const result = unwrap(await services.groups.deleteGroup(ctx.actor, input.id));
  refresh();
  return result;
});

/** What joining the group would give, shown before the admin confirms. */
export const previewMembershipAction = action(
  z.object({ groupId: id }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    return unwrap(await membershipAccess(services, ctx.actor, input.groupId));
  },
);

export const addMemberAction = action(
  z.object({ groupId: id, userId: id }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    // `groups.addMember` does not ask for re-authentication yet; membership in a group that
    // reaches write or destructive tools is as sensitive as such a grant, so ask here.
    const access = unwrap(await membershipAccess(services, ctx.actor, input.groupId));
    if (access.needsReauth && !ctx.reauthenticated) {
      unwrap(
        Result.err({
          code: ErrorCode.ReauthRequired,
          message: 'Confirm your password and authentication code to continue.',
        }),
      );
    }
    const { added } = unwrap(
      await services.groups.addMember(ctx.actor, input.groupId, input.userId),
    );
    refresh(input.groupId, input.userId);
    return { added };
  },
);

export const removeMemberAction = action(
  z.object({ groupId: id, userId: id }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    const { removed } = unwrap(
      await services.groups.removeMember(ctx.actor, input.groupId, input.userId),
    );
    refresh(input.groupId, input.userId);
    return { removed };
  },
);
