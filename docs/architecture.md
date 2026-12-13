# Architecture and binding decisions

This document is the shared contract for everyone working on this repository. If code and this document disagree, fix one of them in the same change.

## What this is

A self-hosted MCP gateway with a web dashboard. An admin creates MCP server *instances* from *connector types* (Proxmox VE, E-mail and Paperless-ngx) by entering the upstream address and a credential: a base URL and an API token, or for e-mail the IMAP and SMTP servers and a password. Every instance gets its own endpoint `/mcp/<slug>`. Users and groups receive grants per instance; the gateway filters `tools/list` and re-authorizes every `tools/call`. In addition, every user can create instances of their own (*user-owned instances*), which only that user can see, manage and call.

## Decisions (do not reopen without the owner)

| Topic | Decision |
|---|---|
| Framework | One Next.js app (App Router, Node runtime, `output: 'standalone'`) serves the dashboard and `/mcp/[slug]`. |
| Database | MySQL 8.4 LTS only. No MariaDB, no SQLite, no PostgreSQL. Drizzle ORM + `mysql2`. |
| MCP auth | Per-user personal access token in `Authorization: Bearer`. No OAuth in v1. The URL is never a credential. |
| MCP transport | Stateless, `POST` only (JSON or request-scoped SSE). `GET`/`DELETE` return 405. No sessions. |
| Endpoint | `/mcp/<slug>`; the slug is readable, immutable and never reused. UUID internally. |
| Roles | `admin` and `user`. The admin role grants dashboard administration only, never MCP access, and nothing at all on user-owned instances. An admin account may hold tokens and grants like any user, but only through explicit, audited grants (including self-grants). Accounts are people (`kind = human`) or service accounts (`kind = service`, always `user`): a service account never signs in and its tokens are created by an administrator. |
| Instance ownership | `instances.owner_user_id` splits the instances into two disjoint sets. `NULL`: admin-managed, reached through grants (everything in this document that says "instance" without qualification). Set: user-owned. Only the owner has any rights on a user-owned instance: implicit full access without a grant, under every cap (instance enabled, token allow-list, tool switch, instance `max_risk`, token `max_risk`). Nobody else has any: not administrators, not through grants (the grant service refuses them), not through groups. To everybody else it does not exist: the same `404` / `not_found` as an unknown slug, in the gateway, the services and the pages. Ownership never changes. A disabled owner's tokens stop working; deleting the owner removes the instances. |
| User-owned instances | Governed by three settings: `user_instances.enabled` (default on; off blocks creating only, existing instances keep serving and stay manageable by their owner), `user_instances.max_per_user` (1 to 100, default 10, counts live instances) and `user_instances.allow_private_targets` (default off). Slugs are `<prefix>-<8 random characters>`; the user chooses at most the prefix, so nobody can take or probe for somebody else's slug. |
| Untrusted upstream targets | The base URL of a user-owned instance is untrusted input. Unless `user_instances.allow_private_targets` is on, such an instance may only connect to public addresses: loopback, link-local (including `169.254.169.254`), RFC 1918, CGNAT, unique-local, unspecified, multicast and other non-public ranges are refused when the URL is entered and again on every connection, where the resolved address is validated and pinned. Admin-managed instances are never restricted. `tls_mode = insecure` is available to users on the same terms as to administrators (fresh re-authentication, flagged, audited): it weakens only the user's own connection, and the target rule applies regardless of the TLS mode. |
| Permissions | Default deny, allow-only. Effective rights = union of the user's direct grants and the grants of all their groups. A grant is exactly one of: whole instance, up to a risk level (`read` < `write` < `destructive`), or one named tool. Caps always win: per-instance `max_risk`, per-instance tool switch, per-token `max_risk` and instance allow-list. |
| Risk default | A tool without a declared risk is treated as `destructive`. |
| Two-factor | TOTP is mandatory for every account, with 10 recovery codes. Sensitive actions need re-authentication (password + TOTP, valid 5 minutes); the services decide per input and answer `reauth_required`. Anything that widens reach needs it, taking access away never does. |
| Deployment | Internet-facing behind a reverse proxy the operator runs. The project ships no proxy configuration, only requirements. One public host: dashboard at `/`, endpoints at `/mcp/*`. |
| Upstream TLS | Per-instance `tls_mode`: `system` (default), `custom_ca`, `pinned`, `insecure`. `insecure` disables chain, hostname and expiry checks for gateway → backend only. Plain `http://` upstreams are refused. Never set `NODE_TLS_REJECT_UNAUTHORIZED`. |
| Dashboard mutations | Server Actions calling services. No public REST API in v1. All logic lives in services, never in actions or pages. |
| Secrets | Upstream secrets and TOTP seeds are encrypted with AES-256-GCM, key from `MASTER_KEY_FILE`, never returned to the client. Tokens and sessions are stored as SHA-256 hashes. |
| Replicas | v1 is specified for a single app replica. |

