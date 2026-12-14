import type { InstanceToolDto } from '@zorma/core';
import { describe, expect, it } from 'vitest';
import {
  accessSummaryOf,
  accessText,
  highestAccess,
  blockedByCap,
  formatUtc,
  groupToolsByRisk,
  healthStatus,
  NO_ACCESS,
  serverAccessOf,
} from './server-view.ts';

const tool = (name: string, risk: InstanceToolDto['risk']): InstanceToolDto => ({
  name,
  title: name,
  description: null,
  risk,
  enabled: true,
});

describe('access summary', () => {
  it('is none without allowed tools', () => {
    const none = accessSummaryOf([{ risk: 'destructive', allowed: false }]);
    expect(none).toEqual({ read: 0, write: 0, destructive: 0 });
    expect(accessText(none)).toBe('none');
    expect(highestAccess(none)).toBeNull();
  });
  it('counts allowed tools per risk instead of naming only the highest level', () => {
    const tools = [
      ...Array.from({ length: 19 }, () => ({ risk: 'read' as const, allowed: true })),
      { risk: 'write' as const, allowed: false },
      { risk: 'destructive' as const, allowed: true },
    ];
    const summary = accessSummaryOf(tools);
    expect(summary).toEqual({ read: 19, write: 0, destructive: 1 });
    expect(accessText(summary)).toBe('19 read · 0 write · 1 destructive');
    expect(highestAccess(summary)).toBe('destructive');
  });
});

describe('healthStatus', () => {
  it('maps the stored health', () => {
    expect(healthStatus({ enabled: true, health: 'ok' })).toBe('healthy');
    expect(healthStatus({ enabled: true, health: 'failing' })).toBe('down');
    expect(healthStatus({ enabled: true, health: 'unknown' })).toBe('unknown');
  });
  it('shows a disabled server as disabled whatever its health', () => {
    expect(healthStatus({ enabled: false, health: 'failing' })).toBe('disabled');
  });
});

describe('groupToolsByRisk', () => {
  it('puts the most dangerous group first and omits empty ones', () => {
    const groups = groupToolsByRisk([
      tool('a', 'read'),
      tool('b', 'destructive'),
      tool('c', 'read'),
    ]);
    expect(groups.map((g) => [g.risk, g.tools.map((t) => t.name)])).toEqual([
      ['destructive', ['b']],
      ['read', ['a', 'c']],
    ]);
  });
});

describe('blockedByCap', () => {
  it('blocks tools above the cap', () => {
    expect(blockedByCap('destructive', 'write')).toBe(true);
    expect(blockedByCap('write', 'write')).toBe(false);
    expect(blockedByCap('read', 'read')).toBe(false);
    expect(blockedByCap('write', 'read')).toBe(true);
  });
});

describe('formatUtc', () => {
  it('formats to the minute in UTC', () => {
    expect(formatUtc(new Date('2026-12-11T20:04:59.999Z'))).toBe('2026-12-11 20:04 UTC');
  });
});

describe('serverAccessOf', () => {
  const tools = [
    { risk: 'read' as const, allowed: true },
    { risk: 'write' as const, allowed: false },
  ];

  it('counts tools of an ordinary server', () => {
    expect(serverAccessOf({ connectorType: 'proxmox', tools }, new Set(['remote-mcp']))).toEqual({
      summary: { read: 1, write: 0, destructive: 0 },
      full: null,
    });
  });

  it('reports full access or none for a passed-through server', () => {
    const types = new Set(['remote-mcp']);
    expect(
      serverAccessOf(
        { connectorType: 'remote-mcp', fullAccess: { allowed: true }, tools: [] },
        types,
      ),
    ).toEqual({ summary: NO_ACCESS, full: { allowed: true } });
    expect(
      serverAccessOf(
        { connectorType: 'remote-mcp', fullAccess: { allowed: false }, tools: [] },
        types,
      ).full,
    ).toEqual({ allowed: false });
    expect(serverAccessOf({ connectorType: 'remote-mcp', tools: [] }, types).full).toEqual({
      allowed: false,
    });
  });
});
