import type { Result, UserId } from '@zorma/shared';
import type { DbTransaction } from './support.ts';

/** Password hashing and policy; implemented by `@zorma/auth`, faked in tests. */
export interface PasswordHasher {
  /** Returns the encoded hash to store in `users.password_hash`. */
  hash(password: string): Promise<string>;
  /**
   * Length, breach and similar rules, and that the password does not contain `username` when
   * given. The error is a message safe to show.
   */
  checkPolicy(password: string, context?: { username?: string }): Result<void, string>;
}

/** Ends dashboard sessions; implemented by `@zorma/auth`, faked in tests. */
export interface SessionRevoker {
  /** Runs inside the caller's transaction so revocation and the triggering change are atomic. */
  revokeAllForUser(tx: DbTransaction, userId: UserId): Promise<void>;
}
