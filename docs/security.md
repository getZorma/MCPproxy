# Security

This page is for operators. It says what the gateway protects, what it cannot protect, and what you have to do yourself. Read it before you give agents access to anything that can change state.

Related: [Deployment](deployment.md) (proxy requirements, master key, backups, go-live checklist) · [Architecture](architecture.md) · [Administrator guide](admin-guide.md) · [Proxmox connector](proxmox.md) · [E-mail connector](email.md)

## Summary

- The gateway is an **authorization boundary** between MCP clients and an upstream system. It decides who may call which tool. It cannot decide whether a call is a good idea.
- All users of one server share **one upstream credential**. The gateway is the only thing that keeps them apart. Give that credential the least privilege that works.
- A model can be talked into doing things (**prompt injection**). The gateway can limit the damage with risk caps, read-only tokens and two-step confirmation. It cannot prevent it.
- Tokens are bearer tokens. Whoever holds one can use it until it expires or is revoked.
- Users can add **servers of their own**. Such a server belongs to one user and to nobody else, administrators included, and by default it may only point at addresses on the public internet.

## What the gateway protects

| Area                   | What it does                                                                                                                                                                                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authorization          | Default deny. Grants (per user or group) allow the whole server, tools up to a risk level, or single tools. The server's risk cap, tool switches and a token's limits always win over grants. Every `tools/call` is checked again; `tools/list` shows only what is allowed.         |
| Information leaks      | A tool the caller may not use looks like a tool that does not exist ("Unknown tool"). Every token failure gives the same `401`; every unreachable server gives the same `404`.                                                                                                      |
| Upstream credentials   | Encrypted with AES-256-GCM using a key from `MASTER_KEY_FILE`, bound to the server they belong to. Never sent to the browser, never logged. Wiped when a server is deleted.                                                                                                         |
| Upstream connection    | `https://` only. Certificate verification on by default, with a custom CA or a pinned fingerprint for private certificates. The insecure mode needs a fresh confirmation, is flagged ("TLS unverified") and is audited.                                                             |
| Personal access tokens | 256-bit random secret. Only a SHA-256 hash is stored. Shown once. Expiry is mandatory (default 90 days, maximum 365 unless you change it); rotating a token replaces the secret but keeps its expiry and limits, and an expired token cannot be rotated. Only a service-account token can be made to never expire, and only if **Settings** allow it (off by default). Revocation and disabling a user take effect on the next request. |
| Dashboard accounts     | Passwords are hashed with Argon2id. Two-factor authentication (TOTP) is mandatory for every account. Every password, code and recovery code attempt is counted **before** it is checked, so parallel guesses get no extra tries. A wrong attempt delays the account's next attempt briefly (1 s, doubling up to 8 s; a delay, not a lockout, so knowing a username is not enough to lock its owner out), and failures are limited per address. Five wrong codes end a pending sign-in; five wrong confirmations in a row end the session. Sessions are stored hashed, have idle and absolute timeouts, and use `Secure`, `HttpOnly`, `SameSite=Lax` cookies. Service accounts never get a session. |
| Dashboard requests     | `Host` must be the public host. Non-`GET` requests need a same-origin `Origin` and a CSRF token. Optional IP allow-list (`ADMIN_ALLOWED_CIDRS`) for every dashboard path, including `/login`, `/setup` and `/invite/…`. Content Security Policy with a nonce on every page. |
| Sensitive actions      | Need a fresh password and authenticator code (valid five minutes): widening access (grants at write level and above, raising a server's risk cap, switching write or destructive tools back on, enabling a server again), minting tokens that can use destructive tools and every service-account token, changing the credential or the TLS trust of a server, deleting things. Taking access away never needs it. See [Re-authentication](admin-guide.md#re-authentication). |
| Accountability         | Every tool call and every dashboard change is written to the audit log, with the user, token and source address.                                                                                                                                                                    |
| Users' own servers     | A server a user creates is theirs alone. The owner needs no grant; every limit still applies (enabled, risk cap, tool switches, the token's limits). Nobody else can see, change or call it: not administrators, not through grants or groups. To everybody else it answers like a server that does not exist. Its upstream address (the base URL, or the IMAP and SMTP servers of the e-mail connector) is treated as untrusted: unless private targets are allowed in **Settings**, the gateway refuses to connect it to loopback, link-local (including the cloud metadata address), private, carrier-grade NAT, unique-local and other non-public addresses, when the address is entered and on every connection (the e-mail connector opens its own IMAP and SMTP sockets and applies the same guard to them). |
| Abuse limits           | 60 tool calls per minute per token, 10 of them write or destructive. A budget of failed token attempts per address. Request bodies up to 1 MiB. A 60-second limit per tool call. For users' own servers: a limit of servers per user (10 by default), 20 connection tests per minute and 30 new servers per hour per user.                                                                                                    |

