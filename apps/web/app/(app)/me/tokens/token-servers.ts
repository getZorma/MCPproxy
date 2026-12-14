// Relative import (not `@/`), so Vitest can load this module without the Next.js path alias.
import { endpointUrl, type MyServer } from '../../../../lib/ui/my-servers.ts';

/** The part of a user-owned instance (`services.userInstances.list`) this module reads. */
export interface OwnInstance {
  id: string;
  slug: string;
  displayName: string;
  enabled: boolean;
  deletedAt?: Date | string | null;
  /** Connector type id; with `passthroughTypes` it marks a proxied remote MCP server. */
  connectorType?: string;
}

/** A server a personal token can be limited to, or a client can be connected to. */
export interface TokenServer {
  id: string;
  slug: string;
  name: string;
  endpoint: string;
  /** The user's own server (no grant involved). */
  owned: boolean;
  enabled: boolean;
  /**
   * A remote MCP server the gateway only proxies. It needs a token without a risk limit below
   * "destructive". Set only when true.
   */
  passthrough?: true;
}

/**
 * Granted servers (already reduced to the usable ones by `toMyServers`) and the user's own live
 * servers, one entry per instance, own servers first, each group in the order given. A server
 * that shows up in both lists counts as owned (grants on own servers are refused anyway).
 */
export function mergeTokenServers(
  granted: readonly (Pick<MyServer, 'instanceId' | 'slug' | 'name' | 'endpoint'> & {
    passthrough?: boolean;
  })[],
  own: readonly OwnInstance[],
  publicBaseUrl: string,
  passthroughTypes: ReadonlySet<string> = new Set(),
): TokenServer[] {
  const owned = own
    .filter((i) => !i.deletedAt)
    .map((i): TokenServer => ({
      id: i.id,
      slug: i.slug,
      name: i.displayName,
      endpoint: endpointUrl(publicBaseUrl, i.slug),
      owned: true,
      enabled: i.enabled,
      ...(i.connectorType !== undefined &&
        passthroughTypes.has(i.connectorType) && { passthrough: true as const }),
    }));
  const ownIds = new Set(owned.map((s) => s.id));
  const others = granted
    .filter((s) => !ownIds.has(s.instanceId))
    .map((s): TokenServer => ({
      id: s.instanceId,
      slug: s.slug,
      name: s.name,
      endpoint: s.endpoint,
      owned: false,
      enabled: true,
      ...(s.passthrough && { passthrough: true as const }),
    }));
  return [...owned, ...others];
}