## HTTP behaviour of `/mcp/<slug>`

1. Edge checks: `Host` must match `PUBLIC_BASE_URL`; an `Origin` header not listed in `MCP_ALLOWED_ORIGINS` is rejected with 403; body at most 1 MiB.
2. Authenticate the bearer token **before** looking at the slug. Every token failure (missing, malformed, unknown, expired, revoked, disabled user) returns the same `401` with `WWW-Authenticate: Bearer error="invalid_token"`.
3. Unknown slug, a user-owned instance of somebody else, disabled or deleted instance, token not allowed for the instance, and "no grant at all" return the same `404`. A user-owned instance of somebody else is dropped right after the lookup, before any other check, so it is also audited exactly like an unknown slug (no instance id).
4. `tools/list` returns only tools the caller may use. `tools/call` on a tool that is unknown or not permitted returns the same protocol error (`-32602`, "Unknown tool").
5. Validation and upstream failures are tool results with `isError: true`.
6. Every `tools/call` is written to the audit log, allowed or denied.

Authorization order for one tool: token valid → instance exists for this caller (admin-managed, or user-owned by the token's user) → instance enabled → token instance allow-list → tool exists → tool enabled on instance → instance `max_risk` → token `max_risk` → at least one matching, unexpired grant; the owner of a user-owned instance passes the last step without a grant, and grant rows that reference a user-owned instance are never consulted. The gateway checks the steps up to "tool exists"; everything from "tool enabled" on is decided by the `ToolPolicy` from the `PolicyEngine`, which is the single authority for ownership, tool switches, instance `max_risk`, token caps and grants (the gateway's instance view carries the owner, and none of the others). The policy engine checks ownership again by itself.

Cache invalidation: every policy-relevant write (grant, group membership, user status or role, token status, tool override) increments `gateway_meta.policy_epoch` in the same transaction; config or secret changes increment `instances.revision`. The MCP request reads both values in its single authentication query, in autocommit, so revocation is effective on the next request.

## Repository layout

```
apps/web/                 Next.js app (only deployable)
  app/(setup) (auth) (app)/...   dashboard
  app/mcp/[slug]/route.ts        thin adapter → @zorma/gateway
  app/api/health/{live,ready}/route.ts
  instrumentation.ts             boot (lib/server/boot.ts)
  lib/server/                    composition root, sessions, auth flows (see its README)
  lib/                           action wrapper, gateway singleton, security and UI helpers
packages/
  shared/            zod schemas and types shared everywhere (Risk, ids, Result, DTOs)
  connector-sdk/     defineConnector, tool and context types, test helpers
  connectors/proxmox/
  connectors/email/  e-mail connector: IMAP and SMTP clients, tools, in-process fake servers for tests
  connectors/paperless/  Paperless-ngx connector: REST client, tools, permission mapping, in-process fake server for tests
  db/                Drizzle schema (mysql-core), migrations, migrate script, pool
  auth/              password hashing, TOTP, sessions, token format, SecretBox, policy resolver
  core/              services (instances, user-owned instances, users, groups, grants, tokens, audit, settings) and their interfaces;
                     master-key rule; operator commands (src/cli: admin-recover)
  gateway/           framework-free MCP request handling: createGateway(deps).handle(req, slug) → Response
  jobs/              in-process scheduler (health checks, purges, last-used flush)
docker/              Dockerfile, entrypoint, bundled migrate step (migrate.mjs) and operator commands (admin.mjs)
deploy/updater/      the `updater` service for updates from the dashboard (its own small image, not part of the app)
compose.yaml         MySQL for development and tests
```

