import { describe, expect, it } from 'vitest';
import { createShutdown, SHUTDOWN_DRAIN_MS, type ShutdownDeps } from './shutdown';

function recorder(overrides: Partial<ShutdownDeps> = {}) {
  const calls: string[] = [];
  const deps: ShutdownDeps = {
    flushTokenUsage: async (options) => {
      calls.push(`flush ${JSON.stringify(options)}`);
    },
    stopJobs: async () => {
      calls.push('stop jobs');
    },
    closeGateway: async (options) => {
      calls.push(`close gateway ${JSON.stringify(options)}`);
    },
    closePool: async () => {
      calls.push('close pool');
    },
    log: {
      info: (message) => calls.push(`info ${message}`),
      error: (message) => calls.push(`error ${message}`),
    },
    errorFields: () => ({}),
    ...overrides,
  };
  return { calls, deps };
}

describe('createShutdown', () => {
  it('drains the gateway before closing the pool and writes token usage without throttling', async () => {
    const { calls, deps } = recorder();
    await createShutdown(deps)('SIGTERM');
    expect(calls).toEqual([
      'info shutting down',
      // A token written less than a minute ago must still get its last use: minIntervalMs 0.
      'flush {"minIntervalMs":0}',
      'stop jobs',
      `close gateway {"drainMs":${SHUTDOWN_DRAIN_MS}}`,
      'flush {"minIntervalMs":0}',
      'close pool',
      'info shutdown complete',
    ]);
  });

  it('keeps the drain window inside the 30 s stop grace period of the compose example', () => {
    expect(SHUTDOWN_DRAIN_MS).toBeLessThanOrEqual(25_000);
  });

  it('runs once, however many signals arrive', async () => {
    const { calls, deps } = recorder();
    const shutdown = createShutdown(deps);
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT'), shutdown('SIGTERM')]);
    expect(calls.filter((c) => c === 'close pool')).toHaveLength(1);
  });

  it('continues with the remaining steps when one fails', async () => {
    const { calls, deps } = recorder({
      closeGateway: () => Promise.reject(new Error('boom')),
    });
    await createShutdown(deps)('SIGTERM');
    expect(calls).toContain('error shutdown step failed: close gateway');
    expect(calls.slice(-2)).toEqual(['close pool', 'info shutdown complete']);
  });
});