## What the gateway cannot protect

### Prompt injection can only be bounded

An MCP client hands tool output to a language model, and the model decides what to call next. Text that reaches the model can contain instructions. In Proxmox, any person who can name or describe a guest, write a note, set a tag, or produce a task log can put text into the results of read tools such as `pve_guest_list`, `pve_guest_config` or `pve_task_log`. If the model obeys that text, it acts with the **user's** permissions. The same holds for Paperless-ngx: the OCR text, titles and notes of documents come from third parties (letters, invoices, e-mails) and reach the model through `paperless_document_get` and `paperless_document_search`; see [Paperless-ngx connector](paperless.md#prompt-injection-through-documents).

E-mail is the clearest case. Anyone in the world who can send a message to the mailbox can put text in front of the model: the subject, the sender's name, the body, an attachment. The e-mail connector labels every result that contains message data as untrusted (a `notice` field), removes invisible and bidirectional characters, drops hidden HTML and shows addresses as structured data, but it cannot stop a model from obeying a message, and a model that can send, reply or forward can be talked into leaking mail to a stranger. Sending, replying, forwarding and permanent deletion are destructive tools with the two-step confirmation, so an "up to write" grant never reaches them. Read [E-mail connector: Security notes](email.md#security-notes) before you give anyone access to a mailbox.

The gateway checks permissions, not intentions. It cannot tell a legitimate call from an injected one. What you can do:

1. **Give less.** Grant the lowest risk level that does the job. Set the server's **risk cap** to **Up to write** (or **Read only**) unless destructive tools are really needed.
2. **Use read-only tokens for unattended agents.** A token with the **Read only** limit, restricted to one server and with a short expiry, cannot change anything even if the agent is fully compromised. Pair it with a Proxmox token that is read-only as well. An agent that reads mail on its own should never hold a grant that can send.
3. **Switch off tools you never want.** **Tools → Disable all destructive** removes them for everyone.
4. **Keep the two-step confirmation meaningful.** Destructive Proxmox tools, and the e-mail tools that send, reply, forward or delete, return a preview first and act only on a second call with a token. That helps only if a human reads the preview. A model that is allowed to confirm on its own can confirm an injected request too. Run destructive work only in clients that ask the user, and never in unattended agents.
5. **Use protection in Proxmox.** The `protection` flag makes the four destructive tools refuse that guest. The write tools can switch the flag on (`pve_guest_create`, `pve_guest_config_update`) but never off, so a model cannot lift this guard. Also keep in mind that the container feature flag `nesting` widens what a container may do on the host kernel: every such change is flagged in the tool result (`security_notes`) and recorded in the audit log. For e-mail, set **Allowed recipients** on the server so that a successful injection can only send to addresses you named.
6. **Watch the audit log.** Unexpected tools, unusual arguments, or calls outside working hours are visible there.
7. **Mind other tools in the same client.** Anything a model can read through the gateway it can also send somewhere else if the client has a web or email tool. Do not combine access to sensitive systems with tools that send data out in one agent.

### The upstream credential is shared

Every user of a server reaches Proxmox with the same API token. Proxmox sees only that token: its own task log and audit cannot tell your users apart. The gateway's audit log is the record of who did what. The same holds for an e-mail server: every user acts as the one mailbox, the mail server sees a single login, and sent messages all come from the one configured address.

Consequences:

