import type { Services, UserActor } from '@/lib/server/services';
import { toMyServers } from '@/lib/ui/my-servers';
import { mergeTokenServers, type TokenServer } from './token-servers';

/**
 * Every server the signed-in user can limit a token to or connect a client to: the servers a
 * grant gives access to (usable ones only) and the user's own live servers. Grants never apply
 * to own servers, and nobody else ever sees them here.
 */
export async function loadTokenServers(
  services: Pick<Services, 'explainAccess' | 'userInstances' | 'config'>,
  actor: UserActor,
): Promise<TokenServer[]> {
  const [explained, own] = await Promise.all([
    services.explainAccess(actor.userId),
    services.userInstances.list(actor),
  ]);
  return mergeTokenServers(
    toMyServers(explained, services.config.publicBaseUrl),
    own.ok ? own.value : [],
    services.config.publicBaseUrl,
  );
}

/**
 * Ids a new token may be limited to: instances any unexpired grant reaches (whether or not a tool
 * is usable right now, as before) and the user's own live instances.
 */
export async function reachableInstanceIds(
  services: Pick<Services, 'explainAccess' | 'userInstances'>,
  actor: UserActor,
): Promise<Set<string>> {
  const [explained, own] = await Promise.all([
    services.explainAccess(actor.userId),
    services.userInstances.list(actor),
  ]);
  return new Set([
    ...explained.map((i) => i.instanceId as string),
    ...(own.ok ? own.value.map((i) => i.id as string) : []),
  ]);
}