Package names are `@zorma/<folder>`; connectors are `@zorma/connector-<folder>` (e.g. `@zorma/connector-proxmox`, `@zorma/connector-email`). Dependency direction: `shared` ← `connector-sdk` ← `connectors/*`; `shared` ← `db` ← `auth` ← `core` ← `gateway` ← `apps/web`. Only `gateway` imports the MCP SDK. Only `db` imports `mysql2`.

Process-wide singletons (pool, runtime registry, caches, scheduler flag) live on one `globalThis[Symbol.for('zorma.runtime')]` object, because Next.js may evaluate a module more than once.

## Connector contract

```ts
export type Risk = 'read' | 'write' | 'destructive';

export interface ToolDefinition<C, I extends z.ZodType = z.ZodType> {
  name: string;            // stable; grants reference it. Never rename.
  title: string;
  description: string;
  risk: Risk;
  input: I;                // zod → JSON Schema
  handler(args: z.infer<I>, ctx: ToolContext<C>): Promise<ToolResult>;
}

export interface ToolContext<C> {
  client: C;                                  // built from this instance's config + secrets
  instance: { id: string; slug: string };
  principal: { id: string; label: string };   // for audit only; connectors never authorize
  signal: AbortSignal;
  progress(p: { progress: number; total?: number; message?: string }): void;
  log: Logger;
}

export interface ToolResult {                 // MCP CallToolResult, plus:
  content: ToolContent[]; structuredContent?: Record<string, unknown>; isError?: boolean;
  failure?: { code: string; upstreamStatus?: number };   // gateway-only, set by toolFailure()
}

export interface UpstreamTls {
  mode: TlsMode; caPem?: string; fingerprintSha256?: string;
  targets?: 'any' | 'public';   // set by the gateway; see "Untrusted upstream targets"
}

export interface ConnectorDefinition<Cfg extends z.ZodObject, Sec extends z.ZodObject, C> {
  type: string; displayName: string; version: string;
  configSchema: Cfg;       // non-secret; rendered as the dashboard form via .meta()
  secretSchema: Sec;       // encrypted; write-only in the dashboard
  endpointKeys?: readonly string[];   // config keys that decide where the secrets are sent; default ['baseUrl']
  healthCheckIntervalMs?: number;     // shortest pause between automatic health checks of one instance
  createClient(cfg: z.infer<Cfg>, secrets: z.infer<Sec>, tls: UpstreamTls): Promise<C>;
  disposeClient?(c: C): Promise<void>;
  testConnection(c: C, signal: AbortSignal): Promise<ProbeResult>;
  tools: ToolDefinition<C, any>[];
}
```

`UpstreamTls` is a gateway-level setting passed to the connector, not part of the connector's own config schema. A connector talks to its upstream only through `createUpstreamDispatcher(tls)` / `upstreamFetch` from `@zorma/connector-sdk` and hands the `tls` object on unchanged; that is all it has to do for the target-address policy (`targets`) to hold. Connectors are compiled in; there is no runtime plugin loading.

**Endpoint keys.** A connector can declare `endpointKeys`: the config keys that decide where its stored secrets are sent. The default is `['baseUrl']`; the e-mail connector declares `imapHost`, `imapPort`, `smtpHost` and `smtpPort`. Changing any of them in a config update needs re-authentication and the secrets again (`updateInstance` answers `reauth_required`, or asks for the secret), so a config edit can never redirect a stored credential to another server. The dashboard takes the keys from the connector description and says "base URL" when `baseUrl` is the only key, otherwise "server address". Other config keys, such as the e-mail connector's from address, can be changed without that.