- The gateway is the **only** authorization boundary. Anyone who reaches the stored credential (a database dump together with the master key, a compromised gateway host, an administrator who rotates the credential to one they control) has everything the token can do, without limits from grants.
- Create a **dedicated Proxmox user and a privilege-separated token** with only the privileges the enabled tools need, and nothing else. See [Proxmox connector](proxmox.md#prepare-proxmox). The connection test warns about `root@pam` tokens and about privileges the gateway never needs (`Permissions.Modify`, `User.Modify`, `Sys.Console`, guest-agent exec rights).
- For e-mail, use a **dedicated mailbox** for the assistant and an app password where the provider offers them, not a person's main mailbox, and set **Allowed recipients** if the server may send. See [E-mail connector: Prepare a mailbox](email.md#prepare-a-mailbox).
- Several servers on the same cluster with different tokens give you real separation (for example one read-only server for monitoring, one operations server for the team). Proxmox's own privileges cannot separate "write" from "destructive" for most tools, so the gateway's risk cap and grants are what keep them apart.
- Rotate the token when someone who could read it leaves, and on a schedule. Rotation tests the new secret before it replaces the old one.

### Users' own servers

Every user can create MCP servers of their own (switch it off in **Settings** if you do not want that). Three settings govern the feature: whether users may create servers at all (`user_instances.enabled`), the maximum number per user (`user_instances.max_per_user`) and whether private target addresses are allowed (`user_instances.allow_private_targets`); the [administrator guide](admin-guide.md) names the fields. This section says what the feature means for you as the operator.

**Who can do what**

- Only the owner can see, change, test and call such a server. The administrator role gives nothing here, and there is no way to grant access to another user or a group. Requests from anybody else get the same `404` as for a name that was never used.
- The owner's access is still limited by the server's own risk cap and tool switches (which the owner sets) and by the limits of the token in use (risk limit, list of servers).
- A token can only ever reach servers its user owns or has been granted. A token cannot be limited to somebody else's own server; trying to is answered like an unknown server.
- Disabling a user makes their servers unreachable at once (their tokens stop working) and stops the health checks for them. Deleting a user removes their servers and the stored credentials for good.
- Changing the credential, the base URL or the TLS trust, raising the risk cap, switching write or destructive tools back on and enabling a server again need a fresh confirmation by the owner, exactly as for administrators.

**The gateway as a way into your network (SSRF)**

A user who can make the gateway connect to an address of their choosing could try to reach things only the gateway host can reach: its own loopback services, the cloud provider's metadata service, the database, other hosts of the internal network. The gateway prevents that for users' own servers:

- By default they may only connect to addresses on the **public internet**. Refused are loopback (`127.0.0.0/8`, `::1`), link-local (`169.254.0.0/16` with `169.254.169.254`, `fe80::/10`), private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), carrier-grade NAT (`100.64.0.0/10`), unique-local IPv6 (`fc00::/7`), the unspecified address, multicast, documentation and reserved ranges, and IPv6 forms that embed an IPv4 address (IPv4-mapped, NAT64, 6to4, Teredo).
- The check happens when the URL is entered **and on every connection**. For a host name, the gateway resolves it, refuses it if any of its addresses is not public, and connects to exactly the address it checked. A name that resolves to a public address when the server is created and to an internal one later (DNS rebinding) is refused when it is used. Redirects are never followed.
- A refused address and a name that does not exist produce the same message, so the feature cannot be used to find out which names exist in your internal DNS.
- Servers that administrators create are not restricted: an administrator is trusted to point the gateway at internal systems.

Allowing private targets (`user_instances.allow_private_targets`) lifts the restriction for all users' own servers. Turn it on only if every user of this installation is trusted with network access equal to the gateway host's: with it, any user can make the gateway talk HTTPS to any address the host can reach. Turning it on needs a fresh confirmation and is audited; turning it off takes effect on the next connection, also for servers that already exist.

What remains even with the default:

- A user can make the gateway open HTTPS connections to arbitrary **public** hosts and ports. The connector only speaks its own API and shows generic errors, so little can be learned from that, and connection tests are rate limited per user; still, such traffic comes from your gateway's address. Restrict outbound traffic of the gateway host at your firewall if that matters to you.
- If your internal systems use public addresses, the address check cannot tell them from the internet. Use the firewall, or keep the feature off.
- The check knows the addresses the gateway host itself sees. If an outbound proxy or NAT in front of the gateway rewrites destinations, it is out of the picture.
- **TLS verification off** is available to users for their own servers, with a fresh confirmation, flagged and audited like for administrators. It weakens only that user's own connection (their credential could be read by someone in the path); it does not widen what the gateway can reach, because the address rule applies whatever the TLS mode.

**What administrators can and cannot see**

- Not visible: the server itself (name, address, settings, health), its tool calls, and what was changed. The audit log an administrator sees does not contain tool calls on users' own servers at all.
- Visible in **Admin events**: that a user created, changed or deleted one of their servers (who, when, which kind of change, and an opaque id), and, in a user's token list, how many of a token's servers are private. The number of servers per user is limited by the setting above.
- The separation is enforced by the application. It is not encryption against the operator: whoever has the database and the master key can read everything, as with every other credential the gateway stores (see below). Tell your users so.

