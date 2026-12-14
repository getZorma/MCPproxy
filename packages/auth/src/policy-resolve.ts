import {
  DenyReason,
  isRisk,
  normalizeRisk,
  riskWithin,
  type GrantId,
  type GroupId,
  type InstanceId,
  type Risk,
  type UserId,
} from '@zorma/shared';
import { systemClock, type Clock } from './clock.ts';
import {
  FULL_ACCESS_TOOL_NAME,
  type PolicyDecision,
  type ToolPolicy,
  type ToolRef,
} from './policy.ts';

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
  /**
   * `instances.owner_user_id`. `null`: managed by administrators, reached through grants. Set:
   * a user-owned instance. Its owner has implicit full access (no grant needed, every cap still
   * applies); for everybody else it does not exist, whatever role they hold and whatever grant
   * rows may reference it.
   */
  ownerUserId: UserId | null;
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
  /** The user the decision is for (the token's owner). Compared with `instance.ownerUserId`. */
  userId: UserId;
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
      // A named grant covers exactly one real tool, never the full-access sentinel.
      return tool.name !== FULL_ACCESS_TOOL_NAME && scope.toolName === tool.name;
  }
}

/** How a user relates to an instance: the only thing that decides whether grants matter. */
export type InstanceOwnership =
  /** Admin-managed instance: access comes from grants. */
  | 'managed'
  /** User-owned instance and this user owns it: implicit full access, grants are ignored. */
  | 'owner'
  /** User-owned instance of somebody else: no access, ever. */
  | 'foreign';

export function instanceOwnership(
  context: Pick<PolicyContext, 'userId' | 'instance'>,
): InstanceOwnership {
  const owner = context.instance.ownerUserId;
  if (owner === null) return 'managed';
  // An undefined or malformed value must not read as "managed" or as a match: fail closed.
  return typeof owner === 'string' && owner !== '' && owner === context.userId
    ? 'owner'
    : 'foreign';
}

/**
 * Instance-level checks that do not depend on a tool, in the order of the architecture document:
 * ownership → instance enabled → token instance allow-list → at least one unexpired grant (not
 * needed by the owner of a user-owned instance). Returns the deny reason, or `null` if the
 * principal may see the instance. The gateway maps every non-null result to the same 404. A
 * user-owned instance of somebody else is `instance_unavailable`, exactly like one that does not
 * exist.
 */
export function resolveInstanceAccess(context: PolicyContext, now: Date): DenyReason | null {
  const { instance, token, grants } = context;
  const ownership = instanceOwnership(context);
  if (ownership === 'foreign') return DenyReason.InstanceUnavailable;
  if (!instance.enabled || instance.deleted) return DenyReason.InstanceUnavailable;
  if (token.instanceIds !== null && !token.instanceIds.includes(instance.id)) {
    return DenyReason.TokenInstanceNotAllowed;
  }
  if (ownership === 'owner') return null;
  if (!grants.some((g) => grantActive(g, now) && grantScope(g) !== null)) return DenyReason.NoGrant;
  return null;
}

function deny(reason: DenyReason): PolicyDecision {
  return { allowed: false, denyReason: reason, matchedGrantIds: [] };
}

/**
 * Decides one tool call. Order (first failing check wins): ownership → instance enabled → token
 * instance allow-list → tool enabled on the instance → instance `max_risk` → token `max_risk` →
 * at least one matching, unexpired grant (direct or via a group). Caps always win over grants. A
 * tool without a known risk is treated as `destructive`. "Tool exists" is checked by the caller
 * against the connector's tool list before calling this.
 *
 * A user-owned instance takes no grants: its owner passes the last step without one (every cap
 * before it still applies), everybody else is refused at the first. Grant rows that reference
 * such an instance are never consulted.
 *
 * On success, `matchedGrantIds` lists every grant that covers the tool (sorted); it is empty for
 * the owner of a user-owned instance.
 */
export function resolvePolicy(input: PolicyInput): PolicyDecision {
  const { instance, token, toolOverrides, grants, now } = input;
  const ownership = instanceOwnership(input);
  if (ownership === 'foreign') return deny(DenyReason.InstanceUnavailable);
  if (!instance.enabled || instance.deleted) return deny(DenyReason.InstanceUnavailable);
  if (token.instanceIds !== null && !token.instanceIds.includes(instance.id)) {
    return deny(DenyReason.TokenInstanceNotAllowed);
  }
  const tool = { name: input.tool.name, risk: normalizeRisk(input.tool.risk) };
  // Tool switches name real tools; the full-access sentinel is never switched on or off.
  if (tool.name !== FULL_ACCESS_TOOL_NAME && toolOverrides.get(tool.name) === false) {
    return deny(DenyReason.ToolDisabled);
  }
  if (!riskWithin(tool.risk, instance.maxRisk)) return deny(DenyReason.InstanceMaxRisk);
  if (!riskWithin(tool.risk, token.maxRisk)) return deny(DenyReason.TokenMaxRisk);
  if (ownership === 'owner') return { allowed: true, matchedGrantIds: [] };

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
