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

  it('runs the first time after initialDelayMs, then on the interval', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => {});
    const scheduler = startScheduler([
      { name: 'delayed', intervalMs: 10_000, initialDelayMs: 100, run },
    ]);
    await vi.advanceTimersByTimeAsync(99);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it('never overlaps runs of one job, and stop() waits for the running one', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    let aborted = false;
    const run = vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => {
            aborted = true;
          });
        }),
    );
    const scheduler = startScheduler([{ name: 'slow', intervalMs: 100, run }]);
    await vi.advanceTimersByTimeAsync(350);
    expect(run).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = scheduler.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(aborted).toBe(true);
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(stopped).toBe(true);
    expect(scheduler.stop()).toBe(scheduler.stop());
  });

  it('keeps going after a job fails', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = vi.fn(async () => {
      throw new Error('boom');
    });
    const scheduler = startScheduler([{ name: 'bad', intervalMs: 100, run }]);
    await vi.advanceTimersByTimeAsync(250);
    expect(run).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalled();
    await scheduler.stop();
    error.mockRestore();
  });
});
