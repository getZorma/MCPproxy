import { auditAdminEvents, auditToolCalls } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { newId, type GrantId, type InstanceId, type UserId } from '@zorma/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { systemActor, type Actor } from '../actor.ts';
import type { ToolCallEvent } from '../audit.ts';
import { AuditWriteError, DbAuditSink } from './db-audit-sink.ts';
import { REDACTED } from './redact.ts';

function toolCallEvent(overrides: Partial<ToolCallEvent> = {}): ToolCallEvent {
  return {
    requestId: 'req-1',
    userId: newId<UserId>(),
    username: 'alice',
    tokenId: null,
    sourceIp: '203.0.113.7',
    clientName: 'test-client',
    instanceId: newId<InstanceId>(),
    instanceSlug: 'pve-main',
    instanceOwnerId: null,
    toolName: 'pve_guest_list',
    risk: 'read',
    decision: 'allow',
    denyReason: null,
    matchedGrantIds: [],
    argsRedacted: { node: 'pve1' },
    argsSha256: Buffer.alloc(32, 1),
    outcome: 'ok',
    upstreamStatus: 200,
    durationMs: 12,
    resultBytes: 345,
    ...overrides,
  };
}

describe.skipIf(!hasTestDatabase())('DbAuditSink (MySQL)', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  it('stores tool calls with snapshots and ignores unknown extra state', async () => {
    const sink = new DbAuditSink(t.db);
    const grant = newId<GrantId>();
    const event = toolCallEvent({
      requestId: 'req-tc-1',
      matchedGrantIds: [grant],
      decision: 'deny',
      denyReason: 'no_grant',
      outcome: 'not_executed',
      argsRedacted: { vmid: 100, cipassword: 'hunter2' },
    });
    await sink.recordToolCall(event);

    const [row] = await t.db.select().from(auditToolCalls);
    expect(row).toMatchObject({
      requestId: 'req-tc-1',
      username: 'alice',
      instanceSlug: 'pve-main',
      toolName: 'pve_guest_list',
      decision: 'deny',
      denyReason: 'no_grant',
      outcome: 'not_executed',
      matchedGrantIds: [grant],
      durationMs: 12,
      resultBytes: 345,
      upstreamStatus: 200,
    });
    expect(row?.id).toBeTypeOf('number');
    expect(row?.argsSha256?.equals(Buffer.alloc(32, 1))).toBe(true);
    // Last line of defence even if the caller forgot to redact.
    expect(row?.argsRedacted).toEqual({ vmid: 100, cipassword: REDACTED });
    expect(sink.failedWrites).toBe(0);
    expect(sink.writtenEvents).toBe(1);
  });

  it('stores string and null arguments', async () => {
    const sink = new DbAuditSink(t.db);
    await sink.recordToolCall(toolCallEvent({ requestId: 'req-str', argsRedacted: 'just text' }));
    await sink.recordToolCall(
      toolCallEvent({ requestId: 'req-null', argsRedacted: null, argsSha256: null }),
    );
    const rows = await t.db.select().from(auditToolCalls);
    expect(rows.find((r) => r.requestId === 'req-str')?.argsRedacted).toBe('just text');
    expect(rows.find((r) => r.requestId === 'req-null')?.argsRedacted ?? null).toBeNull();
    expect(sink.failedWrites).toBe(0);
  });

  it('stores admin events of users and of the system, redacting diffs', async () => {
    const sink = new DbAuditSink(t.db);
    const userId = newId<UserId>();
    const admin: Actor = {
      kind: 'user',
      userId,
      username: 'root',
      role: 'admin',
      ip: '198.51.100.2',
      requestId: 'req-ae-1',
    };
    await sink.recordAdminEvent({
      actor: admin,
      action: 'instance.update',
      targetType: 'instance',
      targetId: 'abc',
      targetLabel: 'pve-main',
      diff: { baseUrl: { before: 'a', after: 'b' }, apiToken: 'secret-value' },
    });
    await sink.recordAdminEvent({
      actor: systemActor('req-ae-2'),
      action: 'setup.complete',
      targetType: 'system',
      targetId: null,
      targetLabel: null,
      diff: null,
    });
    const rows = await t.db.select().from(auditAdminEvents);
    const a = rows.find((r) => r.requestId === 'req-ae-1');
    expect(a).toMatchObject({
      actorUserId: userId,
      actorUsername: 'root',
      sourceIp: '198.51.100.2',
      action: 'instance.update',
      targetLabel: 'pve-main',
      diff: { baseUrl: { before: 'a', after: 'b' }, apiToken: REDACTED },
    });
    const s = rows.find((r) => r.requestId === 'req-ae-2');
    expect(s).toMatchObject({ actorUserId: null, actorUsername: 'system', sourceIp: null });
  });

  it('truncates over-long text instead of failing the insert', async () => {
    const sink = new DbAuditSink(t.db);
    await sink.recordToolCall(
      toolCallEvent({ requestId: 'req-long', clientName: 'c'.repeat(1000) }),
    );
    expect(sink.failedWrites).toBe(0);
    const rows = await t.db.select().from(auditToolCalls);
    expect(rows.find((r) => r.requestId === 'req-long')?.clientName).toHaveLength(255);
  });

  it('swallows tool call write failures but rethrows admin event failures, logging without parameters', async () => {
    const logger = { error: vi.fn() };
    const broken = {
      insert() {
        throw Object.assign(new Error('insert into ... values (?) ["hunter2"]'), {
          code: 'ER_DOWN',
          errno: 1,
        });
      },
    } as unknown as typeof t.db;
    const sink = new DbAuditSink(broken, { logger });

    await expect(sink.recordToolCall(toolCallEvent())).resolves.toBeUndefined();
    // An admin event that cannot be written must fail the caller's transaction.
    const adminFailure = await sink
      .recordAdminEvent({
        actor: systemActor('r'),
        action: 'x',
        targetType: 'x',
        targetId: null,
        targetLabel: null,
        diff: null,
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(adminFailure).toBeInstanceOf(AuditWriteError);
    expect((adminFailure as Error).message).not.toContain('hunter2');

    expect(sink.failedWrites).toBe(2);
    expect(sink.writtenEvents).toBe(0);
    expect(sink.lastFailureAt).toBeInstanceOf(Date);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('hunter2');
  });

  it('also survives a logger that throws', async () => {
    const sink = new DbAuditSink(
      {
        insert: () => ({ values: () => Promise.reject(new Error('down')) }),
      } as unknown as typeof t.db,
      {
        logger: {
          error() {
            throw new Error('log down');
          },
        },
      },
    );
    await expect(sink.recordToolCall(toolCallEvent())).resolves.toBeUndefined();
    expect(sink.failedWrites).toBe(1);
  });
});
