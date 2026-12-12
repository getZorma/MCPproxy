/**
 * Loaders shared by the `/servers` pages. Each is wrapped in React `cache()`, so the layout and
 * the page of one request share a single query. They require an admin themselves.
 */
import type { InstanceDto } from '@zorma/core';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import type { AccessLevel } from '@/components/ui/access-chip';
import { accessLevelOf } from '@/lib/ui/server-view';
import { getServices } from './container';
import { requireAdmin } from './session';

/** The live (not deleted) instance for a slug, or 404. */
export const loadServer = cache(async (slug: string): Promise<InstanceDto> => {
  const { actor } = await requireAdmin();
  const services = await getServices();
  const result = await services.instances.getInstance(actor, slug);
  if (!result.ok || result.value.deletedAt) notFound();
  return result.value;
});

/** The signed-in admin's own MCP access per instance id (instances without a grant: `none`). */
export const loadOwnAccess = cache(async (): Promise<Map<string, AccessLevel>> => {
  const { actor } = await requireAdmin();
  const services = await getServices();
  const explained = await services.explainAccess(actor.userId);
  return new Map(explained.map((e) => [e.instanceId as string, accessLevelOf(e.tools)]));
});

/** `<PUBLIC_BASE_URL>/mcp/<slug>`. */
export async function endpointFor(slug: string): Promise<string> {
  const { config } = await getServices();
  return `${config.publicBaseUrl}/mcp/${slug}`;
}
