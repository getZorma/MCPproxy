import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jobLockName, withJobLock } from './lock.ts';
import { lockedJob } from './register.ts';
import { sleep } from './runner.ts';

// Advisory lock names are server-wide, so tests on a shared server use unique names.
const uniqueName = () => `test.${randomBytes(6).toString('hex')}`;

describe('jobLockName', () => {
  it('prefixes the job name and enforces MySQL’s 64 character limit', () => {
    expect(jobLockName('audit.retention-purge')).toBe('zorma:job:audit.retention-purge');
    expect(() => jobLockName('x'.repeat(60))).toThrow();
  });
});

describe.skipIf(!hasTestDatabase())('withJobLock (MySQL)', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t?.drop();
  });

  it('runs the function and returns its value', async () => {
    expect(await withJobLock(t.pool, uniqueName(), async () => 42)).toEqual({
      ran: true,
      value: 42,
    });
  });

  it('skips while another run holds the lock, and runs again afterwards', async () => {
    const name = uniqueName();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let inside!: () => void;
    const entered = new Promise<void>((resolve) => (inside = resolve));

    const first = withJobLock(t.pool, name, async () => {
      inside();
      await gate;
      return 'first';
    });
    await entered;

    let secondBody = 0;
    const second = await withJobLock(t.pool, name, async () => ++secondBody);
    expect(second).toEqual({ ran: false });
    expect(secondBody).toBe(0);

    release();
    expect(await first).toEqual({ ran: true, value: 'first' });
    expect(await withJobLock(t.pool, name, async () => 'again')).toEqual({
      ran: true,
      value: 'again',
    });
  });

  it('allows different jobs to run at the same time', async () => {
    const a = uniqueName();
    const b = uniqueName();
    const results = await Promise.all([
      withJobLock(t.pool, a, async () => {
        await sleep(30);
        return 'a';
      }),
      withJobLock(t.pool, b, async () => {
        await sleep(30);
        return 'b';
      }),
    ]);
    expect(results).toEqual([
      { ran: true, value: 'a' },
      { ran: true, value: 'b' },
    ]);
  });

  it('releases the lock and the connection when the function throws', async () => {
    const name = uniqueName();
    await expect(
      withJobLock(t.pool, name, async () => {
        throw new Error('job failed');
      }),
    ).rejects.toThrow('job failed');
    expect(await withJobLock(t.pool, name, async () => 'ok')).toEqual({ ran: true, value: 'ok' });
  });

  it('does not leak pooled connections across many runs, skipped or not', async () => {
    const name = uniqueName();
    for (let i = 0; i < 12; i++) {
      await withJobLock(t.pool, name, async () => {});
    }
    // Pool has 4 connections; if any run leaked one, the next acquisitions would hang.
    await Promise.all(Array.from({ length: 8 }, () => t.pool.query('SELECT 1')));
  });

  it('keeps two scheduler ticks of a locked job from running concurrently', async () => {
    const name = uniqueName();
    let concurrent = 0;
    let peak = 0;
    let runs = 0;
    const job = lockedJob(t.pool, name, 1000, async () => {
      concurrent++;
      runs++;
      peak = Math.max(peak, concurrent);
      await sleep(80);
      concurrent--;
    });
    const signal = new AbortController().signal;
    await Promise.all([job.run(signal), job.run(signal), job.run(signal)]);
    expect(peak).toBe(1);
    expect(runs).toBe(1);
  });
});
