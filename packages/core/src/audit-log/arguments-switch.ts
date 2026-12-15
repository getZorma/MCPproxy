import type { AdminEvent, AuditExecutor, AuditSink, ToolCallEvent } from '../audit.ts';

/**
 * Applies the setting `audit.record_tool_arguments` before anything is recorded: while it is off,
 * a tool call reaches the inner sinks (database, syslog) without its arguments; their SHA-256 is
 * kept. A setting that cannot be read counts as off, so a failure never records more than wanted.
 * Admin events pass through unchanged.
 */
export class ToolArgumentsSwitchAuditSink implements AuditSink {
  readonly #inner: AuditSink;
  readonly #recordToolArguments: () => Promise<boolean>;

  constructor(inner: AuditSink, recordToolArguments: () => Promise<boolean>) {
    this.#inner = inner;
    this.#recordToolArguments = recordToolArguments;
  }

  async recordToolCall(event: ToolCallEvent): Promise<void> {
    let record: boolean;
    try {
      record = await this.#recordToolArguments();
    } catch {
      record = false;
    }
    await this.#inner.recordToolCall(record ? event : { ...event, argsRedacted: null });
  }

  recordAdminEvent(event: AdminEvent, tx?: AuditExecutor): Promise<void> {
    return this.#inner.recordAdminEvent(event, tx);
  }
}
