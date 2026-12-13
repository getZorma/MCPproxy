/**
 * Loaders shared by the `/me/servers` pages. Each is wrapped in React `cache()`, so the layout and
 * the page of one request share a single query. Every call goes through
 * `services.userInstances`, which only ever returns the signed-in user's own servers: anything
 * else (unknown, admin-managed, someone else's) is a 404, for admins too.
 */
import type { InstanceDto } from '@zorma/core';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';
import type { OwnServerLimits } from '@/lib/ui/own-servers';

/** The signed-in user's live (not deleted) server for a slug, or 404. */
export const loadOwnServer = cache(async (slug: string): Promise<InstanceDto> => {
  const { actor } = await requireUser();
  const services = await getServices();
  const result = await services.userInstances.get(actor, slug);
  if (!result.ok || result.value.deletedAt) notFound();
  return result.value;
});

/** Creation switch, quota and target rule; "switched off" when the service cannot answer. */
export const loadOwnLimits = cache(async (): Promise<OwnServerLimits> => {
  const { actor } = await requireUser();
  const services = await getServices();
  const result = await services.userInstances.limits(actor);
  return result.ok
    ? result.value
    : { enabled: false, maxPerUser: 0, used: 0, allowPrivateTargets: false };
});
