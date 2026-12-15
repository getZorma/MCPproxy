# Remote MCP server connector

This guide covers the **Remote MCP server** connector: how to register an MCP server that already exists, how the gateway passes requests to it, who may use it, and what to do when it fails. Behaviour is taken from the source (`packages/connectors/remote-mcp`, `packages/gateway/src/passthrough.ts`, `packages/core/src/upstream-oauth`).

Related: [Administrator guide](admin-guide.md) · [User guide](user-guide.md) · [Security](security.md) · [Deployment](deployment.md) · [Architecture](architecture.md) · [Proxmox connector](proxmox.md) · [Paperless-ngx connector](paperless.md)

## What it is

The other connectors (Proxmox VE, Paperless-ngx) are written for one product. The gateway knows their tools, classifies each one as `read`, `write` or `destructive`, and calls the product's API itself.

The Remote MCP server connector works the other way round. You register an **MCP server that exists already** (Streamable HTTP, `https://`, or `http://` with token authentication). The gateway does not re-implement its tools. On the usual endpoint `/mcp/<slug>` it **passes MCP requests through one to one** and changes only the credentials:

- The caller's gateway token is checked and removed.
- The credential of the remote server is added: a static token in a header, or an OAuth 2 access token that the gateway obtains and renews.

This is called a *passthrough* server. Both administrators (shared servers) and users (servers of their own, under the same rules as for other connectors) can add one.

Use it when:

