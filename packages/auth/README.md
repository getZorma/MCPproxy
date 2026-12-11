# @zorma/auth

Security primitives for the gateway and the dashboard. Everything that touches the database takes
a `Database` from `@zorma/db` (directly or in a `deps` object), so callers control transactions;
multi-statement operations run in `db.transaction()`, which becomes a savepoint when `db` is
already a transaction. Every time-dependent function accepts a `now` clock for tests.

| Area | Main exports |
| --- | --- |
| Bearer tokens | `parseBearer`, `parseToken`, `createToken`, `listTokens`, `revokeToken`, `revokeAllTokensForUser`, `rotateToken`, `resolveTokenExpiry`, `DEFAULT_TOKEN_EXPIRY_SETTINGS` |
| Authentication | `createDbAuthenticator` (implements `Authenticator`), `flushTokenUsage`, `getTokenUsageTracker` |
| Authorization | `resolvePolicy`, `resolveInstanceAccess`, `createToolPolicy`, `createDbPolicyEngine` (implements `PolicyEngine`), `explainAccess` |
| Secrets | `createSecretBox` (implements `SecretBox`), `loadMasterKey`, `getSecretBox` |
| Passwords | `hashPassword`, `verifyPassword`, `checkPasswordPolicy`, `passwordNeedsRehash` |
| TOTP | `beginTotpEnrollment`, `confirmTotpEnrollment`, `verifyTotpCode`, `consumeRecoveryCode`, `regenerateRecoveryCodes`, `resetTotp` |
| Sessions | `createSession`, `validateSession`, `touchSession`, `rotateSession`, `revokeSession`, `revokeAllSessionsForUser`, `markSessionReauthenticated`, `isReauthFresh`, `verifyCsrfToken`, `purgeExpiredSessions` |
| Login | `createLoginService` (`beginLogin`, `completeLogin`, `startTotpEnrollment`, `completeTotpEnrollment`, `reauthenticate`), `logout` |
| Bootstrap | `isSetupRequired`, `issueSetupCode`, `createFirstAdmin` |
| Rate limiting | `createDbRateLimiter`, `createAuthFailureLimiter` (`takeAuthFailure`, `checkAuthFailures`, `takeSetupCodeAttempt`), `createCallRateLimiter` / `getCallRateLimiter` (`takeCall`), `purgeRateCounters` |

## Decisions

- **Token format.** `zmcp_pat_<24-char public id>_<43-char secret>`, both base64url from the
  CSPRNG (144 and 256 bits). Parsed by fixed offsets because base64url contains `_`.
  `api_tokens.secret_sha256` is the SHA-256 of the secret part. The authenticator does one query
  by `public_id` (token, owner, allow-list as `JSON_ARRAYAGG`, `gateway_meta.policy_epoch`),
  compares in constant time and compares against a dummy hash when the id is unknown.
- **Last use.** Successful authentications are recorded in memory; `flushTokenUsage(db)` (job
  `tokens.flush-last-used`) writes at most once per token per minute.
- **Policy cache.** `createDbPolicyEngine` caches the token-independent part (instance state, tool
  switches, grants) per (user, instance). An entry is reused while the principal's
  `policyEpoch` is not newer than the entry's, for at most 30 s. Token caps are applied on every
  call, and grant expiry is evaluated at decision time, so a cached grant never outlives
  `expires_at`. Grants are loaded with `UNION ALL` over `ix_gm_user` → `ix_grants_group` and
  `ix_grants_user` (both covering; asserted with `EXPLAIN` in the tests).
- **Setup code.** Stored in `settings` under `bootstrap.setup_code` as
  `{ "sha256": "<hex>", "expiresAt": "<ISO-8601>", "failures": n }` (26 Crockford base32
  characters = 130 bits, valid 30 minutes). The row is deleted on success, on expiry and after the
  fifth wrong code; `issueSetupCode` replaces it. The startup code that calls `issueSetupCode`
  prints the code to the server log.
- **TOTP replay protection.** `user_totp` has no "last used step" column, so consumed steps are
  rows in `rate_counters` with bucket `totp-used:<userId>` and `window_start` = start of the step.
  The primary key makes concurrent submissions of one code race-free; a step at or before the
  latest used one is rejected. `purgeRateCounters` must only delete windows older than a few
  minutes (an hour or more is a sensible cutoff).
- **Recovery codes.** 10 codes of 16 Crockford base32 characters (80 bits), shown as
  `XXXX-XXXX-XXXX-XXXX`, stored as `sha256:<hex>` of a user-bound, domain-separated input. The
  entropy makes a slow hash unnecessary and keeps verification a single indexed `UPDATE`.
- **Pending login.** After the password step, `beginLogin` creates a real session with
  `mfa_at = NULL` that lives 10 minutes. Completing the second factor rotates it into a full
  session (new id and CSRF secret, `mfa_at` set, absolute timeout restarted). `validateSession`
  returns `null` for such a pending session, so a non-null result always means "signed in with
  password and TOTP". Only the login flow passes `{ allowPending: true }` to see pending sessions
  (the app's TOTP and enrollment pages go through `completeLogin`, `startTotpEnrollment` and
  `completeTotpEnrollment`, which do this internally).
- **Login throttle, not lockout.** Each failed password or second-factor attempt increments
  `users.failed_logins` and sets `locked_until` to now + 1 s · 2^(n−1), capped at 8 s. Attempts
  during the throttle fail without extending it; once it has passed the correct password works,
  so knowing a username is not enough to lock its owner out. Brute force is bounded by the per-IP
  failure limit (keyed by IPv4 address or IPv6 /64) and by a per-account ceiling of 20 failures
  per hour (`rate_counters` bucket `login-fail:user:<id>`); above the ceiling every failure gets
  the full 8 s throttle instead of a lock. The counter resets after a completed login. Every
  failure returns the same `{ status: 'failure' }`, and every password step runs exactly one
  Argon2 verification. Reasoning in `login.ts`.
- **Per-IP buckets.** `createAuthFailureLimiter` keys its buckets with `rateLimitKey` from
  `@zorma/shared`: IPv4 addresses on their own, IPv6 clients per /64, IPv4-mapped IPv6 as IPv4.
  Requests without a usable client IP share one `unknown` bucket whose ceiling is
  `UNKNOWN_IP_LIMIT_MULTIPLIER` (10) times the normal one, so one client behind a proxy that sends
  no `X-Forwarded-For` cannot block everybody at the normal threshold; a warning (at most every
  five minutes) points at the proxy configuration.
- **Master key.** `MASTER_KEY_FILE` holds 32 raw bytes. A missing file is created (mode 0600,
  exclusive create) and a warning asks the operator to back it up. Key ids are derived from the
  key (`k1-<16 hex>`), so a future rotation only needs to load the previous key as well
  (`createSecretBox({ current, previous })`).
