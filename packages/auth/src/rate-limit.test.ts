import type { ApiTokenId } from '@zorma/shared';
import { describe, expect, it } from 'vitest';
import { createCallRateLimiter } from './rate-limit.ts';

const TOKEN = 'token-a' as ApiTokenId;
const OTHER = 'token-b' as ApiTokenId;

describe('createCallRateLimiter', () => {
  it('allows 60 calls per minute per token and refills continuously', () => {
    let now = 0;
    const limiter = createCallRateLimiter(undefined, { now: () => new Date(now) });
    for (let i = 0; i < 60; i++) expect(limiter.takeCall(TOKEN, 'read').allowed).toBe(true);
    const denied = limiter.takeCall(TOKEN, 'read');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(1000);
    expect(limiter.takeCall(OTHER, 'read').allowed).toBe(true);
    now += 1000;
    expect(limiter.takeCall(TOKEN, 'read').allowed).toBe(true);
    expect(limiter.takeCall(TOKEN, 'read').allowed).toBe(false);
  });

  it('limits write and destructive calls to 10 per minute, counting towards the total', () => {
    let now = 0;
    const limiter = createCallRateLimiter(undefined, { now: () => new Date(now) });
    for (let i = 0; i < 5; i++) expect(limiter.takeCall(TOKEN, 'write').allowed).toBe(true);
    for (let i = 0; i < 5; i++) expect(limiter.takeCall(TOKEN, 'destructive').allowed).toBe(true);
    const denied = limiter.takeCall(TOKEN, 'write');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(6000);
    // Reads still have 50 left.
    for (let i = 0; i < 50; i++) expect(limiter.takeCall(TOKEN, 'read').allowed).toBe(true);
    expect(limiter.takeCall(TOKEN, 'read').allowed).toBe(false);
    now += 6000;
    expect(limiter.takeCall(TOKEN, 'write').allowed).toBe(true);
  });

  it('does not consume the write bucket when the total bucket is empty', () => {
    const limiter = createCallRateLimiter(
      { callsPerMinute: 2, writeCallsPerMinute: 2 },
      { now: () => new Date(0) },
    );
    expect(limiter.takeCall(TOKEN, 'read').allowed).toBe(true);
    expect(limiter.takeCall(TOKEN, 'read').allowed).toBe(true);
    expect(limiter.takeCall(TOKEN, 'write').allowed).toBe(false);
  });
});