**Loosening.** A connector can also declare `configLoosening(before, after)`, which returns a short phrase when a config change widens what the connector may do with the stored credentials. `updateInstance` then answers `reauth_required` unless the caller re-authenticated recently; it does not ask for the secrets, because the credentials do not move. The e-mail connector uses it for `allowedRecipients`: removing the list or adding a domain or address the old list did not cover is loosening, narrowing it is not. A hook that throws counts as loosening.

## Proxmox connector

Authentication header `Authorization: PVEAPIToken=<user@realm!name>=<secret>`. Tool names follow `pve_<object>_<verb>`; QEMU and LXC are merged into `guest` tools that resolve node and type from the `vmid`. Long-running operations wait up to about 20 seconds for the task and otherwise return the UPID; `pve_task_status` polls. Destructive tools use a two-step confirmation (preview + short-lived confirmation token). Not exposed: guest agent exec/file access, consoles, `/access/*`, node power, storage/Ceph/cluster configuration.

## E-mail connector

Authentication is a username and a password (one login for both servers): IMAP uses SASL PLAIN (or LOGIN), else the IMAP `LOGIN` command; SMTP uses PLAIN, LOGIN or CRAM-MD5. There is no OAuth2. Tool names follow `email_<noun>_<verb>`; messages are addressed by folder path and IMAP UID, and results carry `uid_validity` so a recreated folder is detected. Connections are always encrypted (`tls` or `starttls`, no plaintext mode). The connector applies the instance's `UpstreamTls` policy itself and judges the certificate before it sends any credential (`tls.ts`): it can then show the certificate that was presented and enforce a pin or a custom CA for both connections. IMAP uses one lazily opened connection per client, serialized and closed after 30 seconds without use; SMTP opens a fresh connection per send and per connection test. Recipients and attachments are validated and the message is built by the connector (callers cannot set From or headers); the SMTP envelope never derives from header text.

