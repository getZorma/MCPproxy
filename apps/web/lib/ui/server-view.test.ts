import type { InstanceToolDto } from '@zorma/core';
import { describe, expect, it } from 'vitest';
import {
  accessLevelOf,
  blockedByCap,
  formatUtc,
  groupToolsByRisk,
  healthStatus,
} from './server-view.ts';

const tool = (name: string, risk: InstanceToolDto['risk']): InstanceToolDto => ({
  name,
  title: name,
  description: null,
  risk,
  enabled: true,
});

describe('accessLevelOf', () => {
  it('is none without allowed tools', () => {
    expect(accessLevelOf([])).toBe('none');
    expect(accessLevelOf([{ risk: 'destructive', allowed: false }])).toBe('none');
  });
  it('is the highest allowed risk', () => {
    expect(
      accessLevelOf([
        { risk: 'read', allowed: true },
        { risk: 'write', allowed: true },
        { risk: 'destructive', allowed: false },
      ]),
    ).toBe('write');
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
