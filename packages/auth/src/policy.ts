import type { DenyReason, GrantId, InstanceId, Risk } from '@zorma/shared';
import type { Principal } from './principal.ts';

export interface ToolRef {
  name: string;
  risk: Risk;
}

export interface PolicyDecision {
  allowed: boolean;
  /** Set when `allowed` is false. */
  denyReason?: DenyReason;
  /** Grants that permit the tool (recorded in the audit log); empty when denied. */
  matchedGrantIds: readonly GrantId[];
}

/**
 * Effective rights of one principal on one instance: union of direct and group grants, with caps
 * applied (instance `max_risk`, instance tool switch, token `max_risk`). Default deny.
 */
export interface ToolPolicy {
  readonly instanceId: InstanceId;
  allows(tool: ToolRef): boolean;
  decide(tool: ToolRef): PolicyDecision;
}

export interface PolicyEngine {
  /**
   * Resolves the policy for an instance, or `null` if the principal may not see the instance at
   * all (unknown, disabled or deleted instance, token allow-list, no grant) — all of which must
   * produce the same 404.
   */
  forInstance(principal: Principal, instanceId: InstanceId): Promise<ToolPolicy | null>;
}

/**
 * Name of the sentinel tool that stands for "every tool of the instance, including ones nobody
 * has classified". Not a valid tool name (connectors are limited to `[a-z][a-z0-9_]*`), so no
 * named-tool grant and no tool switch can ever match it.
 */
export const FULL_ACCESS_TOOL_NAME = '*';

/**
 * The tool reference a passthrough instance is authorized with. The gateway cannot see or classify
 * the tools of a proxied server, and a tool without a declared risk counts as `destructive`, so
 * using such an instance at all needs what an unnamed destructive tool needs: a whole-instance
 * grant or a risk grant up to `destructive` (or ownership of a user-owned instance), instance
 * `max_risk = destructive` and a token without a lower `max_risk`.
 */
export const FULL_ACCESS_TOOL: ToolRef = Object.freeze({
  name: FULL_ACCESS_TOOL_NAME,
  risk: 'destructive',
});

/**
 * All-or-nothing decision for a passthrough instance: may the principal use every tool of the
 * instance, whatever its risk? The single place that defines access to passthrough instances.
 */
export function decideFullAccess(policy: ToolPolicy): PolicyDecision {
  return policy.decide(FULL_ACCESS_TOOL);
}

/** Policy that denies everything; useful as a safe default and in tests. */
export function denyAllPolicy(instanceId: InstanceId): ToolPolicy {
  const decision: PolicyDecision = { allowed: false, denyReason: 'no_grant', matchedGrantIds: [] };
  return { instanceId, allows: () => false, decide: () => decision };
}