### Other limits

- **Tokens are bearer tokens.** There is no OAuth in this version. A leaked token works from anywhere until it expires or is revoked. There is no binding to a device or address.
- **The gateway host is trusted.** If it is compromised, the attacker can read the master key and the database and impersonate everything. Protect the host, the compose file, `secrets/master.key` and the database like you would the credentials themselves.
- **Administrators are powerful.** An administrator can grant access (including to themselves, which is audited), change the risk cap, rotate a server's credential and, after confirming, turn off TLS verification. The administrator role gives no MCP access by itself, but it can give it to itself. That applies to the servers administrators manage; on a user's own server the role gives nothing, and it cannot be granted. Keep the number of administrators small and review **Admin events**.
- **Tool results are not inspected.** The gateway passes results to the client unchanged (shortened to fit a size budget). It does not scan them for secrets or injected instructions.
- **One replica.** Rate limits, confirmation tokens and caches live in the process. Do not run several replicas.
- **The reverse proxy is part of the security boundary.** The gateway trusts the client address and host name that your proxy sets. A proxy that appends instead of overwrites `X-Forwarded-For` lets clients forge their address. See [Deployment](deployment.md#forwarded-headers-overwrite-never-append) and **Settings → Proxy diagnostics**.
- **The updater service is root on the host, and it is on by default.** Updates from the dashboard run through the `updater` service, which holds the Docker socket. It accepts only two requests from the app (status; update to the newest release), is not published, and starting an update needs a fresh confirmation of password and code. An attacker who controls the app could still ask it to install the newest release, but nothing else. Who controls the Docker socket controls the host, so if that is not acceptable, switch it off on the server with `./setup.sh --no-updater` (`./setup.sh --updater` switches it on again). See [Deployment](deployment.md#updates-from-the-dashboard).
- **The default deployment exposes the dashboard if you let it.** Expose only `/mcp/*` publicly and keep the dashboard private if you can.
- **The dashboard allow-list includes the sign-in pages.** `ADMIN_ALLOWED_CIDRS` applies to every dashboard path, `/login`, `/setup` and `/invite/…` included. People outside the allowed networks cannot sign in, accept an invitation, finish an `admin-recover` link, or create and rotate their own tokens; they get `403`. Their existing tokens keep working on `/mcp/*`, which the allow-list does not cover. Give such users a VPN or another allowed network, or let an administrator create tokens for service accounts on their behalf.

## Token handling

For users:

- One token per client and device, with a name that says where it lives.
- Limit each token to the servers it needs, and use **Read only** or **Up to write** whenever the work allows it. Creating or rotating a token with **No limit** (or limited to destructive) needs a fresh confirmation; a limited token is the safer default.
- Give tokens an expiry. Prefer weeks over a year.
- Never paste a token into chats, tickets, source code or screenshots. If you use a file such as `.cursor/mcp.json` or `.vscode/mcp.json`, keep it out of version control or use the environment variable or prompt variants of the snippets.
- Revoke a token the moment it may have leaked, and when a laptop is lost. Rotate tokens to replace a secret without changing its settings; the expiry stays the same, so rotation never extends a token's life.
- Check **My tokens** now and then: an unfamiliar "last used" address or a token you do not recognise means revoke it.

For operators:

- Review users' tokens on their page (last use, address, restrictions) and revoke unknown ones.
- Use **service accounts** for automation: an administrator creates their tokens (always with a fresh confirmation; the token is shown once). Keep **Allow service-account tokens that never expire** off unless a client cannot handle expiry, and then revoke such tokens when they are no longer needed.
- Disable the accounts of people who leave. Their tokens stop working at once and their sessions end.
- Set **Maximum token lifetime** in **Settings** to what you are willing to accept.
- Keep tokens out of proxy access logs: do not log request headers (the `Authorization` header holds the token).
- A token that turns up in a public place is compromised: revoke it, look in the audit log for what it did, and rotate the upstream credential if it was a powerful one.

## Two-factor authentication and recovery

- Every account needs an authenticator app (TOTP, six digits, 30-second steps). It cannot be switched off. Each code works only once.
- At enrollment the user gets **10 recovery codes**. Each works once, in place of the authenticator code. They are shown once; users must store them offline. Regenerating them (**Security**) replaces all old ones and needs a fresh confirmation.
- Sensitive actions ask for password and code again. A recovery code is accepted there as well.
- A user who loses the phone and the codes asks an administrator for **Reset two-factor**. That removes the authenticator and codes and ends all sessions. The administrator has to confirm their own identity first. Verify the person before you do it.
- Authenticator seeds are encrypted with the master key. If the key is lost, nobody can sign in with their authenticator any more: every account needs a two-factor reset (the only administrator through `admin-recover`) and every server needs its credential entered again. The application never replaces a missing key with a new one while encrypted data exists; it refuses to start instead.
- The **only** administrator can be recovered only from the host: the operator command `admin-recover` resets the authenticator, ends the sessions and prints a one-time, 30-minute link to set a new password (audited as `user.admin_recovery` with a system actor; tokens stay valid unless `--revoke-tokens`). Whoever can run it already has the database credentials and the master key, the trust level of the first-run setup code. Keep at least two administrators anyway, and store the recovery codes offline. See [Lost password or authenticator of the only administrator](admin-guide.md#lost-password-or-authenticator-of-the-only-administrator).
- Keep the clocks of the gateway and of users' devices in sync (NTP).

## What is logged

**Audit log** (in the database, shown in the dashboard, kept for the retention period, 90 days by default):

- Every `tools/call`: time, user and username, token id, source address, client name, server, tool, risk, allowed or denied and why, the matched grants, **redacted arguments** (values under secret-looking keys and credential-like values are replaced; capped at 4 KB), a SHA-256 of the arguments, outcome, upstream status, duration and result size.
- Every dashboard change: actor, action, target, and the before and after of changed fields. Secrets are never part of it. The audit entry is part of the same database transaction as the change.
- Tool calls on a user's own server and the changes to it are recorded the same way, but they are shown to the owner only (on the server's activity page). Administrators see of the changes that they happened, without name and details, and nothing of the calls. A call by somebody else to such a server is recorded like a call to a server that does not exist.
- Exports of the audit log and the retention purge.

**Not in the audit log:** tool results (only their size), `tools/list` requests, sign-ins and failed sign-ins, and anything that is not a `tools/call`. A `tools/call` with an invalid token is recorded as denied, but a flood of invalid tokens from one address is rate limited and not recorded.

**Application log** (standard output, JSON lines): start-up, configuration problems, job results and errors. It does not contain tokens, passwords, `Authorization` headers or API credentials. Keep it that way in your proxy: do not log request headers or bodies.

The audit log holds personal data (usernames, addresses, client names, tool arguments that may name hosts and people). For e-mail servers the arguments of a send or a draft are recorded, within the 4 KB cap, so recipients, subject and the beginning of the body are in the log; message content that read tools return is not stored (see [E-mail connector: Security notes](email.md#what-the-audit-log-holds)). Set the retention period to what your policy allows, treat CSV exports as sensitive, and restrict who is an administrator.

## Operator checklist

The full list is in the [go-live checklist](deployment.md#go-live-checklist). The points that matter most for security:

- The proxy overwrites `X-Forwarded-For` and forwards the public `Host`; `TRUSTED_PROXY_HOPS` matches reality.
- The dashboard is not public (or is limited by IP), and `/api/health/*` is not reachable from the internet.
- `MASTER_KEY_FILE` is an absolute path to a 32-byte key with mode `0400`, backed up **apart** from the database.
- The first administrator was created before the dashboard was exposed; recovery codes are stored offline; a second administrator exists.
- E-mail servers use a dedicated mailbox with an app password, **Allowed recipients** is set where sending is on, and nobody who reads untrusted mail unattended holds a grant that can send.
- Every server uses a least-privilege Proxmox token, certificate verification is on (custom CA or pinned fingerprint at worst), and the risk cap is as low as the use case allows.
- Users' own servers are switched off if you do not need them; private targets for them are not allowed unless every user is trusted with the gateway host's network access; outbound traffic of the gateway host is limited at the firewall where that matters.
- Unattended agents use **Read only** tokens limited to one server.

## Reporting a vulnerability

> **TODO (owner):** this section is a placeholder. Before the repository is promoted, fill in how to report a security issue privately: a contact address or the repository's private vulnerability reporting, what to include, and the response you commit to. Add a `SECURITY.md` at the repository root if you want GitHub to show it.

Until then, do not open a public issue for a vulnerability.
