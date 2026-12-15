import { describe, expect, it } from 'vitest';
import { systemActor } from '../actor.ts';
import { MemoryAuditSink, type ToolCallEvent } from '../audit.ts';
import { ToolArgumentsSwitchAuditSink } from './arguments-switch.ts';

const event: ToolCallEvent = {
  requestId: 'req-1',
  userId: null,
  username: 'alice',
  tokenId: null,
  sourceIp: null,
  clientName: null,
  instanceId: null,
  instanceSlug: 'mail',
  instanceOwnerId: null,
  toolName: 'email_send',
  risk: 'write',
  decision: 'allow',
  denyReason: null,
  matchedGrantIds: [],
  argsRedacted: { to: ['bob@example.com'], subject: 'Salary', body: 'Private' },
  argsSha256: Buffer.alloc(32, 7),
  outcome: 'ok',
  upstreamStatus: null,
  durationMs: 5,
  resultBytes: 10,
};

describe('ToolArgumentsSwitchAuditSink', () => {
  it('passes the arguments on while recording is on', async () => {
    const inner = new MemoryAuditSink();
    await new ToolArgumentsSwitchAuditSink(inner, async () => true).recordToolCall(event);
    expect(inner.toolCalls).toEqual([event]);
  });

  it('drops the arguments but keeps their hash while recording is off', async () => {
    const inner = new MemoryAuditSink();
    await new ToolArgumentsSwitchAuditSink(inner, async () => false).recordToolCall(event);
    expect(inner.toolCalls).toEqual([{ ...event, argsRedacted: null }]);
    expect(inner.toolCalls[0]!.argsSha256).toEqual(Buffer.alloc(32, 7));
  });

  it('records no arguments when the setting cannot be read', async () => {
    const inner = new MemoryAuditSink();
    const sink = new ToolArgumentsSwitchAuditSink(inner, async () => {
      throw new Error('database down');
    });
    await sink.recordToolCall(event);
    expect(inner.toolCalls[0]!.argsRedacted).toBeNull();
  });

  it('passes admin events through', async () => {
    const inner = new MemoryAuditSink();
    const sink = new ToolArgumentsSwitchAuditSink(inner, async () => false);
    const admin = {
      actor: systemActor('t'),
      action: 'settings.update',
      targetType: 'setting',
      targetId: null,
      targetLabel: null,
      diff: { before: 1, after: 2 },
    };
    await sink.recordAdminEvent(admin);
    expect(inner.adminEvents).toEqual([admin]);
  });
});
