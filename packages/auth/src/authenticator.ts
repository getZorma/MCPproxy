import { apiTokens, gatewayMeta, users, type Database } from '@zorma/db';
import {
  getRuntime,
  isRisk,
  isUuid,
  type ApiTokenId,
  type InstanceId,
  type Risk,
} from '@zorma/shared';
import { and, eq, lt, isNull, or, sql } from 'drizzle-orm';
import { MINUTE, systemClock, type Clock } from './clock.ts';
import { constantTimeEqual, sha256 } from './crypto.ts';
import type { Authenticator, AuthenticateContext, AuthFailure, Principal } from './principal.ts';
import { hashTokenSecret, parseToken } from './token-format.ts';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    tokenUsage?: TokenUsageTracker;
  }
}

/** Compared against when the public id is unknown, so that path does the same work. */
const DUMMY_SECRET_HASH = sha256('zorma.dummy-token-secret');

export interface DbAuthenticatorOptions {
  now?: Clock;
  /** Where successful authentications are recorded; defaults to the process-wide tracker. */
  usage?: TokenUsageTracker;
}

type AuthResult = { ok: true; principal: Principal } | { ok: false; error: AuthFailure };

const FAILURE: AuthResult = { ok: false, error: 'invalid_token' };

function parseInstanceList(value: unknown): InstanceId[] | null {
  const list: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(list) || list.length === 0) return null;
  const ids = list.filter(isUuid) as string[] as InstanceId[];
  // Never widen an allow-list because of an unexpected value: an unparseable entry would
  // otherwise drop out and a list could shrink to "no allow-list".
  if (ids.length !== list.length) throw new Error('Unexpected token instance id format');
  return ids.sort();
}

/**
 * DB-backed {@link Authenticator}. One query by `public_id` reads the token, its owner, its
 * instance allow-list and `gateway_meta.policy_epoch` (autocommit, so a revocation is effective on
 * the next request). Every failure is `invalid_token`.
 */
export function createDbAuthenticator(
  db: Database,
  options: DbAuthenticatorOptions = {},
): Authenticator {
  const clock = options.now ?? systemClock;
  return {
    async authenticate(bearerToken: string, ctx: AuthenticateContext): Promise<AuthResult> {
      const parsed = parseToken(bearerToken);
      if (!parsed) return FAILURE;
      const presented = hashTokenSecret(parsed.secret);

      const [row] = await db
        .select({
          id: apiTokens.id,
          userId: apiTokens.userId,
          secretSha256: apiTokens.secretSha256,
          maxRisk: apiTokens.maxRisk,
          expiresAt: apiTokens.expiresAt,
          revokedAt: apiTokens.revokedAt,
          username: users.username,
          role: users.role,
          status: users.status,
          policyEpoch: gatewayMeta.policyEpoch,
          instanceIds: sql<unknown>`(SELECT JSON_ARRAYAGG(BIN_TO_UUID(ati.instance_id)) FROM api_token_instances ati WHERE ati.token_id = ${apiTokens.id})`,
        })
        .from(apiTokens)
        .innerJoin(users, eq(users.id, apiTokens.userId))
        .innerJoin(gatewayMeta, eq(gatewayMeta.id, 1))
        .where(and(eq(apiTokens.publicId, parsed.publicId), eq(apiTokens.kind, 'pat')))
        .limit(1);

      const matches = constantTimeEqual(presented, row?.secretSha256 ?? DUMMY_SECRET_HASH);
      if (!row || !matches) return FAILURE;

      const now = clock();
      if (row.revokedAt) return FAILURE;
      if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return FAILURE;
      if (row.status !== 'active') return FAILURE;

      const principal: Principal = {
        userId: row.userId,
        username: row.username,
        role: row.role,
        tokenId: row.id,
        tokenMaxRisk: row.maxRisk && isRisk(row.maxRisk) ? (row.maxRisk as Risk) : null,
        tokenInstanceIds: parseInstanceList(row.instanceIds),
        policyEpoch: Number(row.policyEpoch),
      };
      (options.usage ?? getTokenUsageTracker()).record(row.id, now, ctx.ip);
      return { ok: true, principal };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Last-used tracking

export interface TokenUsageTracker {
  record(tokenId: ApiTokenId, at: Date, ip: string | null): void;
  /**
   * Writes pending usage to `api_tokens.last_used_at/last_used_ip`: at most one write per token
   * per `minIntervalMs` (default one minute). Returns the number of tokens written.
   */
  flush(db: Database, options?: { now?: Clock; minIntervalMs?: number }): Promise<number>;
  /** Number of tokens with unwritten usage (for tests and metrics). */
  readonly pendingCount: number;
}

/** Bound on remembered tokens so a flood of distinct valid tokens cannot grow memory unbounded. */
const MAX_TRACKED_TOKENS = 50_000;

export function createTokenUsageTracker(): TokenUsageTracker {
  const pending = new Map<ApiTokenId, { at: Date; ip: string | null }>();
  const lastWritten = new Map<ApiTokenId, number>();
  return {
    record(tokenId, at, ip) {
      if (!pending.has(tokenId) && pending.size >= MAX_TRACKED_TOKENS) return;
      pending.set(tokenId, { at, ip: ip ? ip.slice(0, 45) : null });
    },
    get pendingCount() {
      return pending.size;
    },
    async flush(db, options = {}) {
      const now = (options.now ?? systemClock)().getTime();
      const minInterval = options.minIntervalMs ?? MINUTE;
      let written = 0;
      for (const [tokenId, usage] of [...pending]) {
        const last = lastWritten.get(tokenId);
        if (last !== undefined && now - last < minInterval) continue;
        pending.delete(tokenId);
        try {
          await db
            .update(apiTokens)
            .set({ lastUsedAt: usage.at, lastUsedIp: usage.ip })
            .where(
              and(
                eq(apiTokens.id, tokenId),
                or(isNull(apiTokens.lastUsedAt), lt(apiTokens.lastUsedAt, usage.at)),
              ),
            );
        } catch (error) {
          // Keep the entry for the next run unless a newer one arrived meanwhile.
          if (!pending.has(tokenId)) pending.set(tokenId, usage);
          throw error;
        }
        lastWritten.set(tokenId, now);
        written++;
      }
      for (const [tokenId, at] of lastWritten) {
        if (now - at >= minInterval && !pending.has(tokenId)) lastWritten.delete(tokenId);
      }
      return written;
    },
  };
}

/** Process-wide tracker on the runtime object, shared by authenticators and the flush job. */
export function getTokenUsageTracker(): TokenUsageTracker {
  return (getRuntime().tokenUsage ??= createTokenUsageTracker());
}

/** Flushes the process-wide token usage tracker; call from the `tokens.flush-last-used` job. */
export function flushTokenUsage(
  db: Database,
  options?: { now?: Clock; minIntervalMs?: number },
): Promise<number> {
  return getTokenUsageTracker().flush(db, options);
}
