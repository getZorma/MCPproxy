import { describe, expect, it } from 'vitest';
import {
  compareRisk,
  isRisk,
  maxRisk,
  minRisk,
  normalizeRisk,
  RISKS,
  riskRank,
  riskWithin,
} from './risk.ts';

describe('risk', () => {
  it('ranks read < write < destructive', () => {
    expect(RISKS.map(riskRank)).toEqual([0, 1, 2]);
    expect([...RISKS].reverse().sort(compareRisk)).toEqual(['read', 'write', 'destructive']);
  });

  it('checks caps', () => {
    expect(riskWithin('read', 'write')).toBe(true);
    expect(riskWithin('write', 'write')).toBe(true);
    expect(riskWithin('destructive', 'write')).toBe(false);
    expect(riskWithin('destructive', null)).toBe(true);
  });

  it('computes min and max', () => {
    expect(minRisk('destructive', 'read', 'write')).toBe('read');
    expect(maxRisk('read', 'write')).toBe('write');
  });

  it('treats undeclared risk as destructive', () => {
    expect(normalizeRisk(undefined)).toBe('destructive');
    expect(normalizeRisk('toString')).toBe('destructive');
    expect(normalizeRisk('read')).toBe('read');
    expect(isRisk('hasOwnProperty')).toBe(false);
  });
});
