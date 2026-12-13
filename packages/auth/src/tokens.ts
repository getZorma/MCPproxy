import { apiTokenInstances, apiTokens, bumpPolicyEpoch, instances, type Database } from '@zorma/db';
import {
  newId,
  Result,
  type ApiTokenId,
  type InstanceId,
  type Risk,
  type UserId,
} from '@zorma/shared';
import { and, asc, eq, gt, inArray, isNull, or, type SQL } from 'drizzle-orm';
import { addMs, DAY, systemClock, type Clock } from './clock.ts';
import { generateToken } from './token-format.ts';

/** Token lifetime limits; read from the settings service by the caller. */
export interface TokenExpirySettings {
  /** Lifetime when the user does not choose an expiry. */
  defaultLifetimeDays: number;
  /**
   * Longest lifetime a user may choose. Personal tokens never live forever; only an administrator
   * may give a service account a token without expiry, when the settings allow it.
   */
  maxLifetimeDays: number;
}

export const DEFAULT_TOKEN_EXPIRY_SETTINGS: TokenExpirySettings = {
  defaultLifetimeDays: 90,
  maxLifetimeDays: 365,
};

export const TOKEN_NAME_MAX_LENGTH = 128;

export type TokenExpiryError = 'expiry_in_past' | 'expiry_too_far';

/**
 * Resolves the expiry of a new token: `undefined` → default lifetime; otherwise the requested
 * date, which must lie in the future and within the maximum lifetime (plus one minute of slack
 * for clock differences between the browser and the server).
 */
export function resolveTokenExpiry(
  requested: Date | undefined,
  settings: TokenExpirySettings = DEFAULT_TOKEN_EXPIRY_SETTINGS,
  now: Date = new Date(),
): Result<Date, TokenExpiryError> {
  const max = addMs(now, settings.maxLifetimeDays * DAY + 60_000);
  if (requested === undefined) {
    const lifetime = Math.min(settings.defaultLifetimeDays, settings.maxLifetimeDays);
    return Result.ok(addMs(now, lifetime * DAY));
  }
  if (Number.isNaN(requested.getTime()) || requested.getTime() <= now.getTime()) {
    return Result.err('expiry_in_past');
  }
  if (requested.getTime() > max.getTime()) return Result.err('expiry_too_far');
  return Result.ok(requested);
}

/** Latest expiry the dashboard date picker should offer. */
export function maxTokenExpiry(
  settings: TokenExpirySettings = DEFAULT_TOKEN_EXPIRY_SETTINGS,
  now: Date = new Date(),
): Date {
  return addMs(now, settings.maxLifetimeDays * DAY);
}

export interface CreateTokenInput {
  name: string;
  /**
   * `undefined` → default lifetime from the settings; `null` → never expires, only with
   * `allowNoExpiry` (service accounts, when the settings allow it).
   */
  expiresAt?: Date | null;
  /** Per-token risk cap; `null`/`undefined` = no cap beyond the grants. */
  maxRisk?: Risk | null;
  /**
   * Instance allow-list; `null`/`undefined` = every instance the user owns or has grants for.
   * Each entry must be a live instance that is admin-managed or owned by the token's user; a
   * user-owned instance of anybody else is `unknown_instance`, like an id that does not exist.
   */
  instanceIds?: readonly InstanceId[] | null;
}

/**
 * The instances a token of `userId` can ever be limited to: admin-managed ones and the user's
 * own. Other people's user-owned instances are out of reach for every token but their owner's.
 */
function reachableBy(userId: UserId): SQL {
  return or(isNull(instances.ownerUserId), eq(instances.ownerUserId, userId))!;
}

export interface TokenServiceOptions {
  settings?: TokenExpirySettings;
  now?: Clock;
}

/**
 * Whether minting a token with this risk cap needs a fresh re-authentication. A token that is
 * not capped below destructive can use destructive tools whenever its owner holds such a grant,
 * today or later, so minting one (new or by rotation) is a sensitive step. A cap at read or
 * write is not.
 */
