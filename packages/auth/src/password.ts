import { hash, parseOptions, verify, type Options } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';
import { getRuntime, Result } from '@zorma/shared';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    argon2Slots?: Semaphore;
  }
}

/** A counting semaphore: at most `limit` tasks run at once, the rest wait in FIFO order. */
export class Semaphore {
  readonly limit: number;
  #active = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be ≥ 1');
    this.limit = limit;
  }

  get active(): number {
    return this.#active;
  }

  get waiting(): number {
    return this.#waiting.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#active >= this.limit) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    } else {
      this.#active++;
    }
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      // The slot passes straight to the next waiter; `active` stays the same.
      if (next) next();
      else this.#active--;
    }
  }
}

/**
 * Argon2 hashes and verifications running at once in this process. Each one occupies a libuv
 * threadpool thread (shared with file system, DNS and crypto work) for tens of milliseconds and
 * 19 MiB of memory, so a burst of login attempts must queue instead of starving the pool: at most
 * half of the threadpool (`UV_THREADPOOL_SIZE`, default 4), at least one.
 */
export const ARGON2_MAX_CONCURRENCY = Math.max(
  1,
  Math.floor((Number(process.env.UV_THREADPOOL_SIZE) || 4) / 2),
);

/** The process-wide Argon2 semaphore (on the runtime object, like every process singleton). */
export function argon2Slots(): Semaphore {
  return (getRuntime().argon2Slots ??= new Semaphore(ARGON2_MAX_CONCURRENCY));
}

/**
 * Argon2id parameters from the OWASP Password Storage Cheat Sheet (m = 19 MiB, t = 2, p = 1).
 * Hashes created with other parameters are flagged for rehashing on the next successful login.
 */
export const PASSWORD_HASH_PARAMS = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} as const;

const ARGON2ID = 2; // Algorithm.Argon2id (a const enum, not importable under isolatedModules)
const ARGON2_V13 = 1; // Version.V0x13

const HASH_OPTIONS: Options = { ...PASSWORD_HASH_PARAMS, algorithm: ARGON2ID, version: ARGON2_V13 };

export const PASSWORD_MIN_LENGTH = 12;
/** Upper bound to keep hashing cost bounded for hostile input. */
export const PASSWORD_MAX_LENGTH = 1024;

/**
 * Small built-in blocklist of very common passwords that satisfy the length rule. Compared
 * case-insensitively. Not a replacement for a breach corpus, only a floor.
 */
const COMMON_PASSWORDS = new Set([
  '123456789012',
  '1234567890123',
  '12345678901234',
  '123456789012345',
  '1234567890qwerty',
  '1q2w3e4r5t6y',
  '1q2w3e4r5t6y7u',
  'aaaaaaaaaaaa',
  'abc123456789',
  'abcdefghijkl',
  'abcd12345678',
  'administrator',
  'administrator1',
  'changeme1234',
  'changemenow!',
  'correcthorsebatterystaple',
  'iloveyou1234',
  'letmein12345',
  'letmeinplease',
  'passw0rd1234',
  'password1234',
  'password12345',
  'password123!',
  'password!234',
  'passwordpassword',
  'qwerty123456',
  'qwertyuiop12',
  'qwertyuiopasdf',
  'qwertyuiopasdfgh',
  'qazwsxedcrfv',
  'trustno1trustno1',
  'welcome12345',
  'welcome123456',
  'zaq12wsxcde3',
  'zxcvbnm12345',
]);

export type PasswordPolicyViolation = 'too_short' | 'too_long' | 'too_common' | 'contains_username';

/** Checks the password policy: 12–1024 characters, not on the blocklist, not the username. */
export function checkPasswordPolicy(
  password: string,
  context: { username?: string } = {},
): Result<void, PasswordPolicyViolation> {
  const length = [...password].length;
  if (length < PASSWORD_MIN_LENGTH) return Result.err('too_short');
  if (length > PASSWORD_MAX_LENGTH) return Result.err('too_long');
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower) || /^(.)\1+$/u.test(password)) return Result.err('too_common');
  const username = context.username?.trim().toLowerCase();
  if (username && username.length >= 3 && lower.includes(username)) {
    return Result.err('contains_username');
  }
  return Result.ok(undefined);
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length > PASSWORD_MAX_LENGTH * 4) throw new RangeError('Password too long');
  return argon2Slots().run(() => hash(password, HASH_OPTIONS));
}

export interface PasswordVerification {
  ok: boolean;
  /** True when `ok` and the stored hash uses outdated parameters; store `hashPassword(pw)`. */
  needsRehash: boolean;
}

/** True if a stored hash was produced with parameters other than {@link PASSWORD_HASH_PARAMS}. */
export function passwordNeedsRehash(stored: string): boolean {
  try {
    const p = parseOptions(stored);
    return (
      p.algorithm !== ARGON2ID ||
      p.version !== ARGON2_V13 ||
      p.memoryCost !== PASSWORD_HASH_PARAMS.memoryCost ||
      p.timeCost !== PASSWORD_HASH_PARAMS.timeCost ||
      p.parallelism !== PASSWORD_HASH_PARAMS.parallelism ||
      p.outputLen !== PASSWORD_HASH_PARAMS.outputLen
    );
  } catch {
    return true;
  }
}

let dummyHash: Promise<string> | undefined;

/** A valid hash of a random password, computed once, for constant-shape verification. */
function getDummyHash(): Promise<string> {
  return (dummyHash ??= hashPassword(randomBytes(24).toString('base64url')));
}

/**
 * Verifies `password` against `stored`. When `stored` is `null` (unknown user, service account,
 * no password set) a dummy hash with the same parameters is verified instead and the result is
 * always `ok: false`, so the response time does not reveal whether the account exists. Waits for
 * a slot of the process-wide Argon2 semaphore ({@link ARGON2_MAX_CONCURRENCY}).
 */
export async function verifyPassword(
  stored: string | null | undefined,
  password: string,
): Promise<PasswordVerification> {
  // The dummy hash (also used for malformed stored hashes) is computed once, outside the slot:
  // `hashPassword` takes a slot itself.
  await getDummyHash();
  return argon2Slots().run(() => verifyUnbounded(stored, password));
}

async function verifyUnbounded(
  stored: string | null | undefined,
  password: string,
): Promise<PasswordVerification> {
  // Overlong input is truncated for the dummy run so hostile input cannot inflate the cost.
  const candidate = password.length > PASSWORD_MAX_LENGTH * 4 ? '' : password;
  if (!stored || candidate === '') {
    await verify(await getDummyHash(), candidate || 'x').catch(() => false);
    return { ok: false, needsRehash: false };
  }
  let ok: boolean;
  try {
    ok = await verify(stored, candidate);
  } catch {
    // Malformed stored hash: treat like a failed verification, but keep the timing shape.
    await verify(await getDummyHash(), candidate).catch(() => false);
    ok = false;
  }
  return { ok, needsRehash: ok && passwordNeedsRehash(stored) };
}
