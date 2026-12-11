import {
  DenyReason,
  isRisk,
  normalizeRisk,
  riskWithin,
  type GrantId,
  type GroupId,
  type InstanceId,
  type Risk,
} from '@zorma/shared';
import { systemClock, type Clock } from './clock.ts';
import type { PolicyDecision, ToolPolicy, ToolRef } from './policy.ts';

/** How a grant reaches the user: directly, or through membership in a group. */
export type GrantVia = { kind: 'direct' } | { kind: 'group'; groupId: GroupId };

/** What a grant covers. Exactly one of these; see `grants` in the schema. */
export type GrantScope =
  { kind: 'instance' } | { kind: 'risk'; maxRisk: Risk } | { kind: 'tool'; toolName: string };

/** One grant row of the user (direct) or of one of their groups, for a single instance. */
export interface PolicyGrant {
  id: GrantId;
  via: GrantVia;
  toolName: string | null;
  /** Kept as `string` so an unexpected value from storage fails closed instead of type-erroring. */
  maxRisk: string | null;
  expiresAt: Date | null;
}

export interface PolicyInstance {
  id: InstanceId;
  enabled: boolean;
  deleted: boolean;
  maxRisk: Risk;
}

/** The per-token caps carried by the principal. */
export interface PolicyToken {
  /** `null` = no cap. */
  maxRisk: Risk | null;
  /** `null` = no allow-list. */
  instanceIds: readonly InstanceId[] | null;
}

/** Everything about one (user, instance) pair that does not depend on the tool. */
export interface PolicyContext {
  instance: PolicyInstance;
  token: PolicyToken;
  /** Per-instance tool switches by tool name; a missing entry means enabled. */
  toolOverrides: ReadonlyMap<string, boolean>;
  grants: readonly PolicyGrant[];
}

export interface PolicyInput extends PolicyContext {
  tool: { name: string; risk: Risk | string | null | undefined };
  now: Date;
}

/** Classifies a grant row; `null` for a row that matches no valid shape (fails closed). */
export function grantScope(grant: Pick<PolicyGrant, 'toolName' | 'maxRisk'>): GrantScope | null {
  if (grant.toolName !== null && grant.maxRisk !== null) return null;
  if (grant.toolName !== null) return { kind: 'tool', toolName: grant.toolName };
  if (grant.maxRisk !== null) {
    return isRisk(grant.maxRisk) ? { kind: 'risk', maxRisk: grant.maxRisk } : null;
  }
  return { kind: 'instance' };
}

export function grantActive(grant: Pick<PolicyGrant, 'expiresAt'>, now: Date): boolean {
  return grant.expiresAt === null || grant.expiresAt.getTime() > now.getTime();
}

/** True if an unexpired `grant` covers the tool. `risk` must already be normalised. */
export function grantCoversTool(
  grant: PolicyGrant,
  tool: { name: string; risk: Risk },
  now: Date,
): boolean {
  if (!grantActive(grant, now)) return false;
  const scope = grantScope(grant);
  if (!scope) return false;
  switch (scope.kind) {
    case 'instance':
      return true;
    case 'risk':
      return riskWithin(tool.risk, scope.maxRisk);
    case 'tool':
      return scope.toolName === tool.name;
  }
}

/**
 * Instance-level checks that do not depend on a tool, in the order of the architecture document:
 * instance enabled → token instance allow-list → at least one unexpired grant. Returns the deny
 * reason, or `null` if the principal may see the instance. The gateway maps every non-null result
 * to the same 404.
 */
export function resolveInstanceAccess(context: PolicyContext, now: Date): DenyReason | null {
  const { instance, token, grants } = context;
  if (!instance.enabled || instance.deleted) return DenyReason.InstanceUnavailable;
  if (token.instanceIds !== null && !token.instanceIds.includes(instance.id)) {
    return DenyReason.TokenInstanceNotAllowed;
  }
  if (!grants.some((g) => grantActive(g, now) && grantScope(g) !== null)) return DenyReason.NoGrant;
  return null;
}

function deny(reason: DenyReason): PolicyDecision {
  return { allowed: false, denyReason: reason, matchedGrantIds: [] };
}

/**
 * Decides one tool call. Order (first failing check wins): instance enabled → token instance
 * allow-list → tool enabled on the instance → instance `max_risk` → token `max_risk` → at least
 * one matching, unexpired grant (direct or via a group). Caps always win over grants. A tool
 * without a known risk is treated as `destructive`. "Tool exists" is checked by the caller
 * against the connector's tool list before calling this.
 *
 * On success, `matchedGrantIds` lists every grant that covers the tool (sorted).
 */
export function resolvePolicy(input: PolicyInput): PolicyDecision {
  const { instance, token, toolOverrides, grants, now } = input;
  if (!instance.enabled || instance.deleted) return deny(DenyReason.InstanceUnavailable);
  if (token.instanceIds !== null && !token.instanceIds.includes(instance.id)) {
    return deny(DenyReason.TokenInstanceNotAllowed);
  }
  const tool = { name: input.tool.name, risk: normalizeRisk(input.tool.risk) };
  if (toolOverrides.get(tool.name) === false) return deny(DenyReason.ToolDisabled);
  if (!riskWithin(tool.risk, instance.maxRisk)) return deny(DenyReason.InstanceMaxRisk);
  if (!riskWithin(tool.risk, token.maxRisk)) return deny(DenyReason.TokenMaxRisk);

  const matched = grants.filter((g) => grantCoversTool(g, tool, now)).map((g) => g.id);
  if (matched.length === 0) return deny(DenyReason.NoGrant);
  return { allowed: true, matchedGrantIds: [...new Set(matched)].sort() };
}

/**
 * Wraps a {@link PolicyContext} as a {@link ToolPolicy}. Expiry is evaluated at decision time,
 * so a cached context never extends a grant beyond its `expires_at`.
 */
export function createToolPolicy(context: PolicyContext, clock: Clock = systemClock): ToolPolicy {
  const decide = (tool: ToolRef): PolicyDecision =>
    resolvePolicy({ ...context, tool, now: clock() });
  return {
    instanceId: context.instance.id,
    decide,
    allows: (tool) => decide(tool).allowed,
  };
}