export function tokenNeedsReauth(maxRisk: Risk | null | undefined): boolean {
  return maxRisk === null || maxRisk === undefined || maxRisk === 'destructive';
}

/** Options of the operations that mint a token. */
export interface TokenMintOptions extends TokenServiceOptions {
  /**
   * Password and second factor were confirmed within the last five minutes (`isReauthFresh`).
   * Required for a token that can use destructive tools ({@link tokenNeedsReauth}); without it
   * the operation answers `reauth_required` and changes nothing.
   */
  reauthenticated: boolean;
  /**
   * Accept `expiresAt: null` (a token that never expires). The caller decides: only for service
   * accounts, and only when `token.service_account_no_expiry` is on.
   */
  allowNoExpiry?: boolean;
}

export type CreateTokenError =
  | TokenExpiryError
  | 'expiry_required'
  | 'invalid_name'
  | 'empty_instance_list'
  | 'unknown_instance'
  | 'reauth_required';

export interface CreatedToken {
  id: ApiTokenId;
  publicId: string;
  /** Full token; returned exactly once and never stored. */
  plaintext: string;
  /** `null`: never expires (service-account tokens only). */
  expiresAt: Date | null;
}

export type TokenStatus = 'active' | 'expired' | 'revoked';

export interface TokenInfo {
  id: ApiTokenId;
  userId: UserId;
  name: string | null;
  publicId: string;
  maxRisk: Risk | null;
  /** `null` = no allow-list. */
  instanceIds: InstanceId[] | null;
  /**
   * Entries of the allow-list left out of `instanceIds` because the viewer may not know them: the
   * token owner's own (user-owned) instances when somebody else lists the tokens. Absent or 0
   * when nothing is hidden. A token whose list is entirely hidden has `instanceIds: []`, never
   * `null`: it is still limited.
   */
  hiddenInstanceCount?: number;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  lastUsedIp: string | null;
  createdAt: Date;
  status: TokenStatus;
}

