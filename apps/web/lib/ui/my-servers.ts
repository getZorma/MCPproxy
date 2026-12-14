import { RISKS, type Risk } from '@zorma/shared';
import { fullAccessProblem, type FullAccess } from './passthrough.ts';
import { accessSummaryOf, NO_ACCESS, type AccessSummary } from './server-view.ts';

/** The part of `explainAccess` this module reads (structural, so tests need no database). */
export interface ExplainedInstance {
  instanceId: string;
  slug: string;
  displayName: string;
  enabled: boolean;
  /** Connector type id; with `passthroughTypes` it tells a proxied remote MCP server apart. */
  connectorType?: string;
  /** The all-or-nothing decision a passthrough server is judged by (token caps not applied). */
  fullAccess?: FullAccess;
  grants: {
    id: string;
    via: { kind: 'direct' } | { kind: 'group'; groupName: string };
  }[];
  tools: {
    name: string;
    title: string;
    risk: Risk;
    allowed: boolean;
    grantIds: string[];
  }[];
}

export interface MyServerTool {
  name: string;
  title: string;
  risk: Risk;
  /** Where the access comes from: "Direct grant" or "Group ops". */
  from: string[];
}

export interface MyServer {
  instanceId: string;
  slug: string;
  name: string;
  /** Absolute MCP endpoint. */
  endpoint: string;
  /** How many tools of each risk the user may use. */
  access: AccessSummary;
  tools: MyServerTool[];
  /** Every source of access on this server, for the summary line. */
  sources: string[];
  /**
   * A remote MCP server the gateway only proxies: no tool list, and the user has full access or
   * none. `tools` is empty and `access` all zero for these.
   */
  passthrough: boolean;
}

/** A passed-through server the user holds grants on that give nothing, and why. */
export interface BlockedServer {
  instanceId: string;
  slug: string;
  name: string;
  endpoint: string;
  reason: string;
  sources: string[];
}

export function viaLabel(via: ExplainedInstance['grants'][number]['via']): string {
  return via.kind === 'direct' ? 'Direct grant' : `Group ${via.groupName}`;
}

export function endpointUrl(publicBaseUrl: string, slug: string): string {
  return `${publicBaseUrl.replace(/\/+$/, '')}/mcp/${slug}`;
}

function isPassthrough(
  instance: ExplainedInstance,
  passthroughTypes: ReadonlySet<string>,
): instance is ExplainedInstance & { connectorType: string } {
  return instance.connectorType !== undefined && passthroughTypes.has(instance.connectorType);
}

/** Where the access of a passthrough server comes from: the grants that decided it. */
function fullAccessSources(instance: ExplainedInstance): string[] {
  const labels = new Map(instance.grants.map((g) => [g.id, viaLabel(g.via)]));
  const ids = instance.fullAccess?.grantIds ?? [];
  return [...new Set(ids.flatMap((id) => labels.get(id) ?? []))].sort();
}

/**
 * The servers a user can really use: switched on and with at least one permitted tool. A server
 * with only expired grants, or whose tools are all capped or switched off, is left out
 * entirely, so the page says nothing about servers the user cannot reach.
 *
 * A passthrough server (a remote MCP server the gateway proxies, named by `passthroughTypes`)
 * has no tool list: the user reaches it with full access or not at all, which is what
 * `fullAccess` says. {@link toBlockedServers} lists the ones that fail it.
 */
export function toMyServers(
  explained: readonly ExplainedInstance[],
  publicBaseUrl: string,
  passthroughTypes: ReadonlySet<string> = new Set(),
): MyServer[] {
  const servers: MyServer[] = [];
  for (const instance of explained) {
    if (!instance.enabled) continue;
    if (isPassthrough(instance, passthroughTypes)) {
      if (!instance.fullAccess?.allowed) continue;
      servers.push({
        instanceId: instance.instanceId,
        slug: instance.slug,
        name: instance.displayName,
        endpoint: endpointUrl(publicBaseUrl, instance.slug),
        access: { ...NO_ACCESS },
        tools: [],
        sources: fullAccessSources(instance),
        passthrough: true,
      });
      continue;
    }
    const labels = new Map(instance.grants.map((g) => [g.id, viaLabel(g.via)]));
    const tools = instance.tools
      .filter((t) => t.allowed)
      .map((t): MyServerTool => ({
        name: t.name,
        title: t.title,
        risk: t.risk,
        from: [...new Set(t.grantIds.flatMap((id) => labels.get(id) ?? []))].sort(),
      }));
    if (tools.length === 0) continue;
    const access = accessSummaryOf(tools.map((t) => ({ risk: t.risk, allowed: true })));
    servers.push({
      instanceId: instance.instanceId,
      slug: instance.slug,
      name: instance.displayName,
      endpoint: endpointUrl(publicBaseUrl, instance.slug),
      access,
      tools: tools.sort(
        (a, b) => RISKS.indexOf(a.risk) - RISKS.indexOf(b.risk) || a.name.localeCompare(b.name),
      ),
      sources: [...new Set(tools.flatMap((t) => t.from))].sort(),
      passthrough: false,
    });
  }
  return servers;
}

/**
 * Switched-on passthrough servers the user holds grants on that give no access, each with the
 * reason, so a read-level grant does not look like a working one. Ordinary servers are not
 * listed here: they show up as soon as one tool is allowed.
 */
export function toBlockedServers(
  explained: readonly ExplainedInstance[],
  publicBaseUrl: string,
  passthroughTypes: ReadonlySet<string>,
): BlockedServer[] {
  const blocked: BlockedServer[] = [];
  for (const instance of explained) {
    if (!instance.enabled || !isPassthrough(instance, passthroughTypes)) continue;
    const full = instance.fullAccess;
    if (!full) continue;
    const reason = fullAccessProblem(full, 'you');
    if (reason === null) continue;
    blocked.push({
      instanceId: instance.instanceId,
      slug: instance.slug,
      name: instance.displayName,
      endpoint: endpointUrl(publicBaseUrl, instance.slug),
      reason,
      sources: [...new Set(instance.grants.map((g) => viaLabel(g.via)))].sort(),
    });
  }
  return blocked;
}
