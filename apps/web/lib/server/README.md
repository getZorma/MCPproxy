# `apps/web/lib/server` — the server API for dashboard pages

Everything a page, layout or Server Action needs from the backend comes from here. Pages and
actions never construct services, read cookies or parse headers themselves. All business logic
stays in the services (`@zorma/core`, `@zorma/auth`); actions only validate input, call services
and map results.

| File              | What it gives you                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `container.ts`    | `getServices()` — every service, built once per process                                                                                                                                      |
| `session.ts`      | `requireUser()`, `requireAdmin()`, `requirePendingLogin()`, `redirectIfSignedIn()`, `getSignedInUser()`, cookie helpers                                                                      |
| `auth-flows.ts`   | `signIn`, `verifySecondFactor`, `beginEnrollment`, `restartEnrollment`, `completeEnrollment`, `reauthenticate`, `signOut`, `completeSetup`                                                   |
| `actions.ts`      | ready-made Server Actions: `reauthAction`, `signOutAction`                                                                                                                                   |
| `account.ts`      | the signed-in user's own profile, e-mail, password, sessions and recovery codes (`getOwnProfile`, `updateOwnEmail`, `changeOwnPassword`, `listOwnSessions`, `regenerateOwnRecoveryCodes`, …) |
| `invite.ts`       | `peekInvite(token)`: is an invite link still usable, and for whom (does not consume it)                                                                                                      |
| `request.ts`      | `getRequestMeta()` (client IP, user agent, request id), `actorFor()`                                                                                                                         |
| `routes.ts`       | `ROUTES` (login, verify, enroll, setup, invite paths), `isPublicPath()`                                                                                                                      |
| `services.ts`     | `createServices()` (pure factory, used by tests), `Services`, `passwordPolicyMessage()`                                                                                                      |
| `gateway-deps.ts` | the real `GatewayDeps` for `@zorma/gateway` (used by `lib/gateway.ts`): the three rate limiters (`takeAuthFailure`, `takeCall`, and `takeRequest` for remote MCP servers) and `accessTokens`, the upstream OAuth token sources |
| `server-pages.ts` | helpers for the server pages: `loadServer`, `loadPassthroughTypes` / `isPassthroughType` (remote MCP servers have no tool catalogue), `upstreamRedirectUri()`, `loadUpstreamOAuth` / `loadOAuthStates` |
| `boot.ts`         | start-up sequence, called from `instrumentation.ts`                                                                                                                                          |

## Getting services

```ts
import { getServices } from '@/lib/server/container';

const services = await getServices();
```

