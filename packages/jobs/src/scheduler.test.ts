import { afterEach, describe, expect, it, vi } from 'vitest';
import { startScheduler } from './index.ts';

describe('startScheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs jobs on their interval and starts only once per process', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => {});
    const scheduler = startScheduler([{ name: 'test', intervalMs: 1000, run }]);
    expect(startScheduler([])).toBe(scheduler);

    await vi.advanceTimersByTimeAsync(3500);
    expect(run).toHaveBeenCalledTimes(3);

    await scheduler.stop();
    expect(scheduler.running).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
