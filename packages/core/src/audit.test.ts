import { describe, expect, it } from 'vitest';
import { MemoryAuditSink, systemActor } from './index.ts';

describe('MemoryAuditSink', () => {
  it('records admin events', async () => {
    const sink = new MemoryAuditSink();
    await sink.recordAdminEvent({
      actor: systemActor('req-1'),
      action: 'setup.complete',
      targetType: 'system',
      targetId: null,
      targetLabel: null,
      diff: null,
    });
    expect(sink.adminEvents).toHaveLength(1);
    expect(sink.adminEvents[0]?.actor).toEqual({
      kind: 'system',
      username: 'system',
      requestId: 'req-1',
    });
  });
});
