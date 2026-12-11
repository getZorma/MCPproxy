import type {
  ApiTokenId,
  DenyReason,
  GrantId,
  InstanceId,
  Risk,
  ToolCallOutcome,
  UserId,
} from '@zorma/shared';
import type { Actor } from './actor.ts';

/** One `tools/call`, allowed or denied. Maps to `audit_tool_calls`. */
export interface ToolCallEvent {
  requestId: string;
  userId: UserId | null;
  username: string;
  tokenId: ApiTokenId | null;
  sourceIp: string | null;
  clientName: string | null;
  instanceId: InstanceId | null;
  instanceSlug: string | null;
  toolName: string | null;
  risk: Risk | null;
  decision: 'allow' | 'deny';
  denyReason: DenyReason | null;
  matchedGrantIds: readonly GrantId[];
  /** Arguments with secret-looking values removed. */
  argsRedacted: unknown;
  argsSha256: Buffer | null;
  outcome: ToolCallOutcome;
  upstreamStatus: number | null;
  durationMs: number | null;
  resultBytes: number | null;
}

/** One dashboard mutation. Maps to `audit_admin_events`. */
export interface AdminEvent {
  actor: Actor;
  /** e.g. `grant.create`, `user.disable`. */
  action: string;
  targetType: string;
  targetId: string | null;
  targetLabel: string | null;
  /** Before/after of changed fields; never secrets. */
  diff: unknown;
}

export interface AuditSink {
  recordToolCall(event: ToolCallEvent): Promise<void>;
  recordAdminEvent(event: AdminEvent): Promise<void>;
}

/** In-memory sink for tests. */
export class MemoryAuditSink implements AuditSink {
  readonly toolCalls: ToolCallEvent[] = [];
  readonly adminEvents: AdminEvent[] = [];

  async recordToolCall(event: ToolCallEvent): Promise<void> {
    this.toolCalls.push(event);
  }

  async recordAdminEvent(event: AdminEvent): Promise<void> {
    this.adminEvents.push(event);
  }
}
