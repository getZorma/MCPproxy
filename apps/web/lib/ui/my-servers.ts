import { RISKS, type Risk } from '@zorma/shared';
import { accessSummaryOf, type AccessSummary } from './server-view.ts';

/** The part of `explainAccess` this module reads (structural, so tests need no database). */
export interface ExplainedInstance {
  instanceId: string;
  slug: string;
  displayName: string;
  enabled: boolean;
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
}

export function viaLabel(via: ExplainedInstance['grants'][number]['via']): string {
  return via.kind === 'direct' ? 'Direct grant' : `Group ${via.groupName}`;
}

export function endpointUrl(publicBaseUrl: string, slug: string): string {
  return `${publicBaseUrl.replace(/\/+$/, '')}/mcp/${slug}`;
}

/**
 * The servers a user can really use: switched on and with at least one permitted tool. A server
 * with only expired grants, or whose tools are all capped or switched off, is left out
 * entirely, so the page says nothing about servers the user cannot reach.
 */
export function toMyServers(
  explained: readonly ExplainedInstance[],
  publicBaseUrl: string,
): MyServer[] {
  const servers: MyServer[] = [];
  for (const instance of explained) {
    if (!instance.enabled) continue;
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
    });
  }
  return servers;
}
