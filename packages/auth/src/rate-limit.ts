import { rateCounters, type Database } from '@zorma/db';
import { getRuntime, rateLimitKey, riskWithin, type ApiTokenId, type Risk } from '@zorma/shared';
import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { MINUTE, systemClock, type Clock } from './clock.ts';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    callRateLimiter?: CallRateLimiter;
  }
}

export interface RateDecision {
  allowed: boolean;
  /** Hits counted in the current window, including this one. */
  hits: number;
  /** When the caller may retry; 0 when allowed. */
  retryAfterMs: number;
}

export interface FixedWindow {
  limit: number;
  windowMs: number;
}

/** A counted attempt that can be handed back, e.g. when it turned out to be a success. */
export interface TakenAttempt extends RateDecision {
  /** Removes this attempt's hit from its window again (no-op once the window is over). */
  refund(): Promise<void>;
}

/**
 * Fixed-window counters in `rate_counters` (survive restarts). Bucket names are ASCII, at most
 * 191 characters, and should carry a prefix, e.g. `auth-fail:ip:<ip>`.
 */
export interface DbRateLimiter {
  /** Counts one hit and reports whether the bucket is still within its limit. */
  hit(bucket: string, window: FixedWindow): Promise<RateDecision>;
  /**
   * Like {@link hit}, but the hit can be refunded. For "count before checking": take the slot
   * atomically up front, check the credential only when allowed, refund on success.
   */
  take(bucket: string, window: FixedWindow): Promise<TakenAttempt>;
  /** Reports the bucket state without counting. */
  peek(bucket: string, window: FixedWindow): Promise<RateDecision>;
  /** Clears the current window of a bucket (e.g. after a successful login). */
  reset(bucket: string, window: FixedWindow): Promise<void>;
}

function windowStart(now: Date, windowMs: number): Date {
  return new Date(Math.floor(now.getTime() / windowMs) * windowMs);
}

function decide(hits: number, start: Date, window: FixedWindow, now: Date): RateDecision {
  const allowed = hits <= window.limit;
  return {
    allowed,
    hits,
    retryAfterMs: allowed ? 0 : start.getTime() + window.windowMs - now.getTime(),
  };
}

function checkBucket(bucket: string): void {
  if (bucket.length === 0 || bucket.length > 191 || !/^[\x20-\x7e]+$/.test(bucket)) {
    throw new RangeError('Rate limit bucket must be 1–191 printable ASCII characters');
  }
}

export function createDbRateLimiter(db: Database, options: { now?: Clock } = {}): DbRateLimiter {
  const clock = options.now ?? systemClock;
  const read = async (bucket: string, start: Date) => {
    const [row] = await db
      .select({ hits: rateCounters.hits })
      .from(rateCounters)
      .where(and(eq(rateCounters.bucket, bucket), eq(rateCounters.windowStart, start)));
    return row?.hits ?? 0;
  };
  // One atomic statement increments the counter and reports the value it wrote: on a duplicate
  // key `LAST_INSERT_ID(expr)` makes the driver return the new count as `insertId`; a fresh row
  // (no AUTO_INCREMENT column) reports 0, i.e. this is the first hit. Every one of N concurrent
  // hits therefore sees its own rank, and exactly `limit` of them are allowed.
  const take = async (bucket: string, window: FixedWindow): Promise<TakenAttempt> => {
    checkBucket(bucket);
    const now = clock();
    const start = windowStart(now, window.windowMs);
    const [result] = await db
      .insert(rateCounters)
      .values({ bucket, windowStart: start, hits: 1 })
      .onDuplicateKeyUpdate({ set: { hits: sql`LAST_INSERT_ID(${rateCounters.hits} + 1)` } });
    const written = Number(result.insertId);
    const decision = decide(written > 0 ? written : 1, start, window, now);
    let refunded = false;
    return {
      ...decision,
      async refund() {
        if (refunded) return;
        refunded = true;
        await db
          .update(rateCounters)
          .set({ hits: sql`${rateCounters.hits} - 1` })
          .where(
            and(
              eq(rateCounters.bucket, bucket),
              eq(rateCounters.windowStart, start),
              gt(rateCounters.hits, 0),
            ),
          );
      },
    };
  };
  return {
    async hit(bucket, window) {
      const { refund: _refund, ...decision } = await take(bucket, window);
      return decision;
    },
    take,
    async peek(bucket, window) {
      checkBucket(bucket);
      const now = clock();
      const start = windowStart(now, window.windowMs);
      const hits = await read(bucket, start);
      // A peek is "would one more attempt be allowed?".
      const decision = decide(hits + 1, start, window, now);
      return { ...decision, hits };
    },
    async reset(bucket, window) {
      checkBucket(bucket);
      const start = windowStart(clock(), window.windowMs);
      await db
        .delete(rateCounters)
        .where(and(eq(rateCounters.bucket, bucket), eq(rateCounters.windowStart, start)));
    },
  };
}

