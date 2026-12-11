import { riskSchema, uuidSchema } from '@zorma/shared';
import type { GrantId, GroupId, InstanceId, Risk, UserId } from '@zorma/shared';
import { z } from 'zod';

export const grantSubjectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), userId: uuidSchema }),
  z.object({ kind: z.literal('group'), groupId: uuidSchema }),
]);

export const grantScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('instance') }),
  z.object({ kind: z.literal('risk'), maxRisk: riskSchema }),
  z.object({ kind: z.literal('tool'), toolName: z.string().min(1).max(128) }),
]);

/** Exactly one subject. Ids arrive as plain strings from the UI and are validated. */
export type GrantSubject = { kind: 'user'; userId: string } | { kind: 'group'; groupId: string };

/** The whole instance, every tool up to a risk level, or one named tool. */
export type GrantScope =
  { kind: 'instance' } | { kind: 'risk'; maxRisk: Risk } | { kind: 'tool'; toolName: string };

export type GrantSubjectDto =
  | { kind: 'user'; userId: UserId; username: string; status: 'active' | 'disabled' }
  | { kind: 'group'; groupId: GroupId; name: string; memberCount: number };

export interface GrantDto {
  id: GrantId;
  instanceId: InstanceId;
  instanceSlug: string;
  instanceName: string;
  subject: GrantSubjectDto;
  scope: GrantScope;
  expiresAt: Date | null;
  /** True when `expiresAt` has passed; expired grants stay listed until deleted. */
  expired: boolean;
  createdAt: Date;
}

export interface CreateGrantInput {
  instanceId: string;
  subject: GrantSubject;
  scope: GrantScope;
  expiresAt?: Date | null;
  /** The caller confirms that the admin re-authenticated recently. */
  reauthenticated: boolean;
  /** Must equal the instance slug when the grant covers destructive tools. */
  confirmSlug?: string;
}

export interface CreateGrantOutput {
  grant: GrantDto;
  /** False when an identical grant existed and only its expiry was updated. */
  created: boolean;
}

export type RiskCounts = Record<Risk, number>;

export interface GrantPreview {
  /** Tools the grant lets the subject use right now: switched on and within the instance cap. */
  toolsByRisk: RiskCounts;
  totalTools: number;
  /** Covered tools switched off on this instance. */
  disabledTools: number;
  /** Covered, enabled tools above the instance `max_risk`. */
  cappedTools: number;
  instanceMaxRisk: Risk;
  /** Active users who would gain access: the user itself, or the active members of the group. */
  affectedUsers: number;
  /** The grant needs a recent re-authentication (write level or above). */
  requiresReauth: boolean;
  /** The grant covers destructive tools; creating it needs the instance slug typed in. */
  requiresSlugConfirmation: boolean;
}