`services` contains: `config` (`AppConfig`), `db`, `pool`, `secretBox`, `log`, `audit`
(`DbAuditSink`), `settings` (`SettingsService`), `connectors` (`ConnectorRegistry`: `list()`,
`get()`, `describe()` for the instance form), `instances` (admin-managed servers),
`userInstances` (a user's own servers, see below), `users`, `groups`, `grants`, `tokens`,
`upstreamOAuth` (OAuth 2 towards remote MCP servers, see below),
`authenticator`, `policyEngine`, `explainAccess(userId)`, `explainOwnAccess(actor)`, `auditLog`
(`AuditLogQueries`),
`rateLimits` (`counter`, `authFailures`, `calls`, `requests`), `sessions` (`timeouts()`, `validate()`,
`revoke()`, `hasConfirmedTotp()`), `login()` (a `LoginService` with the current timeouts),
`setup` (`isRequired()`, `issueCode()`, `createFirstAdmin()`) and `checkInstanceHealth(signal)`.

Every core service method takes an `Actor` first and returns a `Result` (`{ ok: true, value }` or
`{ ok: false, error: { code, message, fieldErrors? | details? } }`); services re-check
permissions themselves. `services.tokens` works the same way but always for the acting user
(`create`, `list`, `revoke`, `rotate`; admins may list and revoke other users' tokens, and
`createForServiceAccount` mints a token for a `kind = 'service'` user). `create` and `rotate` take
`reauthenticated` and answer `reauth_required` for a token that can use destructive tools (no risk
cap, or capped at destructive); `createForServiceAccount` always requires it and accepts
`expiresAt: null` only while `token.service_account_no_expiry` is on. `rotate` keeps the name,
caps, servers and expiry, and refuses expired and revoked tokens (`not_found`).

## Users' own servers: `services.userInstances`

Every user (any role) can have MCP servers of their own. They live in the same `instances` table
with `owner_user_id` set, and the two services never overlap:

- `services.instances` works on admin-managed servers only. A user-owned server is `not_found`
  for it, also for administrators, by id and by slug, and is never listed.
- `services.userInstances` (`UserInstanceService` from `@zorma/core`; the contract is documented
  on the type) works on the acting user's own servers only. Anything else (unknown, somebody
  else's, admin-managed) is the same `not_found`. Call it from pages and actions with
  `requireUser()` / `action(schema, {}, …)`: **no `role: 'admin'`**, the service scopes by
  `actor.userId`.

```ts
const { actor } = await requireUser();
const services = await getServices();
const mine = await services.userInstances.list(actor); // InstanceSummaryDto[]
const limits = await services.userInstances.limits(actor); // { enabled, maxPerUser, used, allowPrivateTargets }
const server = await services.userInstances.get(actor, slug); // by slug or id; not_found → notFound()

export const createOwnServer = action(schema, {}, async (input, ctx) =>
  unwrap(
    await (await getServices()).userInstances.create(ctx.actor, {
      ...input, // `slug` is only an optional prefix; read the final slug from the result
      reauthenticated: ctx.reauthenticated,
    }),
  ),
);
```

Methods mirror the admin service: `list`, `get`, `limits`, `create`, `update`, `rotateSecrets`,
`setTls`, `setEnabled`, `setMaxRisk`, `delete` (soft), `probe` (before creating), `test` (stored
server), `listTools`, `setToolEnabled`, `setToolsEnabledByRisk`, `listToolCalls`, `listEvents`.
They accept the id or the slug, return the same DTOs (`InstanceDto.ownerUserId` is the owner) and
apply the same re-authentication rules (pass `reauthenticated: ctx.reauthenticated`; use
`{ reauth: true }` for delete, like the admin action). Failures to expect in addition:
`forbidden` (creating while `user_instances.enabled` is off), `conflict` (personal limit
reached), `rate_limited` (too many connection tests or creations), and `validation_failed` on
`config.baseUrl` when the address is not allowed (private or unresolvable while
`user_instances.allow_private_targets` is off).

Rules for pages that show data to administrators:

- Never read `instances`, `audit_tool_calls` or `grants` directly; the services apply the
  ownership filters.
- `services.explainAccess(userId)` (what an administrator sees of a user) never contains the
  user's own servers; `services.explainOwnAccess(actor)` is for the user's own page and marks
  them with `owned: true`.
- `services.tokens.list(actor, { userId })` for another user leaves own-server entries out of
  `instanceIds` and reports `hiddenInstanceCount`; a token whose list is entirely hidden has
  `instanceIds: []` (still limited), not `null`.
- `services.auditLog` never returns tool calls on users' own servers to administrators, and
  returns `user_instance.*` admin events without `targetLabel` and `diff`.
- Token forms: a user may put their own servers into a token's allow-list (`instanceIds`); ids
  of other users' servers are answered like unknown ids.

## Remote MCP servers and `services.upstreamOAuth`

A remote MCP server is an instance of the passthrough connector `remote-mcp`. It is created, changed and deleted through `services.instances` or `services.userInstances` like any other. Differences that matter to pages and actions:

- `services.connectors.describe(type).passthrough` tells a page that the server has no tool catalogue; `server-pages.ts` wraps it (`isPassthroughType`). `listTools`, tool switches and the risk cap do not apply. Access is all-or-nothing: `services.explainAccess(userId)` and `explainOwnAccess(actor)` return `connectorType` and `fullAccess` (`allowed`, `denyReason`, `grantIds`) per instance, computed by `decideFullAccess` from `@zorma/auth`; use `fullAccess`, not the empty `tools` list.
- `updateInstance` (`update` on `userInstances`) accepts `secrets` together with any config change (always with `reauthenticated`); that is how a server switches between token and OAuth. `rotateSecrets` on an OAuth server skips the connection test. Changing the base URL, `auth` or `oauthClientId`, or replacing any secret, discards the stored OAuth authorization in the same transaction.
- The connection test and the health check use the stored credential. `probeForHealth(id)` is what the health-check job calls.

`services.upstreamOAuth` (`UpstreamOAuthService`, `@zorma/core`) owns the OAuth sign-in of such a server. It decides by the acting user and the server, like the instance services (administrators manage admin-managed servers, the owner their own, everything else is `not_found`), so actions carry **no `role: 'admin'`**:

```ts
const status = await services.upstreamOAuth.getStatus(actor, idOrSlug); // not_authorized | authorized | reauthorization_required, never token material
const { authorizationUrl } = unwrap(
  await services.upstreamOAuth.begin(actor, id, { reauthenticated: ctx.reauthenticated }),
); // reauth_required until confirmed; the browser goes to authorizationUrl
await services.upstreamOAuth.disconnect(actor, id); // no re-authentication needed
```

- `begin` discovers the authorization server, registers a client if needed and stores a pending request (10 minutes, single use, bound to the actor and the instance revision). For a user-owned server it counts as a connection test.
- `complete(actor, { state, code, error, iss })` finishes a request. Only the route `app/oauth/upstream/callback/route.ts` calls it, for the signed-in user; it redirects to the server's settings page with `?oauth=authorized|denied|failed` (or to the server list with `?oauth=failed` for an unknown request). The redirect URI is `<PUBLIC_BASE_URL>/oauth/upstream/callback` (`upstreamRedirectUri()` in `server-pages.ts`).
- `tokenSource(instanceId, binding)` gives the gateway and the connection tests the current access token (renewed when it expires within 60 seconds or after the upstream's `401`; one renewal at a time). `createGatewayDeps` passes it as `accessTokens`; `createServices` passes it to both instance services.
- `purgeExpiredFlows()` runs with the health-check job (`boot.ts`).
- Ready-made Server Actions: `startUpstreamAuthorization`, `disconnectUpstreamAuthorization`, `loadUpstreamOAuthStatus` in `components/servers/upstream-oauth-actions.ts`. Route `startUpstreamAuthorization` through `useReauthRetry` (the `AuthorizeButton` component does).

Request limits for remote MCP servers live here as well: `REQUEST_RATE_LIMITS` in `services.ts` (300 requests per minute per token, `services.rateLimits.requests`, `getRequestRateLimiter()`) is wired as `takeRequest` in `gateway-deps.ts`; every forwarded request takes one unit. `takeCall` (60 per minute) is used for every `tools/call` with the risk `read`, so the write budget never applies. The exchange caps (32 per token, 64 per user, 192 per server, 1024 in total), the 30-minute exchange lifetime, the 120-second response-headers timeout and the 60-second re-validation are `GatewayConfig` defaults in `@zorma/gateway`; `lib/gateway.ts` passes no overrides, so none of them is an environment variable or a setting. Documentation: [remote-mcp.md](../../../../docs/remote-mcp.md).

## Pages: requiring a user or an admin

```tsx
// app/(app)/me/tokens/page.tsx
import { getServices } from '@/lib/server/container';
import { requireUser } from '@/lib/server/session';

export default async function TokensPage() {
  const { user, actor, csrfToken, reauthFresh } = await requireUser();
  const services = await getServices();
  const tokens = await services.tokens.list(actor);
  // ...
}
```

```tsx
// app/(app)/admin/users/page.tsx
import { requireAdmin } from '@/lib/server/session';

export default async function UsersPage() {
  const { actor } = await requireAdmin(); // non-admins get notFound(), not a 403
  const users = await (await getServices()).users.listUsers(actor);
  // ...
}
```

- `requireUser(): Promise<SignedIn>` — `{ user: { id, username, role, totpEnrolled }, session,
actor, reauthFresh, csrfToken }`. No session → `redirect('/login')`; second factor pending →
  `redirect('/login/verify')` or `redirect('/login/enroll')`.
- `requireAdmin(): Promise<SignedIn>` — the same, plus `notFound()` for non-admins.
- Both are wrapped in React `cache()`: call them in the layout **and** in every page (layouts and
  pages render in parallel, so a layout check alone does not protect a page's data); the session
  is read once per request.
- `getSignedInUser(): Promise<DashboardUser | null>` never redirects (what `getCurrentUser()` in
  `lib/ui/current-user.ts` returns).
- The dashboard layout `app/(app)/layout.tsx` already calls `requireUser()`, renders the shell
  with `signOutAction` and wraps everything in `<CsrfProvider>`.

`proxy.ts` redirects page loads (GET/HEAD) without a session cookie to `/login`, except for the
public paths in `routes.ts` (`/login`, `/login/*`, `/setup`, `/invite/*`). That is only an
optimistic shortcut; the real check is always `requireUser()` / `requireAdmin()`. If you add
another page that must work signed out, add it to `isPublicPath()`.

## Server Actions: role, re-auth, CSRF

```ts
// app/(app)/admin/groups/actions.ts
'use server';

import { z } from 'zod';
import { action, unwrap } from '@/lib/actions/action';
import { getServices } from '@/lib/server/container';

export const createGroup = action(
  z.object({ name: z.string().min(1).max(128), description: z.string().max(1000).optional() }),
  { role: 'admin' },
  async (input, ctx) => {
    const services = await getServices();
    return unwrap(await services.groups.createGroup(ctx.actor, input));
  },
);

export const createGrant = action(grantInputSchema, { role: 'admin' }, async (input, ctx) => {
  const services = await getServices();
  // The grant service decides itself whether re-auth is needed (write level and above) and
  // answers `reauth_required`; pass it the session's state.
  return unwrap(
    await services.grants.createGrant(ctx.actor, {
      ...input,
      reauthenticated: ctx.reauthenticated,
    }),
  );
});

export const deleteInstance = action(
  z.object({ id: z.uuid() }),
  { role: 'admin', reauth: true },
  async ({ id }, ctx) => unwrap(await (await getServices()).instances.softDelete(ctx.actor, id)),
);
```

`action(schema, options, fn)` returns `(input | FormData) => Promise<ActionResult<R>>`:

1. loads the session from the cookie; none (or second factor pending) → `unauthenticated`;
2. **CSRF:** the input must carry the session's token as `_csrf` (form field or object property),
   otherwise `forbidden`. `_csrf` is removed before parsing, so schemas never mention it;
3. `{ role: 'admin' }` → `forbidden` for non-admins (checked before the input is parsed);
4. `{ reauth: true }` → `reauth_required` unless password + TOTP were confirmed in the last five
   minutes;
5. zod parsing → `validation_failed` with `fieldErrors` keyed by path;
6. `fn(input, ctx)` with `ctx = { session, user, actor, reauthenticated }`;
7. `unwrap(result)` turns a service failure into `{ ok: false, code, message, fieldErrors }`
   (works for `InstanceError`, `IdentityError`, settings and token failures); thrown `AppError`s
   map the same way, anything else becomes a generic `internal` message (logged server-side).

Use `{ reauth: true }` for actions that always need it; for services that decide per input
(`createGrant`, `createInstance` with `tls.mode = 'insecure'`, `setTls`, `rotateSecrets`,
`setMaxRisk` when raising, `setEnabled(true)`, `setToolEnabled`/`setToolsEnabledByRisk` when
switching write or destructive tools on, user role changes, `tokens.create`, `tokens.rotate`,
`tokens.createForServiceAccount`, the same methods of `userInstances`, `settings.set` for
`user_instances.allow_private_targets`, …) pass `reauthenticated: ctx.reauthenticated` and let
the service answer.

### Sending the CSRF token from the client

The dashboard layout provides the token; in client components:

```tsx
'use client';
import { CsrfField, useWithCsrf } from '@/components/csrf';

// Forms posting to an action:
<form action={formAction}>
  <CsrfField />
  ...
</form>;

// Programmatic calls:
const withCsrf = useWithCsrf();
const result = await createGroup(withCsrf({ name }));
```

Server components can read it from `requireUser().csrfToken` as well.

### Triggering and consuming `reauth_required`

Route every Server Action that may need a fresh confirmation through `useReauthRetry`: when the
action answers `reauth_required`, it opens the `ReauthDialog` and, after password and code were
confirmed, runs the same call once more. `run` resolves with the final result; closing the dialog
resolves with a "Confirmation cancelled" failure (`REAUTH_CANCELLED`).

```tsx
'use client';
import { useReauthRetry } from '@/components/dialogs/use-reauth-retry';

const { run, dialog } = useReauthRetry('Deleting a server needs a fresh confirmation.');

async function onDelete() {
  const result = await run(() => deleteServer(withCsrf({ id })));
  // handle result (ok, or a failure to show, including the cancelled confirmation)
}

return <>…{dialog}</>;
```

`run` composes with `ConfirmDialog.onConfirm` and with forms. A successful confirmation unlocks
`{ reauth: true }` actions and the services' own checks for five minutes.

## Actor, client IP and request id

`ctx.actor` in actions and `requireUser().actor` in pages are complete `Actor`s (`kind: 'user'`,
user id, username, role, client IP, request id). Outside those:

```ts
import { actorFor, getRequestMeta } from '@/lib/server/request';

const meta = await getRequestMeta(); // { ip, userAgent, requestId }
const actor = actorFor(user, meta);
```

The IP comes from `X-Forwarded-For` and `TRUSTED_PROXY_HOPS` (`null` when unknown); the request
id is generated by `proxy.ts` for every dashboard request (sent back as `X-Request-Id`, so a user
can quote it) and ends up in `audit_admin_events.request_id`.

## Login, TOTP, setup and invite pages

Paths are in `ROUTES`: `/login`, `/login/verify`, `/login/enroll`, `/setup`, `/invite/<token>`.
The helpers in `auth-flows.ts` set and clear the session cookie; call them **from Server
Actions** (Next.js allows cookie writes only there and in route handlers), not during rendering.
These actions are not wrapped in `action()` — there is no full session yet — and are protected by
the Origin check in `proxy.ts`. All results are plain objects; never tell the user _why_ a login
failed beyond "username, password or code is not correct".

**`/login`** (page: `await redirectIfSignedIn()`; it already redirects to `/setup` while no admin
exists):

```ts
'use server';
import { redirect } from 'next/navigation';
import { signIn } from '@/lib/server/auth-flows';

export async function loginAction(_: unknown, form: FormData) {
  const result = await signIn(String(form.get('username')), String(form.get('password')));
  if (result.status === 'second_factor') redirect(result.next); // /login/verify or /login/enroll
  return result; // { status: 'failure' } | { status: 'rate_limited', retryAfterMs }
}
```

**`/login/verify`** (page: `const { step } = await requirePendingLogin()`; if `step === 'enroll'`
redirect to `/login/enroll`): `verifySecondFactor(code)` accepts a TOTP code or a recovery code
(`XXXX-XXXX-XXXX-XXXX`); on `{ status: 'success', usedRecoveryCode }` redirect to `/` (suggest
regenerating codes when `usedRecoveryCode`).

**`/login/enroll`** (page: `requirePendingLogin()`, then `const enrollment = await
beginEnrollment()` → `{ uri, secret }` for the QR code and manual entry; an unconfirmed secret is
shown again, so a reload or a navigation from another site keeps the QR code the user scanned):
the action calls `completeEnrollment(code)`; on `{ status: 'success', recoveryCodes }` show the
ten codes once, then continue to `/`. Only `restartEnrollment()` (the page's "Start over" POST,
`restartEnrollmentAction`) replaces the secret.

A pending login lives 10 minutes; afterwards `requirePendingLogin()` sends the user back to
`/login`.

Confirming the last enrollment code sets the session cookie, and Next.js then re-renders the
page of the Server Action with the new cookie. `/login/enroll` therefore does not use
`requirePendingLogin()` (it would redirect away from the recovery codes): with a full session it
renders its client component without a secret, which keeps showing the codes it already holds
and sends anyone else home. Pages that call an auth-flow action which sets the cookie and still
want to show a result need the same care.

**Sign-out:** `signOutAction` (already passed to the shell's user menu) or `signOut()` in your own
action.

**`/setup`** (page answers 404 once an admin exists, with its own `not-found.tsx`): the action calls
`completeSetup(setupCode, username, password)`. On `{ status: 'created', next }` redirect to
`next` (the enrollment page; the new admin is signed in up to TOTP enrollment). Other statuses:
`setup_unavailable` (code expired or used up — restart the server for a new one),
`invalid_code`, `invalid_username`, `username_taken`, `weak_password` (with `message`),
`rate_limited`. The setup code is printed once to the server log at start.

**`/invite/<token>`**: `services.users.acceptInvite(token, password, { ip, requestId })` (from
`getRequestMeta()`); on success redirect to `/login`. `passwordPolicyMessage()` turns
`@zorma/auth` policy violations into text if you check the policy client-side first.

## Session rules worth knowing

- Cookie: `__Host-zorma_session` (`Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`) when
  `PUBLIC_BASE_URL` is https; `zorma_session` without `Secure` for plain-http development.
  Derived from the configuration, never from request headers.
- Idle and absolute timeouts come from the settings service (`session.idle_timeout_minutes`,
  `session.absolute_timeout_hours`) and apply from the next request on.
- A session with `mfaAt === null` is a pending login: `requireUser()` and `action()` treat it as
  signed out; only `/login/verify` and `/login/enroll` work with it.
- Disabling a user, a password change via invite and a TOTP reset end all sessions of that user.
- Sessions of service accounts are never valid (`validateSession` refuses them).
- "Sign out everywhere" (`revokeAllOwnSessions`) also ends pending logins of the account but
  counts only signed-in sessions.
