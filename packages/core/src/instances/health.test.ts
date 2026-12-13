import { describe, expect, it } from 'vitest';
import { isHealthCheckDue } from './health.ts';

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

function registry(intervals: Record<string, number | undefined>) {
  return {
    get: (type: string) =>
      type in intervals ? ({ healthCheckIntervalMs: intervals[type] } as never) : undefined,
  };
}

const ago = (ms: number) => new Date(NOW - ms);

describe('isHealthCheckDue', () => {
  const connectors = registry({ plain: undefined, slow: 15 * MINUTE, zero: 0 });

  it('tests a connector without an interval on every run', () => {
    expect(
      isHealthCheckDue({ connectorTypeId: 'plain', lastTestAt: ago(1_000) }, connectors, NOW),
    ).toBe(true);
    expect(isHealthCheckDue({ connectorTypeId: 'zero', lastTestAt: ago(1) }, connectors, NOW)).toBe(
      true,
    );
  });

  it('waits for the interval of a connector that declares one', () => {
    const at = (ms: number) =>
      isHealthCheckDue({ connectorTypeId: 'slow', lastTestAt: ago(ms) }, connectors, NOW);
    expect(at(MINUTE)).toBe(false);
    expect(at(15 * MINUTE - 1)).toBe(false);
    expect(at(15 * MINUTE)).toBe(true);
    expect(at(60 * MINUTE)).toBe(true);
  });

  it('tests an instance that was never tested, or whose result was cleared', () => {
    expect(isHealthCheckDue({ connectorTypeId: 'slow', lastTestAt: null }, connectors, NOW)).toBe(
      true,
    );
  });

  it('tests instances of a connector the registry does not know', () => {
    expect(
      isHealthCheckDue({ connectorTypeId: 'gone', lastTestAt: ago(1_000) }, connectors, NOW),
    ).toBe(true);
  });
});