function tokenStatus(
  row: { revokedAt: Date | null; expiresAt: Date | null },
  now: Date,
): TokenStatus {
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

/**
 * Creates a personal access token and returns the plaintext once. Only the public id and the
 * SHA-256 of the secret are stored. Runs in a (nested) transaction on `db`. A token without a
 * cap below destructive needs `reauthenticated`.
 */
export async function createToken(
  db: Database,
  userId: UserId,
  input: CreateTokenInput,
  options: TokenMintOptions,
): Promise<Result<CreatedToken, CreateTokenError>> {
  const now = (options.now ?? systemClock)();
  const name = input.name.trim();
  if (name.length === 0 || name.length > TOKEN_NAME_MAX_LENGTH) return Result.err('invalid_name');
  let expiry: Result<Date | null, TokenExpiryError | 'expiry_required'>;
  if (input.expiresAt === null) {
    expiry = options.allowNoExpiry ? Result.ok(null) : Result.err('expiry_required');
  } else {
    expiry = resolveTokenExpiry(input.expiresAt, options.settings, now);
  }
  if (!expiry.ok) return expiry;

  const instanceIds = input.instanceIds == null ? null : [...new Set(input.instanceIds)];
  if (instanceIds && instanceIds.length === 0) return Result.err('empty_instance_list');
  if (tokenNeedsReauth(input.maxRisk) && !options.reauthenticated) {
    return Result.err('reauth_required');
  }

  return db.transaction(async (tx) => {
    if (instanceIds) {
      const found = await tx
        .select({ id: instances.id })
        .from(instances)
        .where(
          and(inArray(instances.id, instanceIds), isNull(instances.deletedAt), reachableBy(userId)),
        );
      if (found.length !== instanceIds.length) return Result.err('unknown_instance' as const);
    }
    return Result.ok(
      await insertToken(tx, userId, {
        name,
        maxRisk: input.maxRisk ?? null,
        instanceIds,
        expiresAt: expiry.value,
        createdAt: now,
      }),
    );
  });
}

/** Stores a new token with exactly these properties (already validated by the caller). */
async function insertToken(
  tx: Database,
  userId: UserId,
  values: {
    name: string;
    maxRisk: Risk | null;
    instanceIds: readonly InstanceId[] | null;
    expiresAt: Date | null;
    createdAt: Date;
  },
): Promise<CreatedToken> {
  const id = newId<ApiTokenId>();
  const token = generateToken();
  await tx.insert(apiTokens).values({
    id,
    userId,
    kind: 'pat',
    name: values.name,
    publicId: token.publicId,
    secretSha256: token.secretSha256,
    maxRisk: values.maxRisk,
    expiresAt: values.expiresAt,
    createdAt: values.createdAt,
  });
  if (values.instanceIds) {
    await tx
      .insert(apiTokenInstances)
      .values(values.instanceIds.map((instanceId) => ({ tokenId: id, instanceId })));
  }
  return { id, publicId: token.publicId, plaintext: token.plaintext, expiresAt: values.expiresAt };
}

/**
 * Lists a user's personal access tokens (never the hash). Revoked tokens only on request.
 * `hideOwnedInstances` is for a viewer who is not the user (an administrator): allow-list entries
 * that are the user's own instances are counted in `hiddenInstanceCount` instead of being named.
 */
export async function listTokens(
  db: Database,
  userId: UserId,
  options: { includeRevoked?: boolean; now?: Clock; hideOwnedInstances?: boolean } = {},
): Promise<TokenInfo[]> {
  const now = (options.now ?? systemClock)();
  const rows = await db
    .select({
      id: apiTokens.id,
      userId: apiTokens.userId,
      name: apiTokens.name,
      publicId: apiTokens.publicId,
      maxRisk: apiTokens.maxRisk,
      expiresAt: apiTokens.expiresAt,
      revokedAt: apiTokens.revokedAt,
      lastUsedAt: apiTokens.lastUsedAt,
      lastUsedIp: apiTokens.lastUsedIp,
      createdAt: apiTokens.createdAt,
    })
    .from(apiTokens)
    .where(
      and(
        eq(apiTokens.userId, userId),
        eq(apiTokens.kind, 'pat'),
        options.includeRevoked ? undefined : isNull(apiTokens.revokedAt),
      ),
    )
    .orderBy(asc(apiTokens.createdAt), asc(apiTokens.id));
  if (rows.length === 0) return [];

  const links = await db
    .select({
      tokenId: apiTokenInstances.tokenId,
      instanceId: apiTokenInstances.instanceId,
      ownerUserId: instances.ownerUserId,
    })
    .from(apiTokenInstances)
    .innerJoin(instances, eq(instances.id, apiTokenInstances.instanceId))
    .where(
      inArray(
        apiTokenInstances.tokenId,
        rows.map((r) => r.id),
      ),
    );
  const byToken = new Map<string, { visible: InstanceId[]; hidden: number }>();
  for (const link of links) {
    const entry = byToken.get(link.tokenId) ?? { visible: [], hidden: 0 };
    if (options.hideOwnedInstances && link.ownerUserId !== null) entry.hidden++;
    else entry.visible.push(link.instanceId);
    byToken.set(link.tokenId, entry);
  }
  return rows.map((row) => {
    const entry = byToken.get(row.id);
    return {
      ...row,
      instanceIds: entry ? entry.visible.sort() : null,
      ...(entry && entry.hidden > 0 ? { hiddenInstanceCount: entry.hidden } : {}),
      status: tokenStatus(row, now),
    };
  });
}

/**
 * Revokes a token. With `ownerId`, only a token of that user is revoked (self-service).
 * Returns false if no active token matched. Bumps the policy epoch.
 */
export async function revokeToken(
  db: Database,
  tokenId: ApiTokenId,
  options: { ownerId?: UserId; now?: Clock } = {},
): Promise<boolean> {
  const now = (options.now ?? systemClock)();
  return db.transaction(async (tx) => {
    const [result] = await tx
      .update(apiTokens)
      .set({ revokedAt: now })
      .where(
        and(
          eq(apiTokens.id, tokenId),
          isNull(apiTokens.revokedAt),
          options.ownerId ? eq(apiTokens.userId, options.ownerId) : undefined,
        ),
      );
    if (result.affectedRows === 0) return false;
    await bumpPolicyEpoch(tx);
    return true;
  });
}

/** Revokes every active token of a user (e.g. when disabling the account). Returns the count. */
export async function revokeAllTokensForUser(
  db: Database,
  userId: UserId,
  options: { now?: Clock } = {},
): Promise<number> {
  const now = (options.now ?? systemClock)();
  return db.transaction(async (tx) => {
    const [result] = await tx
      .update(apiTokens)
      .set({ revokedAt: now })
      .where(and(eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)));
    if (result.affectedRows > 0) await bumpPolicyEpoch(tx);
    return result.affectedRows;
  });
}

