import {
  assertNoOpenTransaction,
  auditAdminEvents,
  auditToolCalls,
  type Database,
} from '@zorma/db';
import type { AdminEvent, AuditExecutor, AuditSink, ToolCallEvent } from '../audit.ts';
import { redact } from './redact.ts';

export interface AuditSinkLogger {
  error(message: string, details?: Record<string, unknown>): void;
}

export interface DbAuditSinkOptions {
  logger?: AuditSinkLogger;
}

const defaultLogger: AuditSinkLogger = {
  error: (message, details) => console.error(message, details ?? ''),
};

/** Cuts text to a column's length (in characters) so a strict-mode insert cannot fail on it. */
function fit(value: string, length: number): string {
  return value.length <= length ? value : value.slice(0, length);
}

function fitOrNull(value: string | null | undefined, length: number): string | null {
  return value == null ? null : fit(value, length);
}

/** Thrown when an admin event cannot be written; the driver error is kept as `cause`. */
export class AuditWriteError extends Error {
  constructor(options: { cause: unknown }) {
    super('audit admin event write failed', options);
    this.name = 'AuditWriteError';
  }
}

/**
 * Writes audit events to `audit_tool_calls` and `audit_admin_events`.
 *
 * Tool calls: never throws, because the audit log must not take the gateway down. Admin events:
 * written with the caller's transaction and rethrown as {@link AuditWriteError} on failure, so the
 * change they describe rolls back. Either way a failed write is logged (error code only; a driver
 * error may embed statement parameters) and counted in {@link failedWrites}.
 */
export class DbAuditSink implements AuditSink {
  readonly #db: Database;
  readonly #logger: AuditSinkLogger;
  #written = 0;
  #failed = 0;
  #lastFailureAt: Date | null = null;

  constructor(db: Database, options: DbAuditSinkOptions = {}) {
    this.#db = db;
    this.#logger = options.logger ?? defaultLogger;
  }

  /** Number of events that could not be written since start. */
  get failedWrites(): number {
    return this.#failed;
  }

  get writtenEvents(): number {
    return this.#written;
  }

  get lastFailureAt(): Date | null {
    return this.#lastFailureAt;
  }

  async recordToolCall(event: ToolCallEvent): Promise<void> {
    try {
      await this.#db.insert(auditToolCalls).values({
        requestId: fit(event.requestId, 64),
        userId: event.userId,
        username: fit(event.username, 64),
        tokenId: event.tokenId,
        sourceIp: fitOrNull(event.sourceIp, 45),
        clientName: fitOrNull(event.clientName, 255),
        instanceId: event.instanceId,
        instanceSlug: fitOrNull(event.instanceSlug, 48),
        // Only together with the instance it describes.
        instanceOwnerId: event.instanceId === null ? null : (event.instanceOwnerId ?? null),
        toolName: fitOrNull(event.toolName, 128),
        risk: event.risk,
        decision: event.decision,
        denyReason: fitOrNull(event.denyReason, 64),
        matchedGrantIds: [...event.matchedGrantIds],
        // Callers redact already; this is the last line of defence.
        argsRedacted: event.argsRedacted === undefined ? null : redact(event.argsRedacted),
        argsSha256: event.argsSha256,
        outcome: event.outcome,
        upstreamStatus: event.upstreamStatus,
        durationMs: event.durationMs,
        resultBytes: event.resultBytes,
      });
      this.#written++;
    } catch (error) {
      this.#fail('audit tool call write failed', error);
    }
  }

  async recordAdminEvent(event: AdminEvent, tx?: AuditExecutor): Promise<void> {
    // Without `tx` the insert takes its own pool connection; inside a transaction that would
    // hold one connection while waiting for a second and deadlock a saturated pool. Throws
    // outside production (the pool itself would refuse too, with a less specific message).
    if (!tx) assertNoOpenTransaction(undefined, 'recordAdminEvent() without `tx`');
    try {
      const { actor } = event;
      await (tx ?? this.#db).insert(auditAdminEvents).values({
        requestId: fit(actor.requestId, 64),
        actorUserId: actor.kind === 'user' ? actor.userId : null,
        actorUsername: fit(actor.username, 64),
        sourceIp: actor.kind === 'user' ? fitOrNull(actor.ip, 45) : null,
        action: fit(event.action, 64),
        targetType: fit(event.targetType, 32),
        targetId: fitOrNull(event.targetId, 64),
        targetLabel: fitOrNull(event.targetLabel, 255),
        diff: event.diff === undefined || event.diff === null ? null : redact(event.diff),
      });
      this.#written++;
    } catch (error) {
      this.#fail('audit admin event write failed', error);
      throw new AuditWriteError({ cause: error });
    }
  }

  #fail(message: string, error: unknown): void {
    this.#failed++;
    this.#lastFailureAt = new Date();
    try {
      const { code, errno } = (error ?? {}) as { code?: unknown; errno?: unknown };
      this.#logger.error(message, { code, errno, failedWrites: this.#failed });
    } catch {
      // A broken logger must not break the caller either.
    }
  }
}