- the product already ships an MCP server (a SaaS product, a vendor's hosted server, a server you run yourself), and
- you want the gateway's tokens, grants, expiry, revocation and audit in front of it, without handing out the remote credential.

Use a built-in connector instead when one exists for the product: only there does the gateway know the tools, so it can offer risk levels, tool switches and per-tool grants.

What you give up with a passthrough server:

- **No tool catalogue.** The gateway does not list, switch, classify or filter the remote tools. `tools/list` is whatever the remote server answers.
- **All-or-nothing access.** A caller reaches the server fully or not at all. See [Access](#access).
- **Results are not inspected,** and only `tools/call` is written to the audit log.

Read [Security](security.md#remote-mcp-servers-passthrough) before you grant access to anybody.

## What the remote server needs

- A **Streamable HTTP** MCP endpoint on an `https://` URL, with the path (for example `https://mcp.example.com/mcp`). Plain `http://` works with token authentication only; see [Plain HTTP](#plain-http). The old HTTP+SSE transport is not supported.
- Answers to `POST` (and, if it uses them, `GET` event streams and `DELETE`) that are `application/json` or `text/event-stream`. Every other content type on a successful answer is refused with `502`.
- **No compression.** The gateway sends `accept-encoding: identity`. A server that answers with a `content-encoding` other than `identity` anyway gets `502`.
- **No redirects** on the MCP endpoint. A `3xx` answer is not followed and becomes `502`. Enter the final URL.
- For `https://`, a certificate the gateway trusts. The usual TLS options apply (system trust store, custom CA, pinned fingerprint, insecure); see [Administrator guide](admin-guide.md#connection-security-tls).
- For a **user's own server**, a public address, unless private targets are allowed in **Settings**.
- For **OAuth**, the requirements in [OAuth 2](#oauth-2).


### Plain HTTP

Some MCP servers only offer plain HTTP, for example inside a container network or a home lab. Enter their URL with `http://` (for example `http://10.0.0.5:8080/mcp`). The rules:

- **Token authentication only.** OAuth needs `https://`, as OAuth 2.1 requires.
- **Nothing is encrypted.** Requests, answers and the token travel in clear text between the gateway and the server. Anyone on that network path can read the token and the tool calls and change them. Use it only on a network you trust, and prefer putting TLS in front of the server (Caddy, nginx, Traefik) with a pinned or custom-CA certificate.
- **TLS settings do not apply.** **System trust store** and **insecure** are ignored. **Custom CA** and **pinned** refuse the connection, because they promise a certificate check that cannot happen.
- The connection test warns "plain http" on every run.
- For a **user's own server** the public-address rule still applies.

If the test fails with "The server does not speak TLS on this port (ERR_SSL_WRONG_VERSION_NUMBER)", you entered `https://` for a port that speaks plain HTTP. Turning off TLS verification does not help. Use the server's https port, or `http://`.

## Add a server with an access token

Use this when the remote server takes a static token (an API key, a personal access token, a service token).

1. Create the token at the remote server. Give it the least privilege that works: every user of the gateway server acts with it.
2. In the dashboard open **Servers → New server**. Users open **My servers → Create my own server**.
3. Under **Choose a connector** select **Remote MCP server** and press **Continue**.
4. Enter a **Name** and a **Slug** (users: a **Slug prefix**). The slug cannot be changed later.
5. Enter the **MCP endpoint URL**.
6. Under **Authentication** keep **Access token** and paste the **Token**. It is stored encrypted and never shown again.
7. Open **Advanced: header name and scheme** only if the server expects something other than `Authorization: Bearer <token>`. The page shows the header the gateway will send. The scheme can be empty to send the token alone. Not allowed as header names: headers that carry the framing or the identity of the request (`Host`, `Content-Type`, `Cookie`, `Origin`, `User-Agent`, `Accept…`, `Transfer-Encoding`, `Via` and similar), every `Mcp-*` header, and the prefixes `Proxy-`, `Sec-` and `X-Forwarded-`.
8. Choose the certificate settings if the server does not use a publicly trusted certificate, then press **Continue to connection test**.
9. Check the result (see [Connection test](#connection-test)) and press **Create server**.

The server is live at `/mcp/<slug>` and, as with every new server, **nobody can use it yet**. Grant access under **Access** (see [Access](#access)).

## Add a server with OAuth 2

Use this when the remote server signs clients in with OAuth (the usual case for hosted MCP servers). The gateway signs in **once**, as an account of yours at the remote server, and keeps and renews the tokens. All users of the gateway server then share that one sign-in.

Before you start, decide how the gateway gets an OAuth client:

| Situation | What to do |
| --- | --- |
| The authorization server supports **dynamic client registration** (RFC 7591) | Leave **Client ID (optional)** empty. The gateway registers itself, with the redirect URI below. |
| It does not | Register a client at the provider yourself: type **web application** (a **confidential** client if the provider offers it) with the authorization code grant and refresh tokens, and the redirect URI below. Enter its client ID, and its secret if it has one. |

**Redirect URI to allow at the provider:** `<PUBLIC_BASE_URL>/oauth/upstream/callback`, for example `https://gateway.example.com/oauth/upstream/callback`. It is fixed. The form shows it with a **Copy redirect URI** button.

Then:

1. Open the wizard as above, choose **Remote MCP server**, enter **Name**, **Slug** and the **MCP endpoint URL**.
2. Under **Authentication** choose **OAuth 2**.
3. Optional fields: **Client ID (optional)**, **Client secret (optional)** (only with a pre-registered client that has a secret; a secret needs its client ID), **Scopes (optional)** (separated by spaces; empty means the scopes the server asks for).
4. **Continue to connection test.** Before the server exists, the test can only check that the endpoint is reachable and asks for authorization; it warns that you have to authorize after creating it.
5. **Create server.** The done page shows a primary **Authorize** button: **the server cannot be used until you authorize it.**
6. Press **Authorize**, confirm your password and authenticator code, and sign in at the remote server's page. The browser comes back to the server's **Settings** page with a message ("The server is authorized", "Authorization was declined" or "The authorization could not be completed").
7. Run **Test now** on the overview to check the connection.

Who may authorize: an administrator for a shared server, the owner for a server of their own. Nobody else can see or touch the authorization.

Use an account at the remote server that is meant for this: the gateway acts as that account for every user. See [Security](security.md#remote-mcp-servers-passthrough).

## Connection test

The wizard and **Test now** speak MCP to the server with the stored credential:

1. `initialize` (protocol `2025-11-25` offered). The server's name, version and protocol version are read from the answer.
2. `notifications/initialized` and `tools/list`, to count the tools (a failure here is a warning, not an error).
3. `DELETE` of the session the test opened, if the server created one.

The test shows the server name, version, MCP protocol version and the number of tools. It warns when TLS verification is off or the server is reached over plain `http://`. A server that rejects the credential (`401` or `403`), has no endpoint at that path (`404` or `405`), or does not answer like an MCP server fails the test.

For an OAuth server that is not authorized yet (and for the form before the server exists) only reachability is checked. After authorizing, the test uses the stored token. An OAuth server without a usable authorization fails the test and its health check ("Down").

The gateway also checks every enabled server about once a minute, remote servers included.

## How requests are passed through

### Methods and order

| Method | Passthrough server | Tools connector |
| --- | --- | --- |
| `POST` | Forwarded. | Served by the gateway. |
| `GET` | Forwarded (the server's event stream). | `405` after authentication. |
| `DELETE` | Forwarded (ends a session). | `405` after authentication. |
| Any other | `405`. | `405`. |

The order is always: edge checks (`Host`, `Origin`; for `POST` a JSON content type and a body of at most 1 MiB) → **authentication** (the same uniform `401` and the same failure limit for all methods) → the `404` rules (unknown slug, somebody else's own server, disabled or deleted server, token not allowed for it) and the [access rule](#access) → forwarding. A caller without access gets the same `404` as for an unknown slug.

### Request

- The `POST` body is forwarded **byte for byte**, JSON-RPC batches included.
- Only these request headers reach the remote server: `Accept`, `Accept-Language`, `Content-Type`, `Last-Event-ID`, `User-Agent` and every `Mcp-*` header (`Mcp-Session-Id`, `Mcp-Protocol-Version`, …). The gateway adds the credential header and `accept-encoding: identity`.
- **Nothing else is forwarded:** not the gateway token, not cookies, not `X-Forwarded-For` or other proxy and identity headers. A caller cannot set or replace the credential header.
- The gateway keeps **no session state.** `Mcp-Session-Id` belongs to the remote server and passes through unchanged.

Bodies refused with `400` before anything is forwarded:

- not valid UTF-8, or not JSON;
- nested deeper than 64 levels (this applies to every `POST` body of the gateway, tools connectors included);
- passthrough only: an object with a **duplicate key** anywhere, a leading **byte order mark**, or more than **32 `tools/call`** messages in one batch.

The last three exist because the gateway reads the body to find `tools/call` messages for the audit log and the call budget, and the remote server must read the same thing.

### Response

- The upstream **status passes through**, as does the body, which is streamed as it arrives and never buffered as a whole.
- Only these response headers are forwarded: `Allow`, `Content-Type`, `Retry-After` and every `Mcp-*` header. Never forwarded: `Set-Cookie`, `WWW-Authenticate`, `Location`, `Cache-Control` and anything else.
- Every `/mcp/*` response, tools connectors and errors included, carries `Cache-Control: no-store, no-transform`, `X-Accel-Buffering: no`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox` and an `X-Request-Id`.
- A successful (`2xx`) answer with a body must be `application/json` or `text/event-stream`; otherwise the gateway answers `502`. An answer with another status keeps its status and body, but a content type other than those two becomes `application/octet-stream`. `202` and `204` answers without a body pass as they are.

### What the client sees

Gateway-generated errors are JSON-RPC error bodies with a fixed text.

| Situation | Status | Message | Audit outcome of the `tools/call` |
| --- | --- | --- | --- |
| The remote server answers | its own status and body | – | `ok` for `2xx`; `upstream_error` with the status otherwise |
| The remote server answers `401` (in OAuth mode after one refresh and one retry) | `502` | The upstream server rejected the gateway's credentials | `upstream_error`, status 401 |
| OAuth: no usable authorization | `503` | The upstream server is not authorized; authorize it again in the dashboard | `upstream_error` |
| Unreachable, TLS failure, refused address, refused connection | `502` | The upstream server could not be reached | `upstream_error` |
| No response headers within 120 seconds | `504` | The upstream server did not respond in time | `timeout` |
| The remote server redirects | `502` | The upstream server answered with a redirect, which is not followed | `upstream_error` |
| Compressed answer, or a `2xx` body that is not JSON or an event stream | `502` | The upstream server sent an answer the gateway cannot pass on | `upstream_error` |
| The token's request or call budget is spent | `429` with `Retry-After: 60` | Rate limit exceeded. Try again later. | `not_executed`, denied as `rate_limited` |
| Too many open exchanges (see [Limits](#limits)) | `429` with `Retry-After: 10` | Too many open requests; try again later | `not_executed`, denied as `rate_limited` |

The gateway never passes the remote server's `401` on: the credential that failed is the gateway's own, and a `401` would make the client drop its gateway token or start its own OAuth flow. Every other status from the remote server, including `403`, `404` (also for an expired MCP session) and `5xx`, passes through.

## Access

The gateway cannot classify the tools of a remote server, and a tool without a declared risk counts as `destructive`. So access is **all-or-nothing**: a caller reaches a passthrough server only if the policy would allow an unnamed destructive tool. All of these must hold:

- The server is **enabled**, and the token is not restricted to other servers.
- The user holds a **whole-server grant** or a grant up to **destructive** (directly or through a group). The owner of a server of their own needs no grant.
- The server's **risk cap** is **No cap (up to destructive)**.
- The token's risk limit is **No limit** (or destructive).

Anything less is the same `404` as for an unknown slug. In particular:

- **Named-tool grants, read and write level grants and tool switches give nothing.** The dashboard offers only **Whole server** grants for these servers. A narrower grant that exists anyway shows "No effect" in the **Effect** column of the **Access** tab, with the reason; **Edit** turns it into a whole-server grant.
- A **Read only** or **Up to write** token cannot use passthrough servers. The token dialog says so and names the servers it blocks.
- On the **Tools** tab there is no catalogue, no switches and no risk cap. If the cap is below destructive, a warning says that nobody can use the server and offers a button to reset it.

Grant it like destructive access: it needs a fresh confirmation, and the grant panel asks you to type the slug. See [Administrator guide](admin-guide.md#remote-mcp-servers).

Users see such a server as "full access, passed through", or in a "no access" card with the reason (grant too narrow, risk cap, server switched off).

Revocation: new requests are refused at once. Exchanges that are already open end within about a minute, when the gateway re-checks them, and in any case after 30 minutes.

## Audit

Every `tools/call` inside a forwarded `POST` gets one row in the tool-call log **when the exchange ends**, a batch one row per call:

- **Risk: Unclassified** (`null`), decision `allow`, the matched grants (none for an owner).
- Outcome `ok` for a `2xx` answer. The gateway does not read answers, so a tool result with `isError: true`, or a JSON-RPC error inside a `200`, is still `ok`. Other outcomes: `upstream_error` with the upstream status, `timeout`, `cancelled` (client left, or access withdrawn while the answer was open) and `not_executed` with the reason `rate_limited` (one row per refused request).
- The arguments are redacted and hashed like for tools connectors.

**Not audited:** every other MCP method (resources, prompts, `tools/list`, pings, notifications), `GET` and `DELETE`. They are forwarded and counted against the request budget only.

The audit risk filter has no "Unclassified" option yet; filter by server and tool instead.

## Limits

These are fixed in code. They are not environment variables or dashboard settings.

| Limit | Value |
| --- | --- |
| Open exchanges per token (across servers) | 32 |
| Open exchanges per user (all tokens, all servers) | 64 |
| Open exchanges per server | 192 |
| Open exchanges in the whole process | 1024 |
| Lifetime of one exchange | 30 minutes |
| Wait for the remote server's response headers | 120 seconds |
| Re-check of open exchanges against the current access rules | every 60 seconds |
| Request budget per token (every forwarded request, any method) | 300 per minute |
| Call budget per token (every `tools/call`, general budget) | 60 per minute |
| `tools/call` messages in one batch | 32 |
| Request body | 1 MiB |
| JSON nesting depth | 64 |

An open exchange is a request waiting for its answer or an answer still streaming, a `GET` event stream for its whole life. At the lifetime limit a `GET` stream ends cleanly (the client reconnects and is authenticated again) and a `POST` is cut off and recorded as `timeout`. When a token, user, grant or server no longer allows an exchange, a `GET` stream ends cleanly and a `POST` is cut off.

A `tools/call` takes one unit of the general call budget (60 per minute). It never takes from the write budget (10 per minute for write and destructive tools) because the gateway cannot tell whether a remote tool writes. The budgets are kept in the process and are lost on restart.

After a configuration change the gateway builds a new client for the server. A stream that is still open keeps the client it was opened with until it ends.

## OAuth 2

### Discovery

The gateway follows the MCP authorization specification (revisions 2025-06-18 and 2025-11-25) when you press **Authorize**:

1. It sends one unauthenticated request to the MCP URL and reads the `WWW-Authenticate` challenge (`resource_metadata` and `scope`).
2. It fetches the **protected resource metadata** (RFC 9728) from the announced address, else from `/.well-known/oauth-protected-resource` with the path inserted, else from the root well-known address. The metadata's `resource` must be on the same origin and a path prefix of the MCP URL. The **issuer** is the first `https` entry of `authorization_servers`. Without any such metadata, the MCP server's origin is taken as the issuer.
3. It fetches the **authorization server metadata**: RFC 8414 with the path inserted, then OpenID Connect discovery (path inserted, then appended).

Authorization is refused when the issuer in the metadata does not match, an endpoint is not `https`, the `code` response type is missing, the `authorization_code` grant is excluded, or **PKCE `S256` is not announced** (a missing `code_challenge_methods_supported` counts as not announced). A server that publishes no OAuth metadata at all is not supported.

### Client

In this order:

1. The **client ID** you entered, with its **secret** if you entered one (HTTP Basic, or `client_secret_post` when that is all the server offers). Without a secret the gateway acts as a public client.
2. A client the gateway **registered earlier** for this server (kept while the issuer and the redirect URI are unchanged).
3. **Dynamic client registration** (RFC 7591), with the redirect URI above.

If none is possible, the form asks you to enter a client ID. Client ID Metadata Documents are not supported.

For a client you configured, the authorization server is **pinned**: if the server later names a different issuer, authorizing is refused until you **Disconnect** the current authorization. This keeps the client secret from being sent to a server you did not authorize.

### The authorization request

Authorization code with **PKCE S256**, always. The `state` is 256 random bits, stored only as a SHA-256, single use, valid 10 minutes, and bound to the user who started it and to the revision of the server's settings (any settings change in between ends the request). The request carries the `resource` indicator (RFC 8707). The scope is the one you configured, else the challenge's, else the resource's `scopes_supported`. If the authorization server announces it, `iss` (RFC 9207) must be present and match.

Only the signed-in user who started the request can finish it. The callback is a normal dashboard route (`/oauth/upstream/callback`), so the browser needs the session cookie of that user, and `ADMIN_ALLOWED_CIDRS` applies to it.

The dashboard shows only that the authorization failed or was declined, not why. Check the audit log, the remote server's own log, and [Troubleshooting](#troubleshooting).

### Status, tokens and renewal

The **Upstream authorization** card on the server's **Settings** page shows the status and details:

| Status | Meaning |
| --- | --- |
| **Not authorized** | Nobody has authorized yet. Requests get `503`. |
| **Authorized** | The gateway is signed in. The card shows issuer, client, scope, who authorized and when, when the access token expires, the last refresh, and the last error. |
| **Authorization required again** | The stored authorization no longer works. Requests get `503` until somebody authorizes again. |

The gateway reads the stored token for every request. A token valid for more than 60 seconds is used as it is. Otherwise, or after a `401` from the remote server, it is renewed with the refresh token: one renewal per server at a time, and a rotated refresh token is stored. A renewal never changes the server's revision.

- `invalid_grant`, `invalid_client` and `unauthorized_client`, or no refresh token when one is needed, set the status to **Authorization required again**. The tokens are wiped. Authorize again.
- Network errors and `5xx` from the authorization server keep the tokens and the status; the card shows the last error. A token that is still valid is used until it expires.
- If the server issued **no refresh token**, the authorization ends when the access token expires. The card says so.
- A token is bound to the base URL it was issued for. A client that still runs under an old configuration never sends the new server's token to the old one.
- Only bearer tokens are supported. A token response that is not `bearer` (DPoP, for example) is refused.

### What discards the authorization

These changes remove the stored authorization in the same transaction. The server must be authorized again, and nobody can use it until then:

- deleting the server;
- changing the **MCP endpoint URL**, the **Authentication** mode or the **Client ID**;
- any secret rotation or replacement (**Rotate token…**, **Replace client secret…**, or secrets saved together with a settings change);
- deleting the owner of a server of their own (the server goes with them).

Changing the scopes or the TLS settings keeps it. New scopes apply the next time the server is authorized. The **Connection** section warns "Saving discards the stored authorization" and asks for confirmation.

**Disconnect** deletes the authorization and tries to revoke it at the remote server (RFC 7009, best effort). It needs no fresh confirmation. Starting an authorization does.

### Connections and TLS

Discovery, registration, token, renewal and revocation requests use the same upstream dispatcher as the MCP requests: https only, no redirects, 10 seconds, at most 256 KiB, and for a user's own server the public-address rule.

The server's TLS mode applies to every host of these connections, with one exception: **`pinned` applies to the MCP server's origin only**. Other hosts, such as a separate authorization server, use the system trust store. With **custom CA** the CA must therefore also cover the authorization server, or the authorization server must use a public CA that is in the bundle you paste.

For a shared server, the OAuth metadata the remote server publishes decides which hosts the gateway contacts. Admin-managed servers are not restricted, so register only remote servers you trust.

## Day-to-day

**Rotate a token.** **Settings → Credentials → Rotate token…**. For a token server the gateway tests the new token first; if the test fails, the old one stays. Needs a fresh confirmation.

**Replace a client secret.** **Settings → Credentials → Replace client secret…** (OAuth). The new secret is not tested. It discards the authorization, so authorize again. A stored client secret cannot be removed on its own: change the client ID or the authentication mode instead.

**Switch between token and OAuth, or change the endpoint.** **Settings → Connection**. Changing the endpoint needs the credential again, and switching authentication replaces the secrets. Changing the endpoint or replacing secrets needs a fresh confirmation.

**When the person who authorized leaves.** All users act as the account that authorized last. If that person leaves the company or loses access at the remote server, the gateway keeps acting as their account until somebody **disconnects** and authorizes again with an account that is meant for this. Make it an offboarding step. Disabling or deleting the person's gateway account does not end the stored authorization.

**Offboarding a user of the gateway.** Disable the account (tokens stop at once) or remove the grants. Users never see the remote credential, so nothing has to be rotated unless the account at the remote server itself was compromised.

**Reading the activity log.** Filter **Audit log → Tool calls** by server. Rows show the tool name, risk "Unclassified", and the outcome. Only `tools/call` appears.

## Troubleshooting

| Symptom | Possible causes and what to do |
| --- | --- |
| `404` from `/mcp/<slug>` for a caller who should have access | All of the [access rules](#access) must hold. Look at **Access → Effect** (a narrower grant has no effect), the server's risk cap on **Tools**, the token's risk limit (**Read only** and **Up to write** cannot use passthrough servers), the token's server restriction, and that the server is enabled. A user's **My servers** page names the reason in its "no access" card. |
| `502` "The upstream server rejected the gateway's credentials" | Token server: the token was revoked or expired, or the header name or scheme is wrong. **Rotate token…**. OAuth: the remote server rejected even a fresh token; check the scopes, the resource and the account, then authorize again. |
| `503` "The upstream server is not authorized…" | Status is **Not authorized** or **Authorization required again**. Press **Authorize** on the server's **Settings** page. |
| `502` "The upstream server could not be reached" | DNS, firewall, TLS or a refused address. **Test now** shows the step. User's own server: the address must be public. A TLS failure shows the presented certificate. |
| `504` "did not respond in time" | The remote server sent no response headers within 120 seconds. Check the remote server. |
| `502` "…redirect, which is not followed" | The endpoint URL redirects. Enter the final URL. |
| `502` "…an answer the gateway cannot pass on" | The remote server compresses its answers despite `accept-encoding: identity`, or answers a request with a body that is not JSON or an event stream (an HTML error page behind a login, for example). Check the URL. |
| `429` "Rate limit exceeded" | Call budget (60 `tools/call` per minute) or request budget (300 per minute) of that token. Wait; `Retry-After` says how long. |
| `429` "Too many open requests" | Open exchanges per token (32), user (64), server (192) or process (1024). Close streams in the clients. |
| `400` from a client that works against the remote server directly | Duplicate JSON key, a byte order mark, nesting deeper than 64 levels, or more than 32 `tools/call` in a batch. |
| `403`/`404` from the remote server for a call that worked before | Passed through from the remote server. A `404` can mean an expired MCP session: the client has to initialize again. |
| The connection test fails with "The server rejected the credential" | Wrong token, wrong header name or scheme. For OAuth: authorize again. |
| The connection test says "There is no MCP endpoint at this URL" | `404` or `405`: the path is wrong. |
| "Authorization required again" appears by itself | The authorization server refused the renewal (the refresh token was revoked or expired, or the client was removed), or the server issued no refresh token and the access token expired. The card shows the last error. Authorize again. |
| Authorizing fails with "The server does not offer automatic client registration" | Enter the client ID you registered at the provider (and its secret). |
| Authorizing fails with a discovery error (no metadata, issuer mismatch, no PKCE S256, no https endpoint) | The remote server or its authorization server does not meet the [requirements](#discovery). Servers that only follow the 2025-03-26 specification, with default endpoints and no metadata, are not supported. |
| Authorizing says the server "now names a different authorization server" | The pinned issuer of a configured client changed. If that is expected, **Disconnect** and authorize again. |
| The provider shows "redirect URI mismatch" | Register `<PUBLIC_BASE_URL>/oauth/upstream/callback` exactly, with the same scheme, host and port as `PUBLIC_BASE_URL`. |
| Back at the dashboard: "The authorization could not be completed" | The request expired (10 minutes), was used already, or the server settings changed meanwhile; the remote server refused the code; or you were signed in as another user than the one who started it. Start again. |
| The callback shows `403` or a sign-in page | `ADMIN_ALLOWED_CIDRS` or the proxy blocks `/oauth/upstream/callback` for this browser, or the session ended. The path is a dashboard path. |
| Authorization fails with `custom_ca` although the MCP server works | The authorization server is on another host with another CA. The custom CA applies to all hosts of the connection; add the authorization server's CA to the bundle. With `pinned`, other hosts use the system trust store. |
| Streams end after 30 minutes | By design. The client reconnects. |
| Streams stall or buffer behind the proxy | See [Deployment](deployment.md#mcp-streaming-timeouts-body-size). |

## Known limitations

- Client ID Metadata Documents are not supported. Use a configured client ID or dynamic client registration.
- Servers without any OAuth metadata (the 2025-03-26 default endpoints) are not supported.
- DPoP and other non-bearer tokens are refused.
- Only `https://` upstreams.
- Request headers beyond the allow-list are not forwarded. There are no per-server extra headers.
- There is no upstream authentication mode "none".
- One shared authorization or token per server. There are no per-user identities at the remote server.
- Tool facts appear on the **Tools** tab only after **Check the remote server**.
- A stored client secret cannot be removed on its own.
- The audit risk filter has no "Unclassified" option.
- Only `tools/call` is audited.