/** Deletes counter windows that started before `olderThan`. For a periodic purge job. */
export async function purgeRateCounters(db: Database, olderThan: Date): Promise<number> {
  const [result] = await db.delete(rateCounters).where(lt(rateCounters.windowStart, olderThan));
  return result.affectedRows;
}

// ---------------------------------------------------------------------------------------------
// Failed authentication per IP

/** Failed authentications (bearer token or dashboard login) per client IP. */
export const AUTH_FAILURE_WINDOW: FixedWindow = { limit: 30, windowMs: 15 * MINUTE };
/** Setup-code attempts per client IP. */
export const SETUP_CODE_WINDOW: FixedWindow = { limit: 10, windowMs: 15 * MINUTE };

export interface AuthFailureLimiter {
  /**
   * Records one failed authentication from `ip` after the fact; `allowed: false` once over the
   * limit. For the gateway, whose bearer tokens (256-bit secrets, one hash lookup) are not worth
   * guarding before the check.
   */
  takeAuthFailure(ip: string | null): Promise<RateDecision>;
  /**
   * Counts one password, TOTP or recovery-code attempt from `ip` **before** it is checked, in the
   * same bucket as {@link takeAuthFailure}. Check the credential only when `allowed`; call
   * `refund()` when it was correct, so only failures stay counted. A parallel burst therefore
   * gets at most `limit` checks per window.
   */
  takeAuthAttempt(ip: string | null): Promise<TakenAttempt>;
  /** Records one setup-code attempt from `ip`. */
  takeSetupCodeAttempt(ip: string | null): Promise<RateDecision>;
}

/**
 * Clients without a usable address (no or unparsable `X-Forwarded-For`, e.g. a misconfigured
 * proxy) all share one bucket. Its ceiling is this many times the normal one, so that a single
 * client cannot block everybody else at the normal threshold; a warning is logged because the
 * per-IP limit is then effectively off.
 */
export const UNKNOWN_IP_LIMIT_MULTIPLIER = 10;

/** Key of the shared bucket for clients without a usable address (see `rateLimitKey`). */
const UNKNOWN_IP_KEY = rateLimitKey(null);

/** Minimum time between two "no client IP" warnings. */
const UNKNOWN_IP_WARNING_INTERVAL_MS = 5 * MINUTE;

