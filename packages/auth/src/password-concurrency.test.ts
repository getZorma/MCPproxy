import type * as Argon2Module from '@node-rs/argon2';
import { getRuntime } from '@zorma/shared';
import { describe, expect, it, vi } from 'vitest';

/** Argon2 calls running at the same time, observed inside the native binding. */
const seen = vi.hoisted(() => ({ running: 0, max: 0, calls: 0 }));

vi.mock('@node-rs/argon2', async (importOriginal) => {
  const real = await importOriginal<typeof Argon2Module>();
  const track =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      seen.calls++;
      seen.running++;
      seen.max = Math.max(seen.max, seen.running);
      try {
        return await fn(...args);
      } finally {
        seen.running--;
      }
    };
  return { ...real, hash: track(real.hash), verify: track(real.verify) };
});

const { ARGON2_MAX_CONCURRENCY, argon2Slots, hashPassword, Semaphore, verifyPassword } =
  await import('./password.ts');

describe('Argon2 concurrency', () => {
  it('runs at most half of the libuv threadpool at once, at least one', () => {
    expect(ARGON2_MAX_CONCURRENCY).toBe(
      Math.max(1, Math.floor((Number(process.env.UV_THREADPOOL_SIZE) || 4) / 2)),
    );
    expect(argon2Slots().limit).toBe(ARGON2_MAX_CONCURRENCY);
  });

  it('queues a burst of verifications and hashes instead of running them all at once', async () => {
    const stored = await hashPassword('a long enough password');
    await verifyPassword(null, 'computes the dummy hash once');
    Object.assign(seen, { running: 0, max: 0, calls: 0 });
    const results = await Promise.all([
      ...Array.from({ length: 12 }, (_, i) => verifyPassword(stored, `wrong ${i}`)),
      ...Array.from({ length: 6 }, () => verifyPassword(null, 'unknown user')),
      verifyPassword(stored, 'a long enough password'),
      hashPassword('another long password'),
    ]);
    expect(seen.calls).toBe(20);
    expect(seen.max).toBeLessThanOrEqual(ARGON2_MAX_CONCURRENCY);
    expect(results.filter((r) => typeof r === 'object' && r.ok)).toHaveLength(1);
    expect(argon2Slots().active).toBe(0);
    expect(argon2Slots().waiting).toBe(0);
  });

  it('a malformed stored hash does not wait for a slot it already holds', async () => {
    // Fresh module state with a single slot and no dummy hash computed yet: verifying against a
    // malformed hash needs the dummy hash, whose computation takes a slot itself.
    const previous = process.env.UV_THREADPOOL_SIZE;
    process.env.UV_THREADPOOL_SIZE = '1';
    delete getRuntime().argon2Slots;
    vi.resetModules();
    try {
      const fresh = await import('./password.ts');
      expect(fresh.argon2Slots().limit).toBe(1);
      const result = await Promise.race([
        fresh.verifyPassword('$argon2id$not-a-hash', 'whatever password'),
        new Promise((resolve) => setTimeout(() => resolve('stuck'), 5_000)),
      ]);
      expect(result).toEqual({ ok: false, needsRehash: false });
    } finally {
      if (previous === undefined) delete process.env.UV_THREADPOOL_SIZE;
      else process.env.UV_THREADPOOL_SIZE = previous;
      delete getRuntime().argon2Slots;
    }
  });

  it('Semaphore hands slots over in order and releases them on errors', async () => {
    const sem = new Semaphore(2);
    const order: number[] = [];
    const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    const tasks = gates.map((gate, i) =>
      sem.run(async () => {
        order.push(i);
        await gate.promise;
        if (i === 0) throw new Error('boom');
      }),
    );
    await Promise.resolve();
    expect([sem.active, sem.waiting]).toEqual([2, 2]);
    gates[0]!.resolve();
    await expect(tasks[0]).rejects.toThrow('boom');
    gates.forEach((g) => g.resolve());
    await Promise.all(tasks.slice(1));
    expect(order).toEqual([0, 1, 2, 3]);
    expect([sem.active, sem.waiting]).toEqual([0, 0]);
    expect(() => new Semaphore(0)).toThrow(RangeError);
  });
});