export type RotateTokenError = 'not_found' | 'no_instances_left' | 'reauth_required';

/**
 * Replaces an active token with a new secret and revokes the old one in the same transaction.
 * Everything else is kept: name, risk cap, instance allow-list **and expiry** — rotation never
 * extends a token's life (whatever the lifetime settings say now). Revoked and expired tokens are
 * `not_found` (rotation must not revive a token), and a token that can use destructive tools
 * needs `reauthenticated`, like creating one.
 */
export async function rotateToken(
  db: Database,
  tokenId: ApiTokenId,
  options: Omit<TokenMintOptions, 'settings'> & { ownerId?: UserId },
): Promise<Result<CreatedToken, RotateTokenError>> {
  const now = (options.now ?? systemClock)();

  return db.transaction(async (tx) => {
    const [old] = await tx
      .select({
        userId: apiTokens.userId,
        name: apiTokens.name,
        maxRisk: apiTokens.maxRisk,
        expiresAt: apiTokens.expiresAt,
      })
      .from(apiTokens)
      .where(
        and(
          eq(apiTokens.id, tokenId),
          eq(apiTokens.kind, 'pat'),
          isNull(apiTokens.revokedAt),
          or(isNull(apiTokens.expiresAt), gt(apiTokens.expiresAt, now)),
          options.ownerId ? eq(apiTokens.userId, options.ownerId) : undefined,
        ),
      )
      .for('update');
    if (!old) return Result.err('not_found' as const);
    if (tokenNeedsReauth(old.maxRisk) && !options.reauthenticated) {
      return Result.err('reauth_required' as const);
    }

    const links = await tx
      .select({
        instanceId: apiTokenInstances.instanceId,
        deletedAt: instances.deletedAt,
        ownerUserId: instances.ownerUserId,
      })
      .from(apiTokenInstances)
      .innerJoin(instances, eq(instances.id, apiTokenInstances.instanceId))
      .where(eq(apiTokenInstances.tokenId, tokenId));
    const hadAllowList = links.length > 0;
    const live = links
      .filter(
        (l) => l.deletedAt === null && (l.ownerUserId === null || l.ownerUserId === old.userId),
      )
      .map((l) => l.instanceId);
    // An allow-list whose instances were all deleted must not widen into "every instance".
    if (hadAllowList && live.length === 0) return Result.err('no_instances_left' as const);

    const created = await insertToken(tx, old.userId, {
      name: old.name ?? 'token',
      maxRisk: old.maxRisk,
      instanceIds: hadAllowList ? live.sort() : null,
      expiresAt: old.expiresAt,
      createdAt: now,
    });
    await tx.update(apiTokens).set({ revokedAt: now }).where(eq(apiTokens.id, tokenId));
    await bumpPolicyEpoch(tx);
    return Result.ok(created);
  });
}
