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

/** Policy that denies everything; useful as a safe default and in tests. */
export function denyAllPolicy(instanceId: InstanceId): ToolPolicy {
  const decision: PolicyDecision = { allowed: false, denyReason: 'no_grant', matchedGrantIds: [] };
  return { instanceId, allows: () => false, decide: () => decision };
}
