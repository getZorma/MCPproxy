/**
 * Loaders shared by the `/servers` pages. Each is wrapped in React `cache()`, so the layout and
 * the page of one request share a single query. They require an admin themselves.
 */
import {
  UPSTREAM_OAUTH_CALLBACK_PATH,
  type Actor,
  type ConnectorRegistry,
  type InstanceDto,
} from '@zorma/core';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { REMOTE_MCP_TYPE } from '@/lib/ui/remote-mcp';
import {
  toUpstreamOAuthInfo,
  type UpstreamOAuthInfo,
  type UpstreamOAuthState,
} from '@/lib/ui/upstream-oauth';
import { NO_SERVER_ACCESS, serverAccessOf, type ServerAccess } from '@/lib/ui/server-view';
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

/** Connector types the gateway only proxies (remote MCP servers): no tool catalogue. */
export function passthroughTypesOf(connectors: ConnectorRegistry): ReadonlySet<string> {
  return new Set(
    connectors
      .list()
      .filter((def) => connectors.describe(def.type)?.passthrough === true)
      .map((def) => def.type),
  );
}

export const loadPassthroughTypes = cache(async (): Promise<ReadonlySet<string>> =>
  passthroughTypesOf((await getServices()).connectors),
);

/** True when instances of this connector type are proxied remote MCP servers. */
export async function isPassthroughType(connectorType: string): Promise<boolean> {
  return (await loadPassthroughTypes()).has(connectorType);
}

/** The signed-in admin's own MCP access per instance id: tools per risk level, or full access. */
export const loadOwnAccess = cache(async (): Promise<Map<string, ServerAccess>> => {
  const { actor } = await requireAdmin();
  const services = await getServices();
  const [explained, passthrough] = await Promise.all([
    services.explainAccess(actor.userId),
    loadPassthroughTypes(),
  ]);
  return new Map(explained.map((e) => [e.instanceId as string, serverAccessOf(e, passthrough)]));
});

/** Own access to one instance; "none" when no grant reaches it. */
export async function ownAccessTo(instanceId: string): Promise<ServerAccess> {
  return (await loadOwnAccess()).get(instanceId) ?? NO_SERVER_ACCESS;
}

/** `<PUBLIC_BASE_URL>/mcp/<slug>`. */
export async function endpointFor(slug: string): Promise<string> {
  const { config } = await getServices();
  return `${config.publicBaseUrl}/mcp/${slug}`;
}

/** The address an OAuth provider must allow as redirect URI of the gateway's upstream client. */
export async function upstreamRedirectUri(): Promise<string> {
  const { config } = await getServices();
  return `${config.publicBaseUrl.replace(/\/+$/, '')}${UPSTREAM_OAUTH_CALLBACK_PATH}`;
}

/**
 * The OAuth status of a stored server, or `null` for a server that does not use OAuth (or when
 * the service refuses). The actor decides which servers are visible: administrators for the
 * admin-managed ones, the owner for their own.
 */
export async function loadUpstreamOAuth(
  actor: Actor,
  server: Pick<InstanceDto, 'id' | 'config' | 'connectorType'>,
): Promise<UpstreamOAuthInfo | null> {
  if (server.connectorType !== REMOTE_MCP_TYPE || server.config.auth !== 'oauth') return null;
  const { upstreamOAuth } = await getServices();
  const result = await upstreamOAuth.getStatus(actor, server.id);
  return result.ok ? toUpstreamOAuthInfo(result.value) : null;
}

/** OAuth state per server id, for lists; servers without OAuth (or unreadable ones) are absent. */
export async function loadOAuthStates(
  actor: Actor,
  servers: readonly Pick<InstanceDto, 'id' | 'config' | 'connectorType'>[],
): Promise<Map<string, UpstreamOAuthState>> {
  const oauth = servers.filter(
    (s) => s.connectorType === REMOTE_MCP_TYPE && s.config.auth === 'oauth',
  );
  const entries = await Promise.all(
    oauth.map(async (s) => [s.id as string, await loadUpstreamOAuth(actor, s)] as const),
  );
  return new Map(
    entries.flatMap(([id, info]) =>
      info ? [[id, info.status] as [string, UpstreamOAuthState]] : [],
    ),
  );
}
