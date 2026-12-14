# @zorma/auth

Security primitives for the gateway and the dashboard. Everything that touches the database takes
a `Database` from `@zorma/db` (directly or in a `deps` object), so callers control transactions;
multi-statement operations run in `db.transaction()`, which becomes a savepoint when `db` is
already a transaction. Every time-dependent function accepts a `now` clock for tests.

| Area | Main exports |
| --- | --- |
| Bearer tokens | `parseBearer`, `parseToken`, `createToken` (`allowNoExpiry` for service accounts), `listTokens`, `revokeToken`, `revokeAllTokensForUser`, `rotateToken` (keeps name, caps, allow-list and expiry), `tokenNeedsReauth`, `resolveTokenExpiry`, `DEFAULT_TOKEN_EXPIRY_SETTINGS` |
| Authentication | `createDbAuthenticator` (implements `Authenticator`), `flushTokenUsage`, `getTokenUsageTracker` |
| Authorization | `resolvePolicy`, `resolveInstanceAccess`, `createToolPolicy`, `createDbPolicyEngine` (implements `PolicyEngine`), `explainAccess`, `decideFullAccess`, `FULL_ACCESS_TOOL` |
| Secrets | `createSecretBox` (implements `SecretBox`), `loadMasterKey`, `readMasterKeyFile`, `createMasterKeyFile`, `getSecretBox`, `setSecretBox` |
| Passwords | `hashPassword`, `verifyPassword`, `checkPasswordPolicy`, `passwordNeedsRehash`, `argon2Slots` (`Semaphore`, `ARGON2_MAX_CONCURRENCY`) |
| TOTP | `beginTotpEnrollment`, `confirmTotpEnrollment`, `verifyTotpCode`, `consumeRecoveryCode`, `regenerateRecoveryCodes`, `resetTotp` |
| Sessions | `createSession`, `validateSession`, `touchSession`, `rotateSession`, `revokeSession`, `revokeAllSessionsForUser`, `markSessionReauthenticated`, `isReauthFresh`, `verifyCsrfToken`, `purgeExpiredSessions`, `takeSessionAuthAttempt`, `endSessionIfAttemptsExhausted` |
| Login | `createLoginService` (`beginLogin`, `completeLogin`, `startTotpEnrollment`, `completeTotpEnrollment`, `checkPassword`, `reauthenticate`), `logout` |
| Bootstrap | `isSetupRequired`, `issueSetupCode`, `createFirstAdmin` |
| Rate limiting | `createDbRateLimiter` (`hit`, `take`, `peek`, `reset`), `createAuthFailureLimiter` (`takeAuthAttempt`, `takeAuthFailure`, `takeSetupCodeAttempt`), `createCallRateLimiter` / `getCallRateLimiter` (`takeCall`; a second instance is the per-token request budget for remote MCP servers), `purgeRateCounters` |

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
- **Instance ownership.** `resolvePolicy` / `resolveInstanceAccess` start with
  `instanceOwnership`: an instance without owner is `managed` (access through grants), a
  user-owned one is `owner` for exactly that user (allowed without a grant, after every cap) and
  `foreign` for everybody else (`instance_unavailable`, the same as a missing instance; the admin
  role changes nothing). Grant rows on a user-owned instance are never loaded into a decision.
  `explainAccess` lists a user's own instances only with `includeOwned`, which is for that user's
  own view. A token's instance allow-list accepts admin-managed instances and the token owner's
  own; `listTokens(..., { hideOwnedInstances })` is for viewers other than the owner.
