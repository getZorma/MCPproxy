import { describe, expect, it } from 'vitest';
import {
  coverage,
  endOfDayUtc,
  formatUtc,
  planScopeChange,
  sameStoredScope,
  scopeText,
  toDateInput,
  toDraftScope,
  toStoredScopes,
} from './access.ts';
import type { GrantTool } from './grants.ts';

const tools: GrantTool[] = [
  { name: 'list', title: 'List', risk: 'read' },
  { name: 'status', title: 'Status', risk: 'read' },
  { name: 'start', title: 'Start', risk: 'write' },
  { name: 'delete', title: 'Delete', risk: 'destructive' },
  { name: 'wipe', title: 'Wipe', risk: 'destructive', disabled: true },
];

describe('scope mapping', () => {
  it('labels every shape', () => {
    expect(scopeText({ kind: 'instance' })).toBe('Full server');
    expect(scopeText({ kind: 'risk', maxRisk: 'write' })).toBe('Up to write');
    expect(scopeText({ kind: 'tool', toolName: 'pve_guest_start' })).toBe('Tool pve_guest_start');
  });

  it('round-trips between stored and drawer scopes', () => {
    expect(toDraftScope({ kind: 'instance' })).toEqual({ kind: 'full' });
    expect(toDraftScope({ kind: 'risk', maxRisk: 'read' })).toEqual({ kind: 'risk', risk: 'read' });
    expect(toDraftScope({ kind: 'tool', toolName: 'a' })).toEqual({ kind: 'tools', tools: ['a'] });
    expect(toStoredScopes({ kind: 'full' })).toEqual([{ kind: 'instance' }]);
    expect(toStoredScopes({ kind: 'risk', risk: 'write' })).toEqual([
      { kind: 'risk', maxRisk: 'write' },
    ]);
  });

  it('stores custom tools as one sorted grant per distinct tool', () => {
    expect(toStoredScopes({ kind: 'tools', tools: ['b', 'a', 'b'] })).toEqual([
      { kind: 'tool', toolName: 'a' },
      { kind: 'tool', toolName: 'b' },
    ]);
    expect(toStoredScopes({ kind: 'tools', tools: [] })).toEqual([]);
  });

  it('compares scopes by shape and value', () => {
    expect(sameStoredScope({ kind: 'instance' }, { kind: 'instance' })).toBe(true);
    expect(
      sameStoredScope({ kind: 'risk', maxRisk: 'read' }, { kind: 'risk', maxRisk: 'write' }),
    ).toBe(false);
    expect(sameStoredScope({ kind: 'instance' }, { kind: 'risk', maxRisk: 'read' })).toBe(false);
    expect(
      sameStoredScope({ kind: 'tool', toolName: 'a' }, { kind: 'tool', toolName: 'a' }),
    ).toBe(true);
  });
});

describe('coverage', () => {
  it('counts enabled tools of the grant against the catalogue', () => {
    expect(coverage(tools, 'destructive', { kind: 'instance' })).toEqual({
      count: 4,
      total: 5,
      byRisk: { read: 2, write: 1, destructive: 1 },
      highest: 'destructive',
    });
    expect(coverage(tools, 'destructive', { kind: 'risk', maxRisk: 'read' })).toMatchObject({
      count: 2,
      highest: 'read',
    });
  });

  it('applies the server risk cap', () => {
    expect(coverage(tools, 'write', { kind: 'instance' })).toMatchObject({
      count: 3,
      highest: 'write',
    });
    expect(coverage(tools, 'read', { kind: 'tool', toolName: 'delete' })).toMatchObject({
      count: 0,
      highest: null,
    });
  });

  it('does not count switched-off or unknown tools', () => {
    expect(coverage(tools, 'destructive', { kind: 'tool', toolName: 'wipe' }).count).toBe(0);
    expect(coverage(tools, 'destructive', { kind: 'tool', toolName: 'nope' }).count).toBe(0);
    expect(coverage(tools, 'destructive', { kind: 'tool', toolName: 'start' })).toMatchObject({
      count: 1,
      highest: 'write',
    });
  });
});

describe('planScopeChange', () => {
  it('keeps the old grant when the new scope still contains it', () => {
    expect(
      planScopeChange({ kind: 'tool', toolName: 'a' }, { kind: 'tools', tools: ['a', 'b'] }),
    ).toEqual({
      create: [
        { kind: 'tool', toolName: 'a' },
        { kind: 'tool', toolName: 'b' },
      ],
      removeOld: false,
    });
  });

  it('replaces the old grant when the shape or value changes', () => {
    expect(planScopeChange({ kind: 'instance' }, { kind: 'risk', risk: 'write' })).toMatchObject({
      removeOld: true,
    });
    expect(
      planScopeChange({ kind: 'risk', maxRisk: 'read' }, { kind: 'risk', risk: 'write' }),
    ).toMatchObject({ removeOld: true });
  });

  it('only creates for a new grant', () => {
    expect(planScopeChange(null, { kind: 'full' })).toEqual({
      create: [{ kind: 'instance' }],
      removeOld: false,
    });
  });
});

describe('dates', () => {
  it('formats stably in UTC', () => {
    const date = new Date('2026-12-11T14:03:59.000Z');
    expect(formatUtc(date)).toBe('2026-12-11 14:03 UTC');
    expect(toDateInput(date)).toBe('2026-12-11');
  });

  it('turns a day into its last second and rejects junk', () => {
    expect(endOfDayUtc('2027-01-31')?.toISOString()).toBe('2027-01-31T23:59:59.000Z');
    expect(endOfDayUtc('')).toBeNull();
    expect(endOfDayUtc('31.01.2027')).toBeNull();
    expect(endOfDayUtc('2027-13-40')).toBeNull();
  });
});
