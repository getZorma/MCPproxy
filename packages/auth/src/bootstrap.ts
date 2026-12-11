import { bumpPolicyEpoch, settings, users, type Database } from '@zorma/db';
import { newId, Result, type UserId } from '@zorma/shared';
import { eq } from 'drizzle-orm';
import { addMs, MINUTE, systemClock, type Clock } from './clock.ts';
import { constantTimeEqual, normalizeCrockford, randomCrockford, sha256 } from './crypto.ts';
import { checkPasswordPolicy, hashPassword, type PasswordPolicyViolation } from './password.ts';
import type { AuthFailureLimiter } from './rate-limit.ts';

/**
 * The setup code lives in the `settings` row with this name. Value (JSON):
 * `{ "sha256": "<hex of SHA-256 of the normalised code>", "expiresAt": "<ISO-8601>", "failures": n }`.
 * The row is deleted when the first admin is created, when the code expires or after
 * {@link SETUP_CODE_MAX_FAILURES} wrong attempts.
 */
export const SETUP_CODE_SETTING = 'bootstrap.setup_code';
export const SETUP_CODE_TTL_MS = 30 * MINUTE;
export const SETUP_CODE_MAX_FAILURES = 5;
/** 26 Crockford base32 characters = 130 bits (≥ 128 bits required). */
const SETUP_CODE_CHARS = 26;

interface StoredSetupCode {
  sha256: string;
  expiresAt: string;
  failures: number;
}

function isStoredSetupCode(value: unknown): value is StoredSetupCode {
  const v = value as Partial<StoredSetupCode> | null;
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof v.sha256 === 'string' &&
    typeof v.expiresAt === 'string' &&
    typeof v.failures === 'number'
  );
}

function hashSetupCode(code: string): string {
  return sha256(`zorma.setup-code\0${normalizeCrockford(code)}`).toString('hex');
}

/** True while no admin account exists (regardless of its status). */
export async function isSetupRequired(db: Database): Promise<boolean> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.role, 'admin'))
    .limit(1);
  return rows.length === 0;
}

/**
 * Issues a fresh one-time setup code (replacing any previous one) while no admin exists. The
 * caller prints it to the server log at startup; it is valid for 30 minutes.
 */
export async function issueSetupCode(
  db: Database,
  options: { now?: Clock } = {},
): Promise<Result<{ code: string; expiresAt: Date }, 'admin_exists'>> {
  const now = (options.now ?? systemClock)();
  if (!(await isSetupRequired(db))) return Result.err('admin_exists');
  const raw = randomCrockford(SETUP_CODE_CHARS);
  const expiresAt = addMs(now, SETUP_CODE_TTL_MS);
  const value: StoredSetupCode = {
    sha256: hashSetupCode(raw),
    expiresAt: expiresAt.toISOString(),
    failures: 0,
  };
  await db
    .insert(settings)
    .values({ name: SETUP_CODE_SETTING, value, updatedBy: null })
    .onDuplicateKeyUpdate({ set: { value, updatedBy: null } });
  return Result.ok({ code: raw.match(/.{1,5}/g)!.join('-'), expiresAt });
}

export type CreateFirstAdminError =
  | { kind: 'setup_unavailable' }
  | { kind: 'invalid_code' }
  | { kind: 'rate_limited'; retryAfterMs: number }
  | { kind: 'invalid_username' }
  | { kind: 'username_taken' }
  | { kind: 'weak_password'; violation: PasswordPolicyViolation };

/**
 * Creates the first admin with the one-time setup code. Fails with `setup_unavailable` once an
 * admin exists or the code is expired, used up or never issued. Wrong codes are counted; the
 * fifth one invalidates the code. Username and password rules are checked before the code, so
 * a typo in the password does not cost an attempt. The admin enrolls TOTP at the first login.
 */
export async function createFirstAdmin(
  db: Database,
  code: string,
  username: string,
  password: string,
  options: { now?: Clock; ip?: string | null; limiter?: AuthFailureLimiter } = {},
): Promise<Result<{ userId: UserId }, CreateFirstAdminError>> {
  const clock = options.now ?? systemClock;
  if (options.limiter) {
    const decision = await options.limiter.takeSetupCodeAttempt(options.ip ?? null);
    if (!decision.allowed) {
      return Result.err({ kind: 'rate_limited', retryAfterMs: decision.retryAfterMs });
    }
  }
  const name = username.trim();
  if (name.length === 0 || name.length > 64 || /[\p{Cc}\p{Cf}]/u.test(name)) {
    return Result.err({ kind: 'invalid_username' });
  }
  const policy = checkPasswordPolicy(password, { username: name });
  if (!policy.ok) return Result.err({ kind: 'weak_password', violation: policy.error });
  const passwordHash = await hashPassword(password);

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.name, SETUP_CODE_SETTING))
      .for('update');
    const unavailable = Result.err({ kind: 'setup_unavailable' } as const);
    if (!row || !isStoredSetupCode(row.value)) return unavailable;
    const stored = row.value;
    const removeCode = () => tx.delete(settings).where(eq(settings.name, SETUP_CODE_SETTING));

    if (!(await isSetupRequired(tx))) {
      await removeCode();
      return unavailable;
    }
    if (
      Date.parse(stored.expiresAt) <= clock().getTime() ||
      stored.failures >= SETUP_CODE_MAX_FAILURES
    ) {
      await removeCode();
      return unavailable;
    }
    const matches = constantTimeEqual(
      Buffer.from(hashSetupCode(code), 'hex'),
      Buffer.from(stored.sha256, 'hex'),
    );
    if (!matches) {
      const failures = stored.failures + 1;
      if (failures >= SETUP_CODE_MAX_FAILURES) await removeCode();
      else {
        await tx
          .update(settings)
          .set({ value: { ...stored, failures } })
          .where(eq(settings.name, SETUP_CODE_SETTING));
      }
      return Result.err({ kind: 'invalid_code' } as const);
    }

    const taken = await tx.select({ id: users.id }).from(users).where(eq(users.username, name));
    if (taken.length > 0) return Result.err({ kind: 'username_taken' } as const);

    const userId = newId<UserId>();
    await tx.insert(users).values({
      id: userId,
      username: name,
      passwordHash,
      kind: 'human',
      role: 'admin',
      status: 'active',
      createdAt: clock(),
    });
    await removeCode();
    await bumpPolicyEpoch(tx);
    return Result.ok({ userId });
  });
}
