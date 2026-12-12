import { describe, expect, it, vi } from 'vitest';
import {
  AUTH_FAILURE_WINDOW,
  createAuthFailureLimiter,
  UNKNOWN_IP_LIMIT_MULTIPLIER,
  type DbRateLimiter,
  type FixedWindow,
} from './rate-limit.ts';

/** In-memory stand-in for the `rate_counters` limiter: one never-ending window per bucket. */
function memoryLimiter(): DbRateLimiter & { buckets: Map<string, number> } {
  const buckets = new Map<string, number>();
  const decide = (hits: number, window: FixedWindow) => ({
    allowed: hits <= window.limit,
    hits,
    retryAfterMs: hits <= window.limit ? 0 : window.windowMs,
  });
  return {
    buckets,
    async hit(bucket, window) {
      const hits = (buckets.get(bucket) ?? 0) + 1;
      buckets.set(bucket, hits);
      return decide(hits, window);
    },
    async take(bucket, window) {
      const decision = await this.hit(bucket, window);
      let refunded = false;
      return {
        ...decision,
        async refund() {
          if (refunded) return;
          refunded = true;
          buckets.set(bucket, Math.max(0, (buckets.get(bucket) ?? 0) - 1));
        },
      };
    },
    async peek(bucket, window) {
      const hits = buckets.get(bucket) ?? 0;
      return { ...decide(hits + 1, window), hits };
    },
    async reset(bucket) {
      buckets.delete(bucket);
    },
  };
}

const window: FixedWindow = { limit: 3, windowMs: 60_000 };
const quiet = { logger: { warn: () => undefined } };

describe('createAuthFailureLimiter', () => {
  it('counts IPv6 clients per /64, so rotating addresses inside it does not help', async () => {
    const limiter = createAuthFailureLimiter(memoryLimiter(), { authFailure: window }, quiet);
    for (let i = 1; i <= 3; i++) {
      expect((await limiter.takeAuthFailure(`2001:db8:1:2::${i.toString(16)}`)).allowed).toBe(true);
    }
    expect((await limiter.takeAuthFailure('2001:db8:1:2:ffff:ffff:ffff:ffff')).allowed).toBe(false);
    expect((await limiter.takeAuthAttempt('2001:db8:1:2::abcd')).allowed).toBe(false);
    // Another /64 and IPv4 clients are separate.
    expect((await limiter.takeAuthAttempt('2001:db8:1:3::1')).allowed).toBe(true);
    expect((await limiter.takeAuthAttempt('203.0.113.7')).allowed).toBe(true);
  });

  it('counts an attempt before it is checked and hands it back on refund', async () => {
    const store = memoryLimiter();
    const limiter = createAuthFailureLimiter(store, { authFailure: window }, quiet);
    const attempts = await Promise.all(
      Array.from({ length: 10 }, () => limiter.takeAuthAttempt('203.0.113.8')),
    );
    expect(attempts.filter((a) => a.allowed)).toHaveLength(window.limit);
    // A correct credential gives its slot back; refunding twice changes nothing.
    await attempts[0]!.refund();
    await attempts[0]!.refund();
    expect(store.buckets.get('auth-fail:ip:203.0.113.8')).toBe(9);
    // Attempts and after-the-fact failures (the gateway) share the bucket.
    expect((await limiter.takeAuthFailure('203.0.113.8')).allowed).toBe(false);
  });

  it('treats an IPv4-mapped IPv6 address like the IPv4 address', async () => {
    const limiter = createAuthFailureLimiter(memoryLimiter(), { authFailure: window }, quiet);
    for (let i = 0; i < 3; i++) await limiter.takeAuthFailure('::ffff:203.0.113.7');
    expect((await limiter.takeAuthAttempt('203.0.113.7')).allowed).toBe(false);
  });

  it('puts clients without a usable IP into one shared bucket with a higher ceiling and warns', async () => {
    const store = memoryLimiter();
    const logger = { warn: vi.fn() };
    const limiter = createAuthFailureLimiter(
      store,
      { authFailure: window, setupCode: window },
      { logger, now: () => new Date(0) },
    );
    const ceiling = window.limit * UNKNOWN_IP_LIMIT_MULTIPLIER;
    for (let i = 0; i < ceiling; i++) {
      const missing = i % 3 === 0 ? null : i % 3 === 1 ? 'not-an-ip' : '';
      expect((await limiter.takeAuthFailure(missing)).allowed).toBe(true);
    }
    expect((await limiter.takeAuthFailure(null)).allowed).toBe(false);
    expect([...store.buckets.keys()]).toEqual(['auth-fail:ip:unknown']);
    // Rate-limited warning: once per interval, not once per attempt.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls)).toContain('X-Forwarded-For');
    // Clients with an address are unaffected.
    expect((await limiter.takeAuthAttempt('198.51.100.1')).allowed).toBe(true);
  });

  it('uses ten times the default ceiling for the shared bucket by default', async () => {
    const limiter = createAuthFailureLimiter(memoryLimiter(), {}, quiet);
    for (let i = 0; i < AUTH_FAILURE_WINDOW.limit; i++) await limiter.takeAuthFailure(null);
    expect((await limiter.takeAuthAttempt(null)).allowed).toBe(true);
    expect(UNKNOWN_IP_LIMIT_MULTIPLIER).toBe(10);
  });
});
