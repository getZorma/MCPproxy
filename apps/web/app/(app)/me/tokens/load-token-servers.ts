import type { Services, UserActor } from '@/lib/server/services';
import { passthroughTypesOf } from '@/lib/server/server-pages';
import { toMyServers } from '@/lib/ui/my-servers';
import { mergeTokenServers, type TokenServer } from './token-servers';

/**
 * Every server the signed-in user can limit a token to or connect a client to: the servers a
 * grant gives access to (usable ones only) and the user's own live servers. Grants never apply
 * to own servers, and nobody else ever sees them here.
 */
export async function loadTokenServers(
  services: Pick<Services, 'explainAccess' | 'userInstances' | 'config' | 'connectors'>,
  actor: UserActor,
): Promise<TokenServer[]> {
  const [explained, own] = await Promise.all([
    services.explainAccess(actor.userId),
    services.userInstances.list(actor),
  ]);
  const passthroughTypes = passthroughTypesOf(services.connectors);
  return mergeTokenServers(
    // A passed-through server is only listed while a whole-server grant reaches it.
    toMyServers(explained, services.config.publicBaseUrl, passthroughTypes),
    own.ok ? own.value : [],
    services.config.publicBaseUrl,
    passthroughTypes,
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
