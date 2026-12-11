import type { AdminEventRecord, ToolCallRecord } from '@zorma/core';
import { describe, expect, it } from 'vitest';
import { bucketCounts } from './audit-counts.ts';
import { toAdminEventView, toOwnCallView, toToolCallView } from './audit-rows.ts';

function call(patch: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: 7,
    ts: new Date('2026-12-11T10:00:05.000Z'),
    requestId: 'req-1',
    userId: 'u1',
    username: 'alice',
    tokenId: 'tok1',
    sourceIp: '203.0.113.7',
    clientName: 'claude',
    instanceId: 'i1',
    instanceSlug: 'pve-lab',
    toolName: 'pve_guest_start',
    risk: 'write',
    decision: 'deny',
    denyReason: 'no_grant',
    matchedGrantIds: ['g1', 'g2'],
    argsRedacted: { vmid: 100, apiKey: '[redacted]' },
    argsSha256: 'ab'.repeat(32),
    outcome: 'not_executed',
    upstreamStatus: null,
    durationMs: 12,
    resultBytes: null,
    ...patch,
  };
}

describe('toToolCallView', () => {
  it('shows the full detail to admins', () => {
    const view = toToolCallView(call());
    expect(view).toMatchObject({
      time: '2026-12-11 10:00:05',
      user: 'alice',
      server: 'pve-lab',
      reason: 'No matching grant',
      duration: '12 ms',
      outcome: 'Not executed',
    });
    expect(view.detail.grants).toEqual(['g1', 'g2']);
    expect(view.detail.args).toContain('"vmid": 100');
  });

  it('sanitizes untrusted text', () => {
    const view = toToolCallView(
      call({ username: 'bob\u202E', toolName: 'a\u0000b', clientName: null }),
    );
    expect(view.user).toBe('bob\uFFFD');
    expect(view.tool).toBe('a\uFFFDb');
    expect(view.detail.clientName).toBeNull();
  });
});

describe('toOwnCallView', () => {
  it('reports a denial only as "Denied", without reasons or internals', () => {
    const view = toOwnCallView(call());
    expect(view.result).toEqual({ label: 'Denied', tone: 'denied' });
    const json = JSON.stringify(view);
    for (const secret of ['no_grant', 'No matching grant', 'g1', 'tok1', '203.0.113.7', 'req-1']) {
      expect(json).not.toContain(secret);
    }
  });

  it('maps outcomes of allowed calls', () => {
    expect(toOwnCallView(call({ decision: 'allow', outcome: 'ok' })).result.label).toBe(
      'Succeeded',
    );
    expect(toOwnCallView(call({ decision: 'allow', outcome: 'timeout' })).result).toEqual({
      label: 'Timed out',
      tone: 'failed',
    });
    expect(toOwnCallView(call({ decision: 'allow', outcome: 'cancelled' })).result.tone).toBe(
      'neutral',
    );
  });
});

describe('toAdminEventView', () => {
  it('prefers the target label and renders the diff as rows', () => {
    const record: AdminEventRecord = {
      id: 3,
      ts: new Date('2026-12-11T10:00:05.000Z'),
      requestId: 'r',
      actorUserId: 'u1',
      actorUsername: 'root',
      sourceIp: null,
      action: 'settings.update',
      targetType: 'setting',
      targetId: 'audit.retention_days',
      targetLabel: null,
      diff: { before: 90, after: 30 },
    };
    const view = toAdminEventView(record);
    expect(view.target).toBe('audit.retention_days');
    expect(view.diff).toEqual([{ field: 'value', before: '90', after: '30' }]);
  });
});

describe('bucketCounts', () => {
  it('splits allowed, denied and failed calls', () => {
    expect(
      bucketCounts([
        { decision: 'allow', outcome: 'ok', n: 5 },
        { decision: 'allow', outcome: 'cancelled', n: 1 },
        { decision: 'allow', outcome: 'upstream_error', n: 2 },
        { decision: 'allow', outcome: 'tool_error', n: 1 },
        { decision: 'deny', outcome: 'not_executed', n: 4 },
      ]),
    ).toEqual({ allowed: 6, denied: 4, errors: 3 });
  });
});
