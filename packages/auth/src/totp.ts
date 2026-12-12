import { encodeBase32NoPadding } from '@oslojs/encoding';
import { createTOTPKeyURI, verifyHOTP } from '@oslojs/otp';
import { randomBytes } from 'node:crypto';
import { bumpPolicyEpoch, userRecoveryCodes, userTotp, type Database } from '@zorma/db';
import { newId, Result, type RecoveryCodeId, type UserId } from '@zorma/shared';
import { and, count, eq, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { systemClock, type Clock } from './clock.ts';
import { normalizeCrockford, randomCrockford, sha256 } from './crypto.ts';
import type { SecretBox } from './secret-box.ts';
import { revokeAllSessionsForUser } from './sessions.ts';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Accepted clock drift in steps on either side of the current one. */
export const TOTP_WINDOW_STEPS = 1;
const TOTP_SECRET_BYTES = 20; // 160 bits, the RFC 4226 recommendation for HMAC-SHA1

export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_CHARS = 16; // 80 bits of Crockford base32

export interface TotpDeps {
  secretBox: SecretBox;
  now?: Clock;
}

/** AAD of a sealed TOTP seed: binds the ciphertext to its user. */
export function totpSecretAad(userId: UserId): string {
  return `totp:${userId}`;
}

function currentStep(now: Date): number {
  return Math.floor(now.getTime() / (TOTP_PERIOD_SECONDS * 1000));
}

/**
 * Matches `code` against the steps around `now`. Every candidate step is checked (no early exit)
 * so timing does not reveal which step matched. Returns the matched step or `null`.
 */
export function matchTotpStep(key: Uint8Array, code: string, now: Date): number | null {
  const normalized = code.replace(/\s/g, '');
  if (!/^\d+$/.test(normalized) || normalized.length !== TOTP_DIGITS) return null;
  const step = currentStep(now);
  let matched: number | null = null;
  for (let s = step - TOTP_WINDOW_STEPS; s <= step + TOTP_WINDOW_STEPS; s++) {
    if (verifyHOTP(key, BigInt(s), TOTP_DIGITS, normalized) && matched === null) matched = s;
  }
  return matched;
}

/**
 * Records `step` as used. Fails (returns false) if this step or a later one was already used,
 * so every code is accepted at most once even within its validity window. A single conditional
 * `UPDATE` of `user_totp.last_used_step` makes concurrent submissions of the same code race-free
 * (the row lock serialises them; the second one no longer matches the condition).
 */
async function consumeStep(db: Database, userId: UserId, step: number): Promise<boolean> {
  const [result] = await db
    .update(userTotp)
    .set({ lastUsedStep: step })
    .where(
      and(
        eq(userTotp.userId, userId),
        or(isNull(userTotp.lastUsedStep), lt(userTotp.lastUsedStep, step)),
      ),
    );
  return result.affectedRows === 1;
}

async function loadSecret(
  db: Database,
  secretBox: SecretBox,
  userId: UserId,
  confirmed: boolean,
  lock = false,
): Promise<Buffer | null> {
  const query = db
    .select({ ciphertext: userTotp.secretCiphertext, keyId: userTotp.secretKeyId })
    .from(userTotp)
    .where(
      and(
        eq(userTotp.userId, userId),
        confirmed ? isNotNull(userTotp.confirmedAt) : isNull(userTotp.confirmedAt),
      ),
    )
    .limit(1);
  const [row] = lock ? await query.for('update') : await query;
  if (!row) return null;
  return secretBox.open({ keyId: row.keyId, ciphertext: row.ciphertext }, totpSecretAad(userId));
}

export async function hasConfirmedTotp(db: Database, userId: UserId): Promise<boolean> {
  const rows = await db
    .select({ userId: userTotp.userId })
    .from(userTotp)
    .where(and(eq(userTotp.userId, userId), isNotNull(userTotp.confirmedAt)))
    .limit(1);
  return rows.length > 0;
}

export interface TotpEnrollment {
  /** `otpauth://` URI for the QR code. */
  uri: string;
  /** Base32 secret for manual entry. */
  secret: string;
}

/**
 * Starts TOTP enrollment: a new secret is encrypted with the SecretBox (AAD `totp:<userId>`) and
 * stored unconfirmed. While an unconfirmed secret exists it is returned again instead, so showing
 * the enrollment page twice (a reload, a cross-site navigation) does not invalidate a QR code the
 * user has just scanned; only `restart` (an explicit "start over") replaces it. Fails if the user
 * already has a confirmed TOTP; an admin must reset it first.
 */
export async function beginTotpEnrollment(
  db: Database,
  userId: UserId,
  label: { issuer: string; accountName: string },
  deps: TotpDeps,
  options: { restart?: boolean } = {},
): Promise<Result<TotpEnrollment, 'already_enrolled'>> {
  const enrollment = (key: Uint8Array): TotpEnrollment => ({
    uri: createTOTPKeyURI(label.issuer, label.accountName, key, TOTP_PERIOD_SECONDS, TOTP_DIGITS),
    secret: encodeBase32NoPadding(key),
  });
  if (!options.restart) {
    const pending = await loadPendingSecret(db, deps.secretBox, userId);
    if (pending === 'confirmed') return Result.err('already_enrolled');
    if (pending) return Result.ok(enrollment(pending));
  }
  const key = randomBytes(TOTP_SECRET_BYTES);
  const sealed = await deps.secretBox.seal(key, totpSecretAad(userId));
  const now = (deps.now ?? systemClock)();
  const replaced = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ confirmedAt: userTotp.confirmedAt })
      .from(userTotp)
      .where(eq(userTotp.userId, userId))
      .for('update');
    if (existing?.confirmedAt) return false;
    const values = {
      secretCiphertext: sealed.ciphertext,
      secretKeyId: sealed.keyId,
      createdAt: now,
    };
    if (existing) {
      await tx
        .update(userTotp)
        .set(values)
        .where(and(eq(userTotp.userId, userId), isNull(userTotp.confirmedAt)));
    } else {
      await tx.insert(userTotp).values({ userId, confirmedAt: null, ...values });
    }
    return true;
  });
  if (!replaced) return Result.err('already_enrolled');
  return Result.ok(enrollment(key));
}

