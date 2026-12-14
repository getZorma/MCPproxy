import {
  RISKS,
  riskRank,
  type Risk,
  type UserKind,
  type UserRole,
  type UserStatus,
} from '@zorma/shared';
import { grantReachesPassthrough } from './passthrough.ts';
import { firstParam, type SearchParams } from './search-params';

// ---------------------------------------------------------------------------------------------
// Users list filtering

export interface FilterableUser {
  username: string;
  email: string | null;
  role: UserRole;
  status: UserStatus;
  kind: UserKind;
}

export interface UserFilter {
  q?: string;
  role?: UserRole;
  status?: UserStatus;
  kind?: UserKind;
}

const isRole = (value: string | undefined): value is UserRole =>
  value === 'admin' || value === 'user';
const isStatus = (value: string | undefined): value is UserStatus =>
  value === 'active' || value === 'disabled';
const isKind = (value: string | undefined): value is UserKind =>
  value === 'human' || value === 'service';

/** Reads the users list filters from the URL; unknown values are ignored. */
export function parseUserFilter(params: SearchParams): UserFilter {
  const q = firstParam(params, 'q')?.trim();
  const role = firstParam(params, 'role');
  const status = firstParam(params, 'status');
  const kind = firstParam(params, 'kind');
  return {
    ...(q ? { q } : {}),
    ...(isRole(role) ? { role } : {}),
    ...(isStatus(status) ? { status } : {}),
    ...(isKind(kind) ? { kind } : {}),
  };
}

/** Case-insensitive search over username and email, plus exact role/status/kind filters. */
export function filterUsers<T extends FilterableUser>(
  users: readonly T[],
  filter: UserFilter,
): T[] {
  const needle = filter.q?.toLowerCase();
  return users.filter(
    (user) =>
      (!needle ||
        user.username.toLowerCase().includes(needle) ||
        (user.email?.toLowerCase().includes(needle) ?? false)) &&
      (!filter.role || user.role === filter.role) &&
      (!filter.status || user.status === filter.status) &&
      (!filter.kind || user.kind === filter.kind),
  );
}

// ---------------------------------------------------------------------------------------------
// Effective access

export type ExplainScope =
  { kind: 'instance' } | { kind: 'risk'; maxRisk: Risk } | { kind: 'tool'; toolName: string };

export type ExplainVia = { kind: 'direct' } | { kind: 'group'; groupId: string; groupName: string };

export interface ExplainGrant {
  id: string;
  via: ExplainVia;
  scope: ExplainScope;
  expiresAt: Date | null;
}

export interface ExplainTool {
  name: string;
  title: string;
  risk: Risk;
  allowed: boolean;
  grantIds: readonly string[];
}

export interface ExplainInstance {
  /** Connector type id; with the passthrough types it marks a proxied remote MCP server. */
  connectorType?: string;
  /** The all-or-nothing decision a passthrough server is judged by. */
  fullAccess?: { allowed: boolean; denyReason?: string | undefined };
  slug: string;
  displayName: string;
  enabled: boolean;
  maxRisk: Risk;
  grants: readonly ExplainGrant[];
  tools: readonly ExplainTool[];
}

/** "whole server", "read", "tool": how far a grant reaches, in the words of the access list. */
export function scopeKindLabel(scope: ExplainScope): string {
  switch (scope.kind) {
    case 'instance':
      return 'whole server';
    case 'risk':
      return scope.maxRisk;
    case 'tool':
      return 'tool';
  }
}

/** Longer form for grant lists: "up to read", "tool pve_vm_list". */
export function scopeDescription(scope: ExplainScope): string {
  switch (scope.kind) {
    case 'instance':
      return 'Whole server';
    case 'risk':
      return `Up to ${scope.maxRisk}`;
    case 'tool':
      return `Tool ${scope.toolName}`;
  }
}

/** Where an access comes from: "via group Ops (read)" or "direct (tool)". */
export function grantSource(grant: Pick<ExplainGrant, 'via' | 'scope'>): string {
  const scope = scopeKindLabel(grant.scope);
  return grant.via.kind === 'direct'
    ? `direct (${scope})`
    : `via group ${grant.via.groupName} (${scope})`;
}

export interface AccessRow {
  name: string;
  title: string;
  risk: Risk;
  sources: string[];
}

