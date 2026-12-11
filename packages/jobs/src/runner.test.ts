import { describe, expect, it } from 'vitest';
import { runWithConcurrency, sleep } from './runner.ts';

describe('runWithConcurrency', () => {
  it('never exceeds the limit and returns outcomes in input order', async () => {
    let active = 0;
    let peak = 0;
    const results = await runWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await sleep(5);
      active--;
      return n * 2;
    });
    expect(peak).toBe(3);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : null))).toEqual([
      2, 4, 6, 8, 10, 12, 14,
    ]);
  });

  it('isolates failures', async () => {
    const results = await runWithConcurrency(['a', 'b', 'c'], 2, async (item) => {
      if (item === 'b') throw new Error('bad');
      return item;
    });
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });

  it('does not start new work after the signal aborts', async () => {
    const controller = new AbortController();
    const started: number[] = [];
    const results = await runWithConcurrency(
      [0, 1, 2, 3],
      1,
      async (n) => {
        started.push(n);
        controller.abort(new Error('stop'));
      },
      controller.signal,
    );
    expect(started).toEqual([0]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'rejected', 'rejected']);
  });

  it('copes with empty input and silly limits', async () => {
    expect(await runWithConcurrency([], 5, async () => 1)).toEqual([]);
    const results = await runWithConcurrency([1, 2], 0, async (n) => n);
    expect(results).toHaveLength(2);
  });
});

describe('sleep', () => {
  it('returns early when aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = sleep(10_000, controller.signal);
    controller.abort();
    await pending;
    expect(Date.now() - started).toBeLessThan(1000);
    await sleep(10_000, controller.signal);
  });
});