/**
 * The user's unconfirmed secret, `'confirmed'` when TOTP is already set up, or `null` when there
 * is none (or it can no longer be decrypted, e.g. after a master key change).
 */
async function loadPendingSecret(
  db: Database,
  secretBox: SecretBox,
  userId: UserId,
): Promise<Buffer | 'confirmed' | null> {
  const [row] = await db
    .select({
      confirmedAt: userTotp.confirmedAt,
      ciphertext: userTotp.secretCiphertext,
      keyId: userTotp.secretKeyId,
    })
    .from(userTotp)
    .where(eq(userTotp.userId, userId))
    .limit(1);
  if (!row) return null;
  if (row.confirmedAt) return 'confirmed';
  try {
    return await secretBox.open(
      { keyId: row.keyId, ciphertext: row.ciphertext },
      totpSecretAad(userId),
    );
  } catch {
    return null;
  }
}

/**
 * Confirms enrollment with a code from the authenticator app and issues the recovery codes
 * (returned once, stored hashed).
 */
export async function confirmTotpEnrollment(
  db: Database,
  userId: UserId,
  code: string,
  deps: TotpDeps,
): Promise<Result<{ recoveryCodes: string[] }, 'not_enrolling' | 'invalid_code'>> {
  const now = (deps.now ?? systemClock)();
  return db.transaction(async (tx) => {
    const key = await loadSecret(tx, deps.secretBox, userId, false, true);
    if (!key) return Result.err('not_enrolling' as const);
    const step = matchTotpStep(key, code, now);
    if (step === null || !(await consumeStep(tx, userId, step))) {
      return Result.err('invalid_code' as const);
    }
    const [result] = await tx
      .update(userTotp)
      .set({ confirmedAt: now })
      .where(and(eq(userTotp.userId, userId), isNull(userTotp.confirmedAt)));
    if (result.affectedRows !== 1) return Result.err('not_enrolling' as const);
    const recoveryCodes = await regenerateRecoveryCodes(tx, userId, { now: deps.now });
    return Result.ok({ recoveryCodes });
  });
}

