// Public API of @zorma/auth, grouped by area. Everything that touches the database takes a
// `Database` from @zorma/db as its first argument (or in its deps), so callers control
// transactions.

// --- Principal and bearer tokens -------------------------------------------------------------
export * from './principal.ts';
export {
  PAT_LENGTH,
  PAT_PREFIX,
  PAT_PUBLIC_ID_LENGTH,
  PAT_SECRET_LENGTH,
  formatToken,
  generateToken,
  hashTokenSecret,
  parseToken,
  type GeneratedToken,
  type ParsedToken,
} from './token-format.ts';
export * from './tokens.ts';
export {
  createDbAuthenticator,
  createTokenUsageTracker,
  flushTokenUsage,
  getTokenUsageTracker,
  type DbAuthenticatorOptions,
  type TokenUsageTracker,
} from './authenticator.ts';

// --- Authorization ---------------------------------------------------------------------------
export * from './policy.ts';
export * from './policy-resolve.ts';
export * from './policy-engine.ts';

// --- Secrets ---------------------------------------------------------------------------------
export type * from './secret-box.ts';
export * from './secret-box-aes.ts';

// --- Passwords -------------------------------------------------------------------------------
export * from './password.ts';

// --- Two-factor ------------------------------------------------------------------------------
export * from './totp.ts';

// --- Dashboard sessions and login ------------------------------------------------------------
export * from './sessions.ts';
export * from './login.ts';
export * from './bootstrap.ts';

// --- Rate limiting ---------------------------------------------------------------------------
export * from './rate-limit.ts';

// --- Utilities -------------------------------------------------------------------------------
export { systemClock, type Clock } from './clock.ts';