Sending, replying, forwarding and both delete tools are `destructive` and use the same two-step confirmation as Proxmox (`confirmStep` in `kit.ts`: the SDK's confirmation token bound to principal, instance, tool, arguments and a digest of the upstream state, here the final recipient list and the original message). Everything that comes out of a message passes `content.ts`: invisible and bidirectional characters are removed, HTML is reduced to the text a reader sees, and results that carry message data start with a `notice` that marks them as untrusted. Not exposed: raw IMAP or SMTP commands, arbitrary headers and From, HTML sending, rules and filters, account settings, remote content. Details for operators: [E-mail connector](email.md).

## Paperless-ngx connector

Authentication header `Authorization: Token <token>`; every request pins the REST API version with `Accept: application/json; version=9`, so response shapes do not change when the server moves to a newer default. Tool names follow `paperless_<object>_<verb>`. Only resources and actions listed in `client.ts` can be called and every id in a path is a validated positive integer. Lists use the server's own pagination (`page`, `page_size`, `next_page`); names of tags, correspondents and so on are looked up with `id__in` so results carry names next to ids. `PATCH` rewrites list-valued fields completely, so tag and custom field changes read the document first and send the merged value. Uploads are `multipart/form-data` built in the connector and sent through `upstreamFetch`, whose body may be binary. Permissions of the token's user come from `GET /api/ui_settings/` (global model permissions) and drive the capability matrix of the connection test; object ownership and sharing are not visible there. The connector has its own small copies of the result-shaping and confirmation helpers of the Proxmox connector (`shape.ts`, `kit.ts`) rather than a shared one, so the connectors stay independent.

## Database

MySQL 8.4, InnoDB, `utf8mb4`. Ids are UUIDv7 generated in the application and stored as `BINARY(16)`; audit tables use `BIGINT UNSIGNED AUTO_INCREMENT`. Timestamps are `DATETIME(3)` in UTC. Slugs, tool names, connector ids and token ids use `ascii_bin`; usernames and group names use `utf8mb4_0900_as_ci`. `groups` is a reserved word, so the table is `user_groups`.

Every connection sets `time_zone='+00:00'`, a strict `sql_mode` and `transaction_isolation='READ-COMMITTED'`.

Tables: `connector_types`, `connector_tools`, `users`, `user_totp`, `user_recovery_codes`, `user_invites`, `user_groups`, `group_members`, `instances`, `instance_tool_overrides`, `grants`, `api_tokens`, `api_token_instances`, `sessions`, `audit_tool_calls`, `audit_admin_events`, `settings`, `gateway_meta`, `rate_counters`. The Drizzle schema in `packages/db` is authoritative for columns.

Rules that are easy to get wrong:

- `grants` has two stored generated columns, `subject_id` (`COALESCE(user_id, group_id)`) and `scope_key` (`t:<tool>`, `r:<risk>` or `*`), with a unique key on `(instance_id, subject_id, scope_key)`. MySQL forbids cascading foreign keys on columns used by CHECK constraints or generated columns, so services delete a user's or group's grants explicitly before deleting the user or group.
- Instance rows are never hard-deleted; soft delete wipes the secrets and keeps the slug reserved. The one exception: user-owned instances are removed together with their owner (`owner_user_id` cascades, and `deleteUser` deletes them explicitly), because nobody else may ever see them. Their slugs end in 40 random bits, so "never reused" still holds in practice.
- `instances.owner_user_id` is written once at creation and never updated. Every query that serves administrators filters `owner_user_id IS NULL`; every query that serves an owner filters `owner_user_id = <actor>`. There is no query that returns both sets to a dashboard caller.
- Audit rows have no foreign keys and keep a snapshot of username and slug. `audit_tool_calls.instance_owner_id` is a snapshot of the instance's owner: rows where it is set are readable by that user only, also after the instance and the user are gone.
- MySQL has no transactional DDL: one logical change per migration, forward-only, generated SQL committed. Never use `drizzle-kit push`.
- No `RETURNING`; use the application-generated id.

## Configuration (environment)

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | `mysql://user:pass@host:port/db` |
| `PUBLIC_BASE_URL` | Required. Public origin, e.g. `https://mcp.example.com`. All absolute URLs and cookie flags derive from it, never from request headers. |
| `MASTER_KEY_FILE` | Absolute path to the 32-byte key for upstream secrets and TOTP seeds (relative paths are refused at start). Generated only on a fresh install outside the container; see Boot below. |
| `TRUSTED_PROXY_HOPS` | Number of trusted proxies in front of the app (default 1). The client IP is the Nth entry from the right of `X-Forwarded-For`. |
| `MCP_ALLOWED_ORIGINS` | Comma-separated browser origins allowed to call `/mcp/*` (default empty). |
| `ADMIN_ALLOWED_CIDRS` | Optional allow-list for the dashboard. |

## Conventions

- pnpm workspace, Node 26, TypeScript strict, ESM. Exact dependency versions (no `^`).
- Tests with Vitest. Tests that need MySQL read `TEST_DATABASE_URL` and create their own schema; `pnpm db:up` starts the development database.
- `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build` must pass before a change is merged.
- Commit messages follow Conventional Commits and describe the change only. No tool or assistant attribution of any kind in commit messages, pull request texts or code comments.
- Never log secrets, tokens or `Authorization` headers. Never commit real hostnames, tokens or keys; the repository is public.

## Implementation notes

Details fixed while building the skeleton. They follow from the decisions above; change them in the same way as the rest of this document.

- **Source-only packages.** Workspace packages export their TypeScript sources (`"exports": { ".": "./src/index.ts" }`); there is no build step. Relative imports use the `.ts` extension, and only erasable TypeScript syntax is allowed (`erasableSyntaxOnly`), so Node 26 runs scripts such as `packages/db/src/migrate-cli.ts` directly and Next.js compiles the packages through `transpilePackages`.
- **TypeScript 7 next to TypeScript 6.** `tsc` is TypeScript 7 (`typescript7` alias in the root `package.json`) and does `pnpm typecheck`. The `typescript` package name points at `@typescript/typescript6`, because typescript-eslint and the Next.js build need the JavaScript compiler API, which TypeScript 7 does not ship. Remove the alias once typescript-eslint supports TypeScript 7.
- **Where the cross-package interfaces live.** `@zorma/auth`: `Principal`, `Authenticator`, `ToolPolicy`, `PolicyEngine`, `SecretBox`. `@zorma/core`: `Actor`, `AuditSink` (`ToolCallEvent`, `AdminEvent`). `@zorma/shared`: `Risk`, branded ids, `Result`, `ErrorCode`, `DenyReason`, and `getRuntime()` for the `zorma.runtime` singleton object (packages extend `ZormaRuntime` by declaration merging).
- **Database access.** `@zorma/db` exports `getPool()` and `getDb()` (singletons on the runtime object), the schema and the column helpers. Migrations are a separate entry point, `@zorma/db/migrate`, and are not exported from the package root so the app bundle never contains them. `runMigrations()` holds `GET_LOCK('zorma_migrate', 60)` on a dedicated connection and then seeds the single `gateway_meta` row.
- **Database URL options.** Query parameters of `DATABASE_URL` are passed to mysql2 as connection options. The development and CI URLs use `allowPublicKeyRetrieval=true` (MySQL 8.4 `caching_sha2_password` over plain TCP on loopback); production should connect over TLS (`ssl`).
- **Tests that need MySQL** read `TEST_DATABASE_URL` (a user that may create and drop databases). `createTestDatabase()` from `@zorma/db/testing` creates a uniquely named schema, applies all migrations and drops it again. When the variable is unset, those suites are skipped. The browser tests (`pnpm --filter web test:e2e`, after `pnpm build`) need it too: each run creates, migrates and seeds its own database (`apps/web/e2e/prepare-db.ts`) and drops it afterwards; `E2E_PORT` picks the app's port (default 3108) and `E2E_TLS_PORT` the port of the TLS front the browser uses as the https public origin (default `E2E_PORT` + 1, `e2e/tls-front.ts`). Specs seed data and sessions with `e2e/seed.ts` and sign browsers in with `e2e/browser.ts` (a seeded session, or the real sign-in pages). A spec that needs a real browser session, or a database without an administrator, starts its own instance with `startHttpsApp()` from `apps/web/e2e/https-app.ts`: a fresh database, the production build on a free port and a small TLS front, because the dashboard only accepts its https public origin (Secure cookie, same-origin check) and a browser cannot satisfy that over plain http.
- **User-owned instances.** `services.userInstances` (`UserInstanceService` in `@zorma/core`, `packages/core/src/user-instances`) is the instance service run in `owner` mode: the same queries, mutations, connection tests and tool switches as `services.instances` (`admin` mode), restricted to rows whose `owner_user_id` is the acting user. Both modes share one implementation (`packages/core/src/instances`, `AccessMode`); a row outside the caller's set is `not_found` in each. Re-authentication rules are the admin ones. Mutations are audited as `user_instance.<verb>` with target type `user_instance`. Tokens can be limited to the user's own instances; an allow-list entry that is somebody else's user-owned instance is refused like an unknown id. `services.explainAccess(userId)` never contains user-owned instances; `services.explainOwnAccess(actor)` adds the actor's own.
- **What administrators see of user-owned instances.** Nothing in instance lists, lookups, grants, health data or the tool-call log (`AuditLogQueries` leaves out every row with `instance_owner_id`). In **Admin events** a `user_instance.*` event shows actor, time, action and the instance id; its slug (`target_label`) and `diff` are blanked for everybody but the acting owner. A user's token list shown to an administrator counts own-instance entries of an allow-list (`hiddenInstanceCount`) instead of naming them. `user.delete` records how many instances went with the account.
- **Target-address guard.** `packages/connector-sdk/src/address-guard.ts`. The instance services set `UpstreamTls.targets = 'public'` for a user-owned instance while `user_instances.allow_private_targets` is off (read for every connection build, so the setting applies at once in both directions; the gateway's client cache treats the policy as part of the key). `createUpstreamDispatcher` then checks IP literals, resolves host names through a lookup that refuses the name unless every resolved address is public and hands exactly those addresses to the socket (no second resolution, so no DNS rebinding), and checks the connected peer address once more. `inspectPeerCertificate` obeys the same policy; code paths without a `tls` object at hand are covered by an ambient policy (`withUpstreamTargets`, an `AsyncLocalStorage` on the runtime object) that the connection tests and the gateway set around client construction and tool handlers. Redirects are never followed. `isPublicIp` in `@zorma/shared` is the single definition of "public". The services check a new base URL up front as well (create, update, pre-create connection test) for a readable form error; a refused address and a name that does not resolve get the same message.
- **Abuse limits for user-owned instances.** Per user: 20 connection tests per minute (every probe a user triggers, and every name resolution of the up-front target check, which is also limited to 5 seconds) and 30 creations per hour (`USER_INSTANCE_LIMITS` in `lib/server/services.ts`, counted in `rate_counters`, answered with `rate_limited`), on top of `user_instances.max_per_user`. Administrators' instances are not limited. The health-check job probes user-owned instances under their target policy and skips those of disabled owners.
- **Composition root.** `apps/web/lib/server/container.ts` builds every service once per process (`getServices()`, on the runtime object) from `getConfig()`, the pool and the master-key SecretBox; `createServices(deps)` in `services.ts` is the pure factory that tests call with a test database. Pages, actions and route handlers never construct services. The core ports `PasswordHasher` and `SessionRevoker` are implemented there on top of `@zorma/auth`. `lib/server/gateway-deps.ts` turns the services into `GatewayDeps`.
- **Boot.** `instrumentation.ts` → `lib/server/boot.ts` (Node runtime only, never during build): `getConfig()` (exit on `ConfigError`), connector catalogue sync, the first-run setup code printed once to stdout while no admin exists, `registerJobs()` (token-usage flush, instance health probes with a concurrency limit, purges), and graceful shutdown on SIGTERM/SIGINT (`lib/server/shutdown.ts`: flush token usage without the per-token interval, stop jobs, close the gateway after letting in-flight requests and tool calls finish for up to 20 s, flush again, close the pool) next to Next.js's own handler, which drains HTTP and exits. Before anything else that needs the database, `prepareMasterKey()` (`@zorma/core`) applies the master-key rule: an existing key file must open one stored TOTP seed and one instance secret (`checkMasterKey()`); a missing file is generated only while the database holds nothing sealed (no TOTP seed, no instance secret) and never in the container (`ZORMA_MASTER_KEY_GENERATE=0`, and the entrypoint's migrate step applies the same rule first); a missing file next to sealed data or a wrong key stops the start with a message naming the expected key id and the path, and nothing is written. Database steps are retried every 10 s until the database answers.
- **Readiness.** `/api/health/ready` is 200 only when the database answers and the newest migration this build knows (`LATEST_MIGRATION` in `@zorma/db`, kept in sync with `drizzle/` by a test) is recorded in `__drizzle_migrations`; otherwise 503 with a generic `reason`.
- **Dashboard sessions.** One cookie: `__Host-zorma_session` (`Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`) when `PUBLIC_BASE_URL` is https, `zorma_session` without `Secure` for plain-http development. Idle and absolute timeouts come from the settings service. A session with `mfa_at = NULL` is a pending login and only reaches the TOTP and enrollment pages. Pages call `requireUser()` / `requireAdmin()` (React `cache()`, non-admins get `notFound()`); `proxy.ts` only redirects page loads without any session cookie to `/login`.
- **CSRF.** Every non-GET dashboard request needs `Origin` = the public origin (`proxy.ts`). In addition, every `action()`-wrapped Server Action must carry the session's CSRF token as `_csrf`; the login, TOTP and setup actions (no session yet) rely on the Origin check alone.
- **Request ids.** `proxy.ts` generates `X-Request-Id` for every dashboard request (client values are overwritten) and returns it; `getRequestMeta()` exposes it with the client IP for `Actor`s. The gateway generates its own per MCP request.
- **Upstream secret AAD.** Sealed instance secrets use `instanceSecretAad(id)` = `instance:<id>` from `@zorma/core`, both when sealing (instance service) and opening (gateway client cache); TOTP seeds use `totp:<userId>`.
- **Plain `http://` upstreams** are refused by `assertHttpsUrl` in `@zorma/connector-sdk`; the instance service applies it to dashboard input and the SDK's HTTP transport to every request.
- **Tool-call outcomes** are `ok`, `tool_error`, `upstream_error`, `timeout`, `not_executed` and `cancelled` (client cancelled). An error result built with `toolFailure()` carries a gateway-only `failure: { code, upstreamStatus? }` (never sent to the client); `classifyFailureCode()` in `@zorma/connector-sdk` maps `unavailable`, `unauthenticated`, `tls_error` and `upstream_error` to `upstream_error`, `timeout` to `timeout`, and every other code to `tool_error` (results without `failure` are classified by `structuredContent.code`), and `upstreamStatus` becomes `audit_tool_calls.upstream_status`; `TOOL_CALL_OUTCOMES` and the `audit_tool_calls.outcome` enum are kept equal by a test. Appending an enum value is a `MODIFY COLUMN` migration; the hand-added table options rule applies only to `CREATE TABLE`.
- **Re-authentication lives in the services.** Every service that can widen reach takes `reauthenticated` and answers `reauth_required`: grants at write level and above (and group memberships that inherit them), creating an administrator, role and admin status changes, admin password resets, deleting users, insecure TLS, base URL and credential changes, raising an instance's `max_risk`, switching a write or destructive tool back on (single or bulk), enabling a disabled instance, lowering the audit retention, allowing service-account tokens without expiry, allowing private targets for user-owned instances, minting or rotating a token that can use destructive tools, and every service-account token. Lowering, disabling and revoking never need it (the emergency path). The same rules apply to a user managing their own instances through `services.userInstances`. Pages route every such action through `useReauthRetry`.
- **Tokens.** Personal tokens are created by their owner (`tokens.create`); administrators create tokens only for service accounts (`tokens.createForServiceAccount`). Expiry is mandatory except for service-account tokens while the setting `token.service_account_no_expiry` is on. Rotation keeps name, caps, allow-list and expiry, and refuses expired and revoked tokens. Audit rows for `token.create`, `token.rotate` and `token.revoke` use the token's name as label and its id as target.
- **Sign-in protection** (details in `packages/auth/README.md`): every password, TOTP, recovery or setup code attempt is counted before it is checked; a failure throttles the account for 1 s, doubling up to 8 s (no lockout); per-IP limits apply on top; five wrong codes end a pending login and five wrong re-authentications in a row end the session. Sessions of service accounts are never valid.
- **Usernames.** One rule for the setup and every later account: `USERNAME_PATTERN` in `@zorma/shared` (3 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit). Sign-in and the recovery command only bound the lookup by length, so accounts created under an older rule keep working.
- **Operator commands.** `packages/core/src/cli/admin.ts` (`admin-recover <username> [--revoke-tokens]`) runs as the `system` actor with database access only: `pnpm admin-recover` in development, `node /app/admin.mjs admin-recover` in the image. It resets an active administrator's TOTP and recovery codes, ends its sessions, optionally revokes its tokens, issues a one-time invite link valid 30 minutes (printed to the terminal, stored as SHA-256) and audits `user.admin_recovery`.