/** Verifies a TOTP code of a confirmed enrollment (±1 step, each code usable once). */
export async function verifyTotpCode(
  db: Database,
  userId: UserId,
  code: string,
  deps: TotpDeps,
): Promise<boolean> {
  const now = (deps.now ?? systemClock)();
  const key = await loadSecret(db, deps.secretBox, userId, true);
  if (!key) return false;
  const step = matchTotpStep(key, code, now);
  if (step === null) return false;
  return consumeStep(db, userId, step);
}

// ---------------------------------------------------------------------------------------------
// Recovery codes

function hashRecoveryCode(userId: UserId, normalized: string): string {
  return `sha256:${sha256(`zorma.recovery-code\0${userId}\0${normalized}`).toString('hex')}`;
}

function formatRecoveryCode(raw: string): string {
  return raw.match(/.{4}/g)!.join('-');
}

/** True if the input looks like a recovery code rather than a TOTP code. */
export function looksLikeRecoveryCode(input: string): boolean {
  return normalizeCrockford(input).length === RECOVERY_CODE_CHARS;
}

/**
 * Replaces all recovery codes of a user with {@link RECOVERY_CODE_COUNT} new single-use codes
 * (format `XXXX-XXXX-XXXX-XXXX`, 80 bits each). Only salted SHA-256 hashes are stored; the
 * entropy of the codes makes a slow hash unnecessary.
 */
export async function regenerateRecoveryCodes(
  db: Database,
  userId: UserId,
  options: { now?: Clock } = {},
): Promise<string[]> {
  const now = (options.now ?? systemClock)();
  const raw = Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    randomCrockford(RECOVERY_CODE_CHARS),
  );
  await db.transaction(async (tx) => {
    await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await tx.insert(userRecoveryCodes).values(
      raw.map((code) => ({
        id: newId<RecoveryCodeId>(),
        userId,
        codeHash: hashRecoveryCode(userId, code),
        createdAt: now,
      })),
    );
  });
  return raw.map(formatRecoveryCode);
}

/** Uses up one recovery code. Returns false for unknown or already used codes. */
export async function consumeRecoveryCode(
  db: Database,
  userId: UserId,
  code: string,
  options: { now?: Clock } = {},
): Promise<boolean> {
  const normalized = normalizeCrockford(code);
  if (normalized.length !== RECOVERY_CODE_CHARS) return false;
  const now = (options.now ?? systemClock)();
  const [result] = await db
    .update(userRecoveryCodes)
    .set({ usedAt: now })
    .where(
      and(
        eq(userRecoveryCodes.userId, userId),
        eq(userRecoveryCodes.codeHash, hashRecoveryCode(userId, normalized)),
        isNull(userRecoveryCodes.usedAt),
      ),
    );
  return result.affectedRows === 1;
}

export async function countUnusedRecoveryCodes(db: Database, userId: UserId): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(userRecoveryCodes)
    .where(and(eq(userRecoveryCodes.userId, userId), isNull(userRecoveryCodes.usedAt)));
  return row?.n ?? 0;
}

/**
 * Admin reset: deletes the TOTP secret and all recovery codes, revokes the user's sessions and
 * bumps the policy epoch, in one (nested) transaction on `db`. Pass the caller's transaction to
 * commit the reset together with its audit row. The user must enroll again at the next login.
 */
export async function resetTotp(db: Database, userId: UserId): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(userTotp).where(eq(userTotp.userId, userId));
    await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
    await revokeAllSessionsForUser(tx, userId);
    await bumpPolicyEpoch(tx);
  });
}