/** The tools the user may use on one server, with the grants that give each of them. */
export function accessRows(
  instance: ExplainInstance,
  options: { destructiveOnly?: boolean } = {},
): AccessRow[] {
  if (!instance.enabled) return [];
  const byId = new Map(instance.grants.map((g) => [g.id, g]));
  return instance.tools
    .filter((tool) => tool.allowed && (!options.destructiveOnly || tool.risk === 'destructive'))
    .map((tool) => ({
      name: tool.name,
      title: tool.title,
      risk: tool.risk,
      sources: [
        ...new Set(
          tool.grantIds.flatMap((id) => {
            const grant = byId.get(id);
            return grant ? [grantSource(grant)] : [];
          }),
        ),
      ],
    }));
}

/** How many tools the user may use across all servers (0 means "MCP access: none"). */
export function countAllowedTools(instances: readonly ExplainInstance[]): number {
  return instances.reduce((sum, i) => sum + accessRows(i).length, 0);
}

/** Whether an instance is a proxied remote MCP server, which has no tool list. */
export function isPassthroughInstance(
  instance: Pick<ExplainInstance, 'connectorType'>,
  passthroughTypes: ReadonlySet<string>,
): boolean {
  return instance.connectorType !== undefined && passthroughTypes.has(instance.connectorType);
}

/** Passed-through servers the user has full access to right now (switched on). */
export function countFullAccessServers(
  instances: readonly ExplainInstance[],
  passthroughTypes: ReadonlySet<string>,
): number {
  return instances.filter(
    (i) => i.enabled && isPassthroughInstance(i, passthroughTypes) && i.fullAccess?.allowed,
  ).length;
}

// ---------------------------------------------------------------------------------------------
// What a group membership confers

export type ToolsByRisk = Record<Risk, number>;

export interface GrantImpact {
  grantId: string;
  instanceSlug: string;
  instanceName: string;
  scope: ExplainScope;
  toolsByRisk: ToolsByRisk;
  /**
   * The grant is on a passed-through server, which has no tools to count (`toolsByRisk` is all
   * zero): it gives full access when the scope is the whole server (or the destructive level),
   * and nothing otherwise.
   */
  passthrough?: boolean;
}

export interface MembershipAccess {
  impacts: GrantImpact[];
  /** Highest risk any grant of the group reaches, `null` when the membership gives no access. */
  maxRisk: Risk | null;
  /** True when the membership gives write access or more (confirm, and re-authenticate). */
  needsReauth: boolean;
}

/** The highest risk with at least one tool, or `null` for none. */
export function highestRisk(counts: ToolsByRisk): Risk | null {
  for (const risk of [...RISKS].reverse()) if (counts[risk] > 0) return risk;
  return null;
}

export function summarizeMembership(impacts: GrantImpact[]): MembershipAccess {
  let maxRisk: Risk | null = null;
  for (const impact of impacts) {
    const risk = impact.passthrough
      ? grantReachesPassthrough(impact.scope)
        ? 'destructive'
        : null
      : highestRisk(impact.toolsByRisk);
    if (risk && (maxRisk === null || riskRank(risk) > riskRank(maxRisk))) maxRisk = risk;
  }
  return {
    impacts,
    maxRisk,
    needsReauth: maxRisk !== null && riskRank(maxRisk) >= riskRank('write'),
  };
}

/** "3 read, 2 write" for a tool count per risk. */
export function formatToolCounts(counts: ToolsByRisk): string {
  const parts = RISKS.filter((risk) => counts[risk] > 0).map((risk) => `${counts[risk]} ${risk}`);
  return parts.length > 0 ? parts.join(', ') : 'no tools';
}

// ---------------------------------------------------------------------------------------------
// Formatting

/** "2026-12-11 14:03 UTC": the same text on server and client, whatever the viewer's locale. */
export function formatTimestamp(date: Date | string | null | undefined, empty = 'Never'): string {
  if (!date) return empty;
  const value = typeof date === 'string' ? new Date(date) : date;
  if (Number.isNaN(value.getTime())) return empty;
  return `${value.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Service refusals the admin is likely to hit, with a hint on what to do next. */
export function friendlyFailure(message: string): string {
  if (/last (active )?administrator|no other administrator can sign in/i.test(message)) {
    return `${message}. Create or promote another administrator first, then try again.`;
  }
  return message;
}

/** {@link friendlyFailure} applied to an action result. */
export function friendlyResult<T extends { ok: boolean; message?: string }>(result: T): T {
  return result.ok || result.message === undefined
    ? result
    : { ...result, message: friendlyFailure(result.message) };
}