- **Full access (passthrough instances).** The gateway cannot see or classify the tools of a remote
  MCP server (a passthrough connector), and a tool without a declared risk counts as `destructive`.
  `decideFullAccess(policy)` is the one definition of access to such an instance: it decides the
  sentinel tool `FULL_ACCESS_TOOL` (name `*`, risk `destructive`). `*` is not a valid tool name, so
  no named-tool grant and no tool switch can match it. It is allowed only for a whole-instance
  grant or a `destructive` risk grant (or for the owner of a user-owned instance), with the
  instance enabled, instance `max_risk = destructive`, a token whose `max_risk` is none or
  `destructive`, and the token's allow-list; the deny reasons are the usual ones. Narrower grants,
  tool switches and named-tool grants give nothing. `explainAccess` reports the same decision per
  instance, next to `connectorType` (the connector type id) and `owned`: `fullAccess: { allowed,
  denyReason?, grantIds }`, token caps not applied. The gateway turns a denial into the same `404`
  as for an unknown slug.
- **Setup code.** Stored in `settings` under `bootstrap.setup_code` as
  `{ "sha256": "<hex>", "expiresAt": "<ISO-8601>", "failures": n }` (26 Crockford base32
  characters = 130 bits, valid 30 minutes). The row is deleted on success, on expiry and after the
  fifth wrong code; `issueSetupCode` replaces it. The startup code that calls `issueSetupCode`
  prints the code to the server log.
- **TOTP replay protection.** `user_totp.last_used_step` holds the latest accepted time step. A
  code is accepted only if its step is later than that value, written with one conditional
  `UPDATE`, so concurrent submissions of one code are race-free and every code works at most
  once. `rate_counters` holds only rate-limit windows, so `purgeRateCounters` may use any cutoff
  longer than the longest window (15 minutes).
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
  Argon2 verification and, when it fails, the same database statements whether the account
  exists or not (for unknown, disabled, service and throttled accounts the claim and failure
  statements run against no row). Reasoning in `login.ts`.
- **Count before checking.** Every limit is taken atomically before a password, TOTP code,
  recovery code or setup code is checked, so a parallel burst gets no more checks than the limits
  allow: the per-IP slot with one `INSERT … ON DUPLICATE KEY UPDATE` that reports its own count
  (`takeAuthAttempt`, refunded when the credential was right); the account attempt with one
  conditional `UPDATE users … WHERE id = ? AND failed_logins = <read> AND <outside the throttle>`
  that already counts it as a failure (only the request that changed the row checks its
  credential); the session attempt with a conditional `UPDATE sessions SET auth_failures + 1 …
  WHERE auth_failures < 5`. Five wrong second-factor codes end a pending login, five wrong
  re-authentications in a row end the session (`SESSION_AUTH_FAILURE_LIMIT`). The setup code is
  checked under a row lock and counted in the same transaction. The gateway's
  `takeAuthFailure` counts bearer-token failures after the fact; it only keeps a flood of bad
  tokens out of the audit log (a 256-bit token secret is not guessable).
- **Argon2 concurrency.** `hashPassword` and `verifyPassword` run through one process-wide
  semaphore of `ARGON2_MAX_CONCURRENCY` slots (half of `UV_THREADPOOL_SIZE`, at least one), so a
  burst of logins queues instead of occupying every libuv threadpool thread.
- **Per-IP buckets.** `createAuthFailureLimiter` keys its buckets with `rateLimitKey` from
  `@zorma/shared`: IPv4 addresses on their own, IPv6 clients per /64, IPv4-mapped IPv6 as IPv4.
  Requests without a usable client IP share one `unknown` bucket whose ceiling is
  `UNKNOWN_IP_LIMIT_MULTIPLIER` (10) times the normal one, so one client behind a proxy that sends
  no `X-Forwarded-For` cannot block everybody at the normal threshold; a warning (at most every
  five minutes) points at the proxy configuration.
- **Master key.** `MASTER_KEY_FILE` holds 32 raw bytes. `loadMasterKey` and `getSecretBox` never
  create a missing file (`missing_key`); only `loadMasterKey(path, { createIfMissing: true })` /
  `createMasterKeyFile` do (mode 0600, exclusive create, a warning asks the operator to back it
  up). Whether a start may create one is decided by `prepareMasterKey` in `@zorma/core`: only while
  the database holds nothing sealed. Key ids are derived from the key (`k1-<16 hex>`), so a future
  rotation only needs to load the previous key as well (`createSecretBox({ current, previous })`).
