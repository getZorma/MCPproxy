import type {
  ApiTokenId,
  DenyReason,
  GrantId,
  InstanceId,
  Risk,
  ToolCallOutcome,
  UserId,
} from '@zorma/shared';
import type { Database } from '@zorma/db';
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
  /**
   * Owner of the instance when it is user-owned (`instances.owner_user_id`), otherwise `null`;
   * `null` as well when no instance is recorded. Required on purpose: a call on a user-owned
   * instance recorded without it would show up in the administrators' audit log.
   */
  instanceOwnerId: UserId | null;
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

/**
 * Where an admin event is written: the caller's open transaction (any Drizzle transaction is
 * structurally a `Database` for `insert`).
 */
export type AuditExecutor = Pick<Database, 'insert'>;

export interface AuditSink {
  /**
   * Records one `tools/call`. Never throws: the audit log must not take the gateway down.
   */
  recordToolCall(event: ToolCallEvent): Promise<void>;
  /**
   * Records one dashboard mutation. Services pass their open transaction as `tx`, so the event
   * commits or rolls back together with the change and needs no second pool connection. Throws
   * when the event cannot be written, which rolls the caller's change back: an admin change
   * without its audit row must not commit.
   */
  recordAdminEvent(event: AdminEvent, tx?: AuditExecutor): Promise<void>;
}

/** In-memory sink for tests. */
export class MemoryAuditSink implements AuditSink {
  readonly toolCalls: ToolCallEvent[] = [];
  readonly adminEvents: AdminEvent[] = [];

  async recordToolCall(event: ToolCallEvent): Promise<void> {
    this.toolCalls.push(event);
  }

  async recordAdminEvent(event: AdminEvent, _tx?: AuditExecutor): Promise<void> {
    this.adminEvents.push(event);
  }
}