export interface AuthFailureLimiterLogger {
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface AuthFailureLimiterOptions {
  logger?: AuthFailureLimiterLogger;
  now?: Clock;
}

const defaultLimiterLogger: AuthFailureLimiterLogger = {
  warn: (message, details) => console.warn(message, details ?? ''),
};

export function createAuthFailureLimiter(
  limiter: DbRateLimiter,
  windows: { authFailure?: FixedWindow; setupCode?: FixedWindow } = {},
  options: AuthFailureLimiterOptions = {},
): AuthFailureLimiter {
  const authFailure = windows.authFailure ?? AUTH_FAILURE_WINDOW;
  const setupCode = windows.setupCode ?? SETUP_CODE_WINDOW;
  const logger = options.logger ?? defaultLimiterLogger;
  const clock = options.now ?? systemClock;
  let lastWarningAt = Number.NEGATIVE_INFINITY;

  /**
   * IPv4 addresses count on their own, IPv6 clients per /64 (one subscriber owns the whole
   * prefix and could otherwise rotate addresses). No usable address: the shared bucket.
   */
  function bucketFor(
    prefix: string,
    ip: string | null,
    window: FixedWindow,
  ): [string, FixedWindow] {
    const key = rateLimitKey(ip);
    if (key !== UNKNOWN_IP_KEY) return [`${prefix}:${key}`, window];
    const now = clock().getTime();
    if (now - lastWarningAt >= UNKNOWN_IP_WARNING_INTERVAL_MS) {
      lastWarningAt = now;
      try {
        logger.warn(
          'authentication attempt without a usable client IP; all such clients share one ' +
            'rate-limit bucket. Check that the reverse proxy sets X-Forwarded-For and that ' +
            'TRUSTED_PROXY_HOPS matches.',
          { bucket: prefix },
        );
      } catch {
        // Logging must not break authentication.
      }
    }
    return [
      `${prefix}:${UNKNOWN_IP_KEY}`,
      { limit: window.limit * UNKNOWN_IP_LIMIT_MULTIPLIER, windowMs: window.windowMs },
    ];
  }

  return {
    takeAuthFailure: (ip) => limiter.hit(...bucketFor('auth-fail:ip', ip, authFailure)),
    takeAuthAttempt: (ip) => limiter.take(...bucketFor('auth-fail:ip', ip, authFailure)),
    takeSetupCodeAttempt: (ip) => limiter.hit(...bucketFor('setup-code:ip', ip, setupCode)),
  };
}

// ---------------------------------------------------------------------------------------------
// In-process token bucket per API token

export interface CallRateLimits {
  /** All calls per token per minute. */
  callsPerMinute: number;
  /** `write` and `destructive` calls per token per minute (also count towards the total). */
  writeCallsPerMinute: number;
}

export const DEFAULT_CALL_RATE_LIMITS: CallRateLimits = {
  callsPerMinute: 60,
  writeCallsPerMinute: 10,
};

export interface CallDecision {
  allowed: boolean;
  /** When the caller may retry; 0 when allowed. */
  retryAfterMs: number;
}

export interface CallRateLimiter {
  /** Takes one call for the token; a call above `read` also takes from the write bucket. */
  takeCall(tokenId: ApiTokenId, risk: Risk): CallDecision;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Token buckets per API token: capacity = per-minute limit, refilled continuously. In-process
 * only (v1 runs one replica); state is lost on restart, which only ever loosens limits briefly.
 */
export function createCallRateLimiter(
  limits: CallRateLimits = DEFAULT_CALL_RATE_LIMITS,
  options: { now?: Clock; maxTrackedTokens?: number } = {},
): CallRateLimiter {
  const clock = options.now ?? systemClock;
  const maxTracked = options.maxTrackedTokens ?? 100_000;
  const all = new Map<string, Bucket>();
  const writes = new Map<string, Bucket>();

  const refill = (map: Map<string, Bucket>, key: string, capacity: number, now: number) => {
    const bucket = map.get(key) ?? { tokens: capacity, updatedAt: now };
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(capacity, bucket.tokens + (elapsed * capacity) / MINUTE);
    bucket.updatedAt = now;
    map.set(key, bucket);
    return bucket;
  };
  const waitFor = (bucket: Bucket, capacity: number) =>
    Math.ceil(((1 - bucket.tokens) * MINUTE) / capacity);

  const prune = (now: number) => {
    // Buckets idle for a full minute are full again and carry no state worth keeping.
    for (const map of [all, writes]) {
      for (const [key, b] of map) if (now - b.updatedAt >= MINUTE) map.delete(key);
    }
  };

  return {
    takeCall(tokenId, risk) {
      const now = clock().getTime();
      if (all.size >= maxTracked) prune(now);
      const total = refill(all, tokenId, limits.callsPerMinute, now);
      const isWrite = !riskWithin(risk, 'read');
      const write = isWrite ? refill(writes, tokenId, limits.writeCallsPerMinute, now) : null;
      if (total.tokens < 1) {
        return { allowed: false, retryAfterMs: waitFor(total, limits.callsPerMinute) };
      }
      if (write && write.tokens < 1) {
        return { allowed: false, retryAfterMs: waitFor(write, limits.writeCallsPerMinute) };
      }
      total.tokens -= 1;
      if (write) write.tokens -= 1;
      return { allowed: true, retryAfterMs: 0 };
    },
  };
}

/** Process-wide call limiter with the default limits (stored on the runtime object). */
export function getCallRateLimiter(): CallRateLimiter {
  return (getRuntime().callRateLimiter ??= createCallRateLimiter());
}
