import type { InstanceId } from '@zorma/shared';
import { describe, expect, it } from 'vitest';
import {
  adminEventFilter,
  filterParams,
  parseAuditQuery,
  parseUtcDateTime,
  toolCallFilter,
} from './audit-filters.ts';

const NOW = new Date('2026-12-11T12:00:00.000Z');

describe('parseUtcDateTime', () => {
  it('reads datetime-local values as UTC', () => {
    expect(parseUtcDateTime('2026-12-11T14:30')?.toISOString()).toBe('2026-12-11T14:30:00.000Z');
    expect(parseUtcDateTime('2026-12-11T14:30:15')?.toISOString()).toBe('2026-12-11T14:30:15.000Z');
  });

  it('rejects impossible and malformed dates', () => {
    expect(parseUtcDateTime('2026-02-31T10:00')).toBeNull();
    expect(parseUtcDateTime('2026-12-11T25:00')).toBeNull();
    expect(parseUtcDateTime('2026-12-11')).toBeNull();
    expect(parseUtcDateTime('yesterday')).toBeNull();
  });
});

describe('parseAuditQuery', () => {
  it('defaults to the tool-call tab without any filter', () => {
    const q = parseAuditQuery({}, NOW);
    expect(q.tab).toBe('tool-calls');
    expect(q.range).toEqual({});
    expect(q.cursor).toBeNull();
    expect(q.notices).toEqual([]);
  });

  it('resolves presets relative to now', () => {
    const q = parseAuditQuery({ range: '24h' }, NOW);
    expect(q.range.from?.toISOString()).toBe('2026-12-10T12:00:00.000Z');
    expect(q.range.to).toBeUndefined();
  });

  it('reads a custom range; "to" includes the whole minute', () => {
    const q = parseAuditQuery(
      { range: 'custom', from: '2026-12-01T00:00', to: '2026-12-02T10:15' },
      NOW,
    );
    expect(q.range.from?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(q.range.to?.toISOString()).toBe('2026-12-02T10:16:00.000Z');
  });

  it('ignores from/to unless the range is custom, and bad dates with a notice', () => {
    expect(parseAuditQuery({ from: '2026-12-01T00:00' }, NOW).range).toEqual({});
    const q = parseAuditQuery({ range: 'custom', from: 'soon', to: '2026-12-02T10:15' }, NOW);
    expect(q.range.from).toBeUndefined();
    expect(q.notices.join(' ')).toContain('From');
  });

  it('warns about an empty custom range', () => {
    const q = parseAuditQuery(
      { range: 'custom', from: '2026-12-03T00:00', to: '2026-12-02T00:00' },
      NOW,
    );
    expect(q.notices.join(' ')).toContain('no rows');
  });

  it('drops unknown enum values with a notice instead of failing', () => {
    const q = parseAuditQuery(
      { risk: 'nuclear', decision: 'maybe', outcome: 'ok', range: 'x' },
      NOW,
    );
    expect(q.values.risk).toBe('');
    expect(q.values.decision).toBe('');
    expect(q.values.outcome).toBe('ok');
    expect(q.notices).toHaveLength(3);
  });

  it('keeps only well-formed cursors and clamps text', () => {
    expect(parseAuditQuery({ cursor: 'abc_-9' }, NOW).cursor).toBe('abc_-9');
    expect(parseAuditQuery({ cursor: '<script>' }, NOW).cursor).toBeNull();
    expect(parseAuditQuery({ user: 'x'.repeat(500) }, NOW).values.user).toHaveLength(128);
  });

  it('takes the first value of repeated parameters', () => {
    expect(parseAuditQuery({ user: ['alice', 'bob'] }, NOW).values.user).toBe('alice');
  });
});

describe('service filters', () => {
  it('maps the tool-call tab', () => {
    const q = parseAuditQuery(
      { user: 'alice', tool: 'pve_guest_list', risk: 'read', decision: 'deny', range: '1h' },
      NOW,
    );
    expect(toolCallFilter(q, '0191a2b3-0000-7000-8000-000000000001' as InstanceId)).toEqual({
      username: 'alice',
      instanceId: '0191a2b3-0000-7000-8000-000000000001',
      toolName: 'pve_guest_list',
      risk: 'read',
      decision: 'deny',
      from: new Date('2026-12-11T11:00:00.000Z'),
    });
  });

  it('maps the admin-event tab and leaves tool-only filters out', () => {
    const q = parseAuditQuery(
      { tab: 'admin-events', user: 'root', action: 'grant.create', risk: 'read' },
      NOW,
    );
    expect(adminEventFilter(q)).toEqual({ actorUsername: 'root', action: 'grant.create' });
  });

  it('builds export parameters for the current tab only', () => {
    const calls = parseAuditQuery({ decision: 'deny', action: 'x', range: '7d' }, NOW);
    expect(filterParams(calls)).toEqual({ tab: 'tool-calls', decision: 'deny', range: '7d' });
    const events = parseAuditQuery({ tab: 'admin-events', decision: 'deny', action: 'x' }, NOW);
    expect(filterParams(events)).toEqual({ tab: 'admin-events', action: 'x' });
  });
});
