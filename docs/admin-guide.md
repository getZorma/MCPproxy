# Administrator guide

This guide is for the people who run the gateway's dashboard: first-run setup, MCP servers, users, groups, access, audit and settings. Installing the gateway and its reverse proxy is covered in [Deployment](deployment.md). Design decisions are in [Architecture](architecture.md).

Related: [User guide](user-guide.md) · [Proxmox connector](proxmox.md) · [E-mail connector](email.md) · [Paperless-ngx connector](paperless.md) · [Microsoft 365 Mail connector](m365-mail.md) · [PatchMon connector](patchmon.md) · [Remote MCP server connector](remote-mcp.md) · [Security](security.md)

Contents: [Concepts](#concepts) · [First run](#first-run) · [Create a server](#create-a-server) · [Server pages](#server-pages) · [Remote MCP servers](#remote-mcp-servers) · [User-owned servers](#user-owned-servers) · [Users](#users) · [Groups](#groups) · [Permissions](#permissions) · [Re-authentication](#re-authentication) · [Audit log](#audit-log) · [Settings](#settings) · [Proxy diagnostics](#proxy-diagnostics) · [Troubleshooting](#troubleshooting)

Examples use `gateway.example.com` (the gateway) and `pve.example.com` (a Proxmox node).

## Concepts

- **Server.** One connection to one upstream system, for example a Proxmox VE cluster or one mailbox. You create it from a **connector** by entering the upstream address and a credential: a base URL and an API token for Proxmox VE, the IMAP and SMTP servers and a password for e-mail, a URL and a token or an OAuth sign-in for a remote MCP server. Every server has its own endpoint `https://gateway.example.com/mcp/<slug>`.
- **Tool.** One operation the connector offers, for example `pve_guest_start`. Each tool has a **risk level**: `read` < `write` < `destructive`. A tool without a declared risk counts as `destructive`. A **Remote MCP server** has no tool list of its own: the gateway passes requests to an MCP server that already exists, cannot classify its tools, and so treats all of them as `destructive` (see [Remote MCP servers](#remote-mcp-servers)).
- **Grant.** Gives a user or a group access to a server: the whole server, every tool up to a risk level, or single tools. Access is denied unless a grant allows it.
- **Caps.** The server's **risk cap**, the per-tool **switches**, and a token's **risk limit** and **server restriction**. Caps always win over grants.
- **Token.** A personal access token that a user creates (for a service account, an administrator creates it). Clients send it as `Authorization: Bearer <token>`. It never grants more than its account's own access.
- **Administrator role.** Manages the dashboard only. It gives **no** MCP access. An administrator who wants to use a server needs an explicit grant (the dashboard offers **Grant to myself**, and the grant is audited as a self-grant).
- **User-owned server.** A server a user created for themselves under **My servers**. It belongs to that user alone: no administrator, group or grant can see, use or change it. See [User-owned servers](#user-owned-servers). Everything else in this guide is about the shared servers administrators manage.

The request path: a client calls `/mcp/<slug>` with its token. The gateway checks the token, the server, the caps and the grants, lists or calls only permitted tools, writes every tool call to the audit log, and talks to the upstream system with the server's stored credential.

## First run

The gateway is empty at first. The first administrator is created with a one-time setup code that the server prints to its log.

1. Start the gateway (see [Deployment](deployment.md) for Docker, or the [README](../README.md) for development). Read the log:

   ```sh
   docker compose -f compose.prod.yaml logs app
   ```

   Look for this block:

   ```text
   ========================================================================
     FIRST-RUN SETUP
     Open https://gateway.example.com/setup and enter this one-time setup code:

         XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-X

     Valid until 2026-01-01T12:30:00.000Z. Restart the server for a new one.
   ========================================================================
   ```

2. Open `/setup` on your gateway address and enter the code, a username (3 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit, the same rule as for every other account) and a password.
   - The code is valid for 30 minutes. Five wrong attempts invalidate it. In both cases restart the server to get a new code.
   - The password needs at least 12 characters, must not be a very common password and must not contain your username.
3. You are taken to the authenticator setup. Scan the QR code with a TOTP app, enter the six-digit code, and **save the 10 recovery codes**. They are shown once. Two-factor authentication is mandatory for every account and cannot be turned off.
4. You are signed in and land on **Servers**.

Once an administrator exists, `/setup` answers "not found". Do the first-run setup before you open the dashboard to anyone else.

Store the recovery codes offline, and make a second administrator account soon. If the only administrator loses the password or the authenticator, the operator can recover the account from the host with the `admin-recover` command (see [Lost password or authenticator of the only administrator](#lost-password-or-authenticator-of-the-only-administrator)).

## Create a server

**Servers → New server** (or **Create your first MCP server**) starts a wizard with four steps: **Connector**, **Configure**, **Test**, **Done**.

### 1. Connector

Choose a connector. There are six: **Proxmox VE** (33 tools), **E-mail (IMAP/SMTP)** (15 tools), **Paperless-ngx** (13 tools), **Microsoft 365 Mail** (17 tools), **PatchMon** (7 tools) and **Remote MCP server** (an MCP server that exists already; no tool list of its own). Before you continue, prepare what the connector signs in with: an API token in Proxmox (see [Proxmox connector](proxmox.md#prepare-proxmox)), a mailbox with an app password (see [E-mail connector](email.md#prepare-a-mailbox)), an API token of a dedicated Paperless-ngx user (see [Paperless-ngx connector](paperless.md#prepare-paperless-ngx)), an app registration with Exchange permissions (see [Microsoft 365 Mail connector](m365-mail.md#prepare-microsoft-365)), or a PatchMon API credential (see [PatchMon connector](patchmon.md#prepare-patchmon)). For the remote MCP server see [Remote MCP servers](#remote-mcp-servers).

### 2. Configure

| Field                   | Meaning                                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Name**                | Shown in the dashboard. You can rename it later.                                                                                                                                                                                            |
| **Slug**                | The last part of the endpoint: `/mcp/<slug>`. 3 to 48 characters: lower-case letters and digits, with single hyphens between them. `new` is reserved. **It cannot be changed later and is never reused, even after the server is deleted.** |
| **Base URL**            | The Proxmox API address, for example `https://pve.example.com:8006`. `https://` is required. Port 8006 is used when you give none. `/api2/json` is added for you.                                                                           |
| **API token ID**        | `user@realm!tokenname`, for example `mcp-gateway@pve!gateway`.                                                                                                                                                                              |
| **API token secret**    | The secret Proxmox showed once when you created the token. It is encrypted at rest and never shown again.                                                                                                                                   |
| **Connection security** | How the gateway checks the TLS certificate of the upstream server. See below.                                                                                                                                                               |

The slug is part of every client's configuration. Choose it with care: `proxmox-lab` rather than `test1`.

#### E-mail servers

The table above describes a Proxmox server. An e-mail server takes the same **Name**, **Slug** and **Connection security**, and instead of the base URL and API token it asks for the IMAP server, port and encryption, an optional SMTP server, port and encryption, the username, the from address and name, an optional list of allowed recipients, whether to save sent messages, the Sent and Drafts folders and the **Password**. Every field is explained in [E-mail connector: Settings](email.md#settings). Two things to decide before you continue:

- Leave **SMTP server** empty if the assistant should only read and organise mail. The send, reply and forward tools then refuse to run.
- Use a dedicated mailbox and an app password, and set **Allowed recipients** if the server may send. See [E-mail connector: Security notes](email.md#security-notes).

The **Connection security** setting applies to both the IMAP and the SMTP connection. Pinning a fingerprint only works when both servers present the same certificate: see [E-mail connector: TLS](email.md#tls).

#### Connection security (TLS)

These options only concern the connection from the gateway to the upstream server, not the connection from users to the gateway.

| Mode                               | What the gateway checks                                                                                             | Use it when                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **System trust store** (default)   | The certificate chains to a CA in the system trust store; host name and expiry match.                               | The server has a certificate from a public or already trusted CA.                                                 |
| **Custom CA certificate**          | The chain leads to the CA certificate (PEM) you paste; host name and expiry still match.                            | The server uses a private CA, such as the Proxmox CA. This is the best choice for Proxmox's default certificates. |
| **Pinned certificate fingerprint** | The server's certificate has exactly the SHA-256 fingerprint you give. Chain, host name and expiry are not checked. | A single self-signed certificate, and you cannot use its CA. Update the fingerprint on every certificate renewal. |
| **Do not verify (insecure)**       | Nothing. Found under **Dangerous**.                                                                                 | Only for a short test on a network you control.                                                                   |

"TLS unverified" is the badge the dashboard shows next to a server in **insecure** mode, and a banner on **Servers** lists such servers. With verification off the traffic is encrypted, but the gateway cannot tell whether it talks to the real server. Anyone on that network path can read the API token and send commands, including destructive ones. Creating a server in this mode, or switching to it later, needs a fresh confirmation and an explicit acknowledgement.

Plain `http://` is refused, with one exception: a [remote MCP server](remote-mcp.md#plain-http) with token authentication may use an `http://` URL. The gateway does not read `NODE_TLS_REJECT_UNAUTHORIZED`.

A test that fails with "does not speak TLS on this port" (`ERR_SSL_WRONG_VERSION_NUMBER`) is no certificate problem, and no TLS mode fixes it: the server answers with plain HTTP on that port. Check the port in the URL, or use the server's https port.

### 3. Test

The wizard connects to the upstream server with the settings you entered. **Nothing is saved yet.** The checklist shows five steps (the same rows for every connector; the descriptions are for Proxmox, see [E-mail connector: Connection test](email.md#connection-test) for e-mail):

| Step                       | Passes when                                                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DNS and TCP connection** | The host resolves and accepts a connection.                                                                                                                 |
| **TLS certificate**        | The certificate is accepted under the chosen mode ("Not verified (insecure mode)" in insecure mode).                                                        |
| **Authentication**         | Proxmox accepts the API token.                                                                                                                              |
| **Privileges**             | The token's permissions could be read. The result says how many of the connector's tools the token can use, for example "The token can use 27 of 31 tools". |
| **Server version**         | The version was read.                                                                                                                                       |

A passing test also shows facts (for Proxmox the version, cluster name, whether the cluster is quorate and node counts) and **warnings**. Warnings do not block creation, but read them. These are the Proxmox warnings; the e-mail warnings are in [E-mail connector: Warnings](email.md#warnings).

| Warning                                                                                                            | Meaning                                                                                 |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Token belongs to `root@pam`                                                                                        | Create a dedicated user with only the roles the tools need.                             |
| Token holds `Permissions.Modify`, `User.Modify`, `Sys.Console`, `VM.GuestAgent.Unrestricted` (PVE 8: `VM.Monitor`) | The token can do much more than the gateway needs. Remove the privilege.                |
| Proxmox VE older than 8.x                                                                                          | The connector targets 9.x; 8.x is best effort.                                          |
| Cluster status could not be read                                                                                   | The token lacks `Sys.Audit` on `/`. `pve_cluster_status` will not work.                 |
| The token cannot run any tool                                                                                      | Fix the token's privileges.                                                             |
| TLS verification is disabled                                                                                       | Shown in insecure mode, with the certificate the server presented. Consider pinning it. |

If the test fails on the certificate, the wizard shows the presented certificate (issuer, subject, valid-until date and SHA-256 fingerprint) with three buttons: **Pin this certificate**, **Use a custom CA instead** and **Turn off verification…**. Compare the fingerprint with the one on the server before you pin it. Other failures (network, authentication, timeout) show the reason in the failed step.

With a passing test, press **Create server**. After a failed test you can still choose **Create without a passing test**, for example when the upstream is temporarily down.

### 4. Done

The server is live at its endpoint, and **nobody can use it yet (0 grants)**. Use **Grant access** to open the access editor, or **Grant to myself** to give your own account access. Users then create tokens and connect: see the [User guide](user-guide.md).

New servers start with all tools switched on and no risk cap. Review **Tools** (below) before you grant access.

## Server pages

Click a server in **Servers**. The list shows health, state, enabled tools and your own access as the number of tools per risk level (for example "19 read · 0 write · 1 destructive"). The server page has five tabs.

### Overview

The endpoint (with a copy button), connector, upstream address (the URL, or the IMAP and SMTP hosts and ports), certificate mode, state, how many tools are switched on, the risk cap and the creation date.

**Health.** The gateway tests every enabled server about once a minute and records the result (an e-mail server every 15 minutes, because each test is a login; see [E-mail connector](email.md#connection-test)). Status is **Healthy**, **Down**, **Not checked** or **Disabled**. **Test now** runs the same checklist as the wizard on the stored server and shows facts, warnings and the tools the token cannot fully use.

**Connect a client** shows configuration snippets for the supported clients with a placeholder instead of a token.

### Tools

- **Risk cap.** The highest risk level that can run on this server, whatever the grants say: **Read only**, **Up to write**, or **No cap (up to destructive)**. Tools above the cap are marked "Blocked by the risk cap". Lowering the cap takes effect at once and needs no confirmation; raising it re-activates every grant above the old cap and needs a fresh confirmation.
- **Tool switches.** Every tool has a switch. A tool that is switched off is hidden from everyone and cannot be called, whatever the grants say. Switching a write or destructive tool back on needs a fresh confirmation; read tools and switching off do not.
- **Disable all destructive** switches off every destructive tool in one step (**Enable all destructive** brings them back, after a fresh confirmation).
- **Check token permissions** runs the connection test and marks each tool as allowed, partly allowed (some objects or some arguments only, with the missing privilege) or not allowed for the Proxmox token. For an e-mail server it shows which tools the mailbox and the servers cannot fully support, such as sending without an SMTP server. It changes nothing.

Tools that a new gateway version adds are switched on by default. After an upgrade, look at this tab and at the grants that cover whole servers or risk levels.

### Access

Who may use this server. See [Permissions](#permissions) for the model. **Add grant** opens a side panel:

- **User or group.** Pick one.
- **Scope.** **Full server** (every tool, including tools added later), **Up to risk level** (Read, Write or Destructive; includes tools added later) or **Custom tools** (a fixed list, stored as one grant per tool; later tools are not included).
- **Expires (optional).** The last day the grant works, in UTC.
- A summary line shows how many tools the grant allows and how many users it reaches.

The table lists each grant with its scope, how many tools it covers, the highest risk and the expiry. Expired grants stay listed, marked "expired", until you remove them. Editing a grant changes its scope or expiry; removing it takes access away at once and needs no extra confirmation.

Grants at write level or above need a fresh confirmation (see [Re-authentication](#re-authentication)). A grant that includes destructive tools also asks you to type the server's slug; a **Full server** grant always counts as destructive. The panel warns when you grant access to your own account.

### Activity

A summary of the last 24 hours (**Allowed**, **Denied**, **Errors**), the latest 25 calls to this server, and a link to the [audit log](#audit-log) filtered to this server.

### Settings

- **Name.** Rename the server. The slug stays.
- **Connection.** Change the server address: the base URL of a Proxmox server, or the IMAP or SMTP host or port of an e-mail server (the other settings of an e-mail server, such as the from address, can be changed without this; loosening the allowed recipients needs a fresh confirmation, but not the password). Because the stored credentials are only trusted for the old address, you must enter them again: the API token ID and secret, or the mailbox password. Needs a fresh confirmation.
- **Credentials.** **Rotate credentials…** replaces the API token (for an e-mail server, the mailbox password). The gateway tests the new secret first. If the test fails, the current secret stays in use. Needs a fresh confirmation. The page shows when the secret was last rotated. Create the new token in Proxmox first and delete the old one afterwards; for e-mail, create the new app password first and revoke the old one afterwards.
- **TLS verification.** Change the certificate mode, the CA or the pinned fingerprint. Changes apply to the next request. Any change needs a fresh confirmation, because these settings decide which server receives the API token. After a failed TLS check the page offers the fingerprint the server presented (**Use this fingerprint**).
- **Availability.** **Disable server** is the emergency stop. From the next request the endpoint answers `404` to everyone, including holders of valid grants. Nothing is deleted: grants and tokens stay, and **Enable server** brings it back (after a fresh confirmation, because every grant works again at once). Disabled servers also disappear from users' **My servers**.
- **Delete server.** Wipes the stored credentials and stops the endpoint for good. The slug stays reserved forever, so no client can end up on a different system under the same address. The audit history is kept. You must type the slug and confirm your identity.

## Remote MCP servers

The **Remote MCP server** connector registers an MCP server that already exists. The gateway passes requests to it one to one and swaps the credentials: the caller's gateway token is checked and removed, the server's own credential is added. The full reference, with every limit and error, is in the [Remote MCP server connector](remote-mcp.md) page; this section is the administrator's task list. Read [Security](security.md#remote-mcp-servers-passthrough) first.

### Add one

**Servers → New server → Remote MCP server → Continue.** Enter **Name**, **Slug** and the **MCP endpoint URL** (the full `https://` address including the path), then choose how the gateway authenticates:

- **Access token.** Paste the **Token**. Open **Advanced: header name and scheme** only if the server does not expect `Authorization: Bearer <token>`.
- **OAuth 2.** Optionally enter **Client ID**, **Client secret** and **Scopes**. Leave the client ID empty to let the gateway register itself (dynamic client registration); otherwise register a client at the provider and allow the **Redirect URI** the form shows (**Copy redirect URI**): `<PUBLIC_BASE_URL>/oauth/upstream/callback`.

**Continue to connection test**, then **Create server**. The test reads the server's name, version, MCP protocol version and tool count with the stored credential (for OAuth, before the server exists, it only checks that the endpoint is reachable).

### Authorize (OAuth only)

The done page shows **Authorize**. Press it, confirm your password and code, and sign in at the remote server. You are sent back to the server's **Settings** page. **The server cannot be used until it is authorized**: requests get `503`.

- One authorization per server, shared by all its users. An administrator authorizes a shared server; nobody else can see or touch it. Use an account at the remote server that is meant for this, with the least privilege that works.
- The **Upstream authorization** card on **Settings** shows **Not authorized**, **Authorized** or **Authorization required again**, with issuer, client, scope, who authorized and when, token expiry, last refresh and last error. **Authorize again** replaces the authorization; **Disconnect** removes it (everybody loses access until it is authorized again; no fresh confirmation needed).
- The browser of the person who authorizes must be allowed to reach `/oauth/upstream/callback`. It is a dashboard path, subject to `ADMIN_ALLOWED_CIDRS` and your proxy rules.
- **Authorization required again** means the remote server refused to renew the access token. Authorize again.

### Grant access

On the **Access** tab only **Whole server** grants are offered. A user reaches a remote server only if **all** of these hold:

- the user has a whole-server grant (or a grant up to destructive), directly or through a group;
- the server is enabled and its risk cap is **No cap (up to destructive)**;
- the token in use has no risk limit and is not restricted to other servers.

Anything less is the same `404` as for an unknown server. Read and write grants, single-tool grants and tool switches give nothing here: the **Effect** column of the table says "Full access, passed through" or "No effect", with the reason, and **Edit** turns a narrower grant into a whole-server one. A grant needs a fresh confirmation and asks you to type the slug. Treat it like destructive access: the person acts at the remote server with the shared credential and the gateway cannot restrict what they call.

The **Tools** tab has no tool list, no switches and no risk cap. **Check the remote server** shows the server's name, version, protocol and number of tools. If the cap is below destructive, a warning says nobody can use the server and offers a button to reset it.

### What users see

**My servers** shows the server as "full access, passed through", or in a "no access" card with the reason (grant too narrow, risk cap, server switched off). Tokens limited to **Read only** or **Up to write** cannot use it; the token dialog says so. The **Connect** page tells users to use their gateway token, never the remote credential.

### Change it

- **Settings → Connection** changes the endpoint, the authentication mode and the OAuth settings. A change of the endpoint, the authentication mode or the client ID **discards the stored authorization**: the page warns "Saving discards the stored authorization" and asks for confirmation. Scope and TLS changes keep it.
- **Settings → Credentials**: **Rotate token…** (token servers; the new token is tested first) or **Replace client secret…** (OAuth; not tested, and the authorization is discarded). Both need a fresh confirmation. A stored client secret cannot be removed on its own: change the client ID or the authentication mode.
- TLS: the mode applies to all hosts of the connection; `pinned` applies to the MCP server only, so with **Custom CA** an authorization server on a public CA needs that CA in the bundle too.

### Offboarding and re-authorizing

All users act through one upstream identity (the token, or the account that authorized last). When the person who authorized leaves, **Disconnect** and **Authorize** again with an account that is meant for this. Disabling their gateway account does not end the authorization. To take access away from a user, remove their grants or disable the account; open streams end within about a minute, and at the latest after 30 minutes.

### Reading the activity log

**Activity** and **Audit log → Tool calls** list every `tools/call` on a remote server with the risk **Unclassified**. The outcome is **OK** for every `2xx` answer, also when the tool reported an error inside it: the gateway does not read answers. Other MCP methods (resources, prompts, `tools/list`) pass through unaudited. Authorizing and disconnecting appear in **Admin events** as `instance.oauth_authorize` and `instance.oauth_disconnect`.

## User-owned servers

Besides the shared servers you manage, every person can create MCP servers of their own under **My servers → Create my own server**, with the same connectors, wizard and caps (see the [User guide](user-guide.md#your-own-servers)). You decide in **Settings → User-owned servers** whether they may, and how many.

Such a server belongs to its owner alone:

- **Administrators have no rights on it.** It does not appear in **MCP servers**, on user pages, in the audit filters or anywhere else in the administration, and its pages and `/mcp/<slug>` answer `404` to everyone but the owner, including administrators. The administrator role cannot change that.
- **Grants are refused.** Nobody but the owner can use it; there is no **Access** tab, and the gateway refuses any grant on it. The owner needs no grant. The server's own caps (enabled, risk cap, tool switches) and the token's limits still apply.
- **Its slug** is a prefix the owner chooses (or the connector name) followed by eight random characters, for example `proxmox-k3x9q2ab`, so users cannot guess or collide with each other's endpoints.
- **Its audit trail is private.** Tool calls on it are not listed in **Audit log → Tool calls**. Configuration changes appear in **Admin events** as `user_instance.*` (who, when, which action) without the server's slug or the change; the owner sees the details on the server's **Activity** tab.
- **Deleting the user deletes their servers** for good, with their credentials and configuration. Disabling the user stops their tokens and therefore every use of their servers.

What you can still do: switch the feature off, lower the limit, keep private network targets blocked, disable or delete the user, and revoke the user's tokens on their user page. A token restricted to a user-owned server shows only "1 other" in its restrictions.

Users can add a **Remote MCP server** of their own as well. Then the gateway sends that user's requests (JSON of their choosing, within their token's request budget) to a public host they name, and an OAuth sign-in contacts the hosts the server's metadata names; the public-address rule covers all of these requests. Restrict outbound traffic of the gateway host at your firewall if that matters to you. A user's own remote server needs no grant, but the same caps apply: risk cap **destructive**, and a token without a lower risk limit.

### Private network targets

By default a user-owned server may only connect to **public** addresses. The gateway refuses base URLs that point at loopback (`127.0.0.0/8`, `::1`), private (RFC 1918, unique-local `fc00::/7`), link-local (`169.254.0.0/16`, including cloud metadata endpoints, and `fe80::/10`), CGNAT, multicast or other non-public addresses. It checks the address when the server is saved or tested, and again on every connection, against the resolved IP, so DNS tricks and redirects cannot get around it.

**Allow private network targets for user-owned servers** lifts that rule. Turn it on only if every user may reach every system on the gateway's networks: anyone with an account can then point a server at internal hosts, the gateway host itself, or a metadata service, and use the gateway to probe or call them with credentials of their choosing. Turning it on needs a fresh confirmation; turning it off applies to new connections at once. Shared servers you create yourself are not affected by this setting.

## Users

**Users** lists accounts and filters them by search, role, status and kind. **New user** creates one.

| Field        | Meaning                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------- |
| **Username** | 3 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit. Unique.                  |
| **Email**    | Optional. For contact only.                                                                                     |
| **Kind**     | **Person** signs in to the dashboard. **Service account** has no password and no sign-in; it holds grants and tokens that an administrator creates for it. |
| **Role**     | **User** or **Administrator**. Service accounts are always users.                                               |

### Invite links

Creating a person shows an **invite link**. Send it to them through a channel you trust. Users need the dashboard to accept the invite and to create tokens, so if you restrict the dashboard by IP (at the proxy or with `ADMIN_ALLOWED_CIDRS`), those addresses must include your users, for example through a VPN. Only the `/mcp/*` endpoints can be public. The link works once and expires after 24 hours. The person sets a password and enrolls an authenticator (see the [User guide](user-guide.md#accept-your-invite)). The link is shown only now; you can create a new one at any time.

**New invite link** on a user's page is also the password reset. It replaces any earlier link. The old password stays valid until the link is used; using it signs the user out everywhere.

### User page

The page shows profile data, tokens (with last use and address; you can revoke them, and create them for a service account), group memberships and **Effective access**: which tools the user may use on each server and where the access comes from. Use it to answer "why can or can't this person do X?". Servers the user created for themselves are not shown (see [User-owned servers](#user-owned-servers)).

Actions on the page:

| Action                                         | Effect                                                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Make administrator** / **Make regular user** | Changes the role. Demoting ends the person's sessions. Needs a fresh confirmation.                                                                                                                            |
| **Disable** / **Enable**                       | A disabled account cannot sign in, its sessions end, and its tokens stop working. Grants are kept. Changing an administrator's status needs a fresh confirmation.                                             |
| **New invite link**                            | Password reset. For an administrator it needs a fresh confirmation.                                                                                                                                           |
| **Reset two-factor**                           | Removes the authenticator and all recovery codes and ends all sessions. The person enrolls again at the next sign-in. Always needs a fresh confirmation.                                                      |
| **Delete user**                                | Removes the account with its tokens, sessions, memberships, direct grants and the servers the user created for themselves. Audit entries stay. Type the username; needs a fresh confirmation. Disable the account instead if you want to keep the history. |

The gateway always keeps one administrator who can sign in. Disabling, demoting or deleting the last one is refused with "This is the last administrator who can sign in", and an administrator who cannot sign in cannot be removed while no other administrator can ("No other administrator can sign in, so this administrator cannot be removed"). Create or promote another administrator first.

### Tokens for service accounts

A service account never signs in, so an administrator creates its tokens: on the account's page, **Tokens → Create token** (name, expiry, servers, risk limit, like a personal token). Creating one always needs a fresh confirmation, because whoever holds the token acts as that account. The token is shown **once**; copy it into the client's configuration. The page lists the account's tokens with last use and address; **Revoke** stops one immediately. People create their own tokens under **My tokens**; administrators cannot create tokens for them.

A service-account token expires like any other, at most **Maximum token lifetime** from now. If **Settings → Allow service-account tokens that never expire** is on (off by default; turning it on needs a fresh confirmation), the dialog also offers **Never expires**. Personal tokens always expire. Creating and revoking are recorded as `token.create` and `token.revoke` in the admin audit log, with the owner.

## Groups

A group gives the same access to several people. **Groups → New group** takes a name and an optional description.

On the group's page:

- **Members**: **Add member** opens a dialog that shows what the membership would give (which servers, up to which risk). Adding a member to a group whose grants reach write level or above needs a fresh confirmation, like the grant itself would. Removing a member needs none.
- **Grants**: what the group may use across servers. Grants are managed on each server's **Access** tab (select the group as the subject).
- **Delete group**: removes its grants and memberships.

A user's access is the union of their own grants and the grants of all their groups.

## Permissions

### Rules

- Access is **denied by default**. Nothing is allowed without a matching grant.
- Grants only **add**. There are no deny rules.
- A user's rights are the **union** of their direct grants and the grants of every group they belong to.
- A grant covers one of: the **whole server**, **every tool up to a risk level**, or **one named tool**.
- Optional **expiry**: after the end of the day (UTC) the grant stops counting.
- **Caps always win over grants.**

### How a call is decided

For every `tools/call` the gateway checks, in this order, and stops at the first failure:

1. The token is valid (not missing, malformed, unknown, expired or revoked, and its user is active).
2. The server exists, is enabled, and the token is not restricted to other servers.
3. The tool exists on the connector.
4. The tool is switched on for this server.
5. The tool's risk is within the **server's risk cap**.
6. The tool's risk is within the **token's risk limit**.
7. At least one unexpired grant (direct or through a group) covers the tool.

For a **remote MCP server** the gateway has no tool to look at: access is decided as for one unnamed destructive tool, which only a whole-server grant, a grant up to destructive, a server cap of destructive and a token without a lower limit satisfy (see [Remote MCP servers](#remote-mcp-servers)). A caller that fails it gets the same `404` as for an unknown server.

`tools/list` shows exactly the tools that pass. A refused call is answered like an unknown tool ("Unknown tool") so that a client cannot discover what exists. The audit log records the real reason (see below).

### Example 1: an operations group

Goal: the team "ops" may look at everything and run routine operations on `proxmox-lab`, but must not destroy anything.

1. **Groups → New group**: `ops`. Add the team members.
2. `proxmox-lab` → **Access → Add grant**: user or group `ops`, scope **Up to risk level**, **Write**. Confirm your identity.
3. Optional belt and braces: `proxmox-lab` → **Tools** → set the risk cap to **Up to write**.

Result: the members can use the 19 read tools and the 9 write tools (start, shutdown, reboot, snapshot, backup, clone, migrate, config update, create). The 5 destructive tools (`pve_guest_stop`, `pve_snapshot_rollback`, `pve_snapshot_delete`, `pve_backup_delete`, `pve_guest_delete`) are not in their tool list. With the risk cap at **Up to write**, nobody can use them even if someone adds a destructive grant by mistake.

### Example 2: one engineer may also stop and delete

Goal: Alex is in `ops` and may additionally hard-stop guests, on `proxmox-lab` only.

1. Raise the server's risk cap to **No cap (up to destructive)**. With the cap at **Up to write** the next grant would have no effect.
2. `proxmox-lab` → **Access → Add grant**: user `alex`, scope **Custom tools**, tick `pve_guest_stop`. Because it is destructive, type `proxmox-lab` to confirm. Confirm your identity.

Result: Alex gets everything `ops` has, plus `pve_guest_stop` (union of grants). Everyone else in `ops` is unchanged. Even Alex still goes through the two-step confirmation of the tool, and Alex's own tokens can be limited further (a token with **Up to write** never sees destructive tools).

### Example 3: read-only token for an unattended agent

Goal: a monitoring agent that lists guests and tasks and must never change anything.

1. Create a user `monitor-agent` of kind **Service account**. It cannot sign in, so nobody has a password or authenticator to lose for it.
2. `proxmox-lab` → **Access → Add grant**: user `monitor-agent`, scope **Up to risk level**, **Read**. No confirmation needed beyond the grant (read level).
3. On the user page of `monitor-agent`: **Tokens → Create token**, **Only for selected servers**: `proxmox-lab`, **Risk limit**: **Read only**, with an expiry. Confirm with your password and code; copy the token, it is shown once.
4. Put the token into the agent's configuration.

Result: the agent sees only the 19 read tools. Even if someone later grants the account more, the token cannot go above read. If the token leaks, revoke it.

Use a Proxmox API token with read-only privileges as well (see [Proxmox connector](proxmox.md#option-a-read-only)), so the upstream limit matches.

### Example 4: a team may read and file mail but not send

Goal: the team "support" may read the shared mailbox, mark messages, move them into folders and prepare drafts on `mail-support` (an e-mail server), but must never send or delete permanently.

1. **Groups → New group**: `support`. Add the team members.
2. `mail-support` → **Access → Add grant**: user or group `support`, scope **Up to risk level**, **Write**. Confirm your identity.
3. Optional belt and braces: `mail-support` → **Tools** → set the risk cap to **Up to write**.

Result: the members can use the 5 read tools and the 5 write tools (list folders, list, read and search messages, read attachments and threads, mark, move, copy, create folders, save drafts). The 5 destructive tools (`email_message_send`, `email_message_reply`, `email_message_forward`, `email_message_delete`, `email_folder_delete`) are not in their tool list. Moving a message to the Trash folder with `email_message_move` is still possible, and reversible. Drafts are saved in the mailbox for a person to review and send from a mail program. See [E-mail connector: Sending and the two-step confirmation](email.md#sending-and-the-two-step-confirmation).

### Example 5: one user may also send

Goal: Alex is in `support` and may additionally send, reply and forward, on `mail-support` only, and only to the company's own addresses.

1. Raise the server's risk cap to **No cap (up to destructive)**. With the cap at **Up to write** the next grant would have no effect.
2. Set **Allowed recipients** in the server's **Settings → Connection** to `example.com`. Adding a list to a server that has none needs no fresh confirmation; later loosening it (removing it, or adding a domain or address) does, but not the mailbox password. It applies to everyone who can send on this server.
3. `mail-support` → **Access → Add grant**: user `alex`, scope **Custom tools**, tick `email_message_send`, `email_message_reply` and `email_message_forward`. Because they are destructive, type `mail-support` to confirm. Confirm your identity.

Result: Alex gets everything `support` has, plus the three sending tools (union of grants). `email_message_delete` and `email_folder_delete` stay off for Alex. Every send goes through the two-step confirmation, and the recipients must be at `example.com`. Give people who send a client that shows them the preview. See [E-mail connector: Security notes](email.md#security-notes) before you let a model that reads untrusted mail send anything.

### How the caps interact

Think of the effective tool list as the tools that pass every filter:

| Filter                      | Set by            | Effect                                                     |
| --------------------------- | ----------------- | ---------------------------------------------------------- |
| Tool switch                 | Admin, per server | A switched-off tool is gone for everyone.                  |
| Server risk cap             | Admin, per server | Tools above the cap are gone for everyone.                 |
| Token risk limit            | User, per token   | Tools above the limit are gone for that token.             |
| Token server restriction    | User, per token   | The token does not work on other servers at all (404).     |
| Grants (direct plus groups) | Admin             | Only tools covered by at least one unexpired grant remain. |

Some consequences:

- A grant for a tool above the server's cap has no effect until the cap is raised. Raising the cap does not need a fresh confirmation, so treat it as a sensitive setting.
- A tool switched off stays unavailable even for users with a **Full server** grant.
- A user's token can be narrower than the user, never wider.
- Switching a tool on again, or raising a cap, immediately brings back the access that grants already allow.
- Changes take effect on the next request; there is no cache to wait for.

The denial reasons in the audit log: **Token not valid**, **Server unavailable**, **Token not allowed for this server**, **Unknown tool**, **Tool switched off on the server**, **Above the server's risk cap**, **Above the token's risk cap**, **No matching grant**, **Rate limited**.

## Re-authentication

Some actions need a fresh **password and authenticator code** ("Confirm it's you"). A confirmation counts for five minutes for every action that needs one. You can use a recovery code instead of the authenticator code. Five wrong confirmations in a row sign you out.

The reason: these actions widen access, change which server receives a credential, or cannot be undone. Raising the risk cap, switching a tool back on or enabling a server immediately re-activates every existing grant that the cap, the switch or the stop had blocked. A stolen session cookie alone must not be enough to do them.

| Area            | Needs a fresh confirmation                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Servers         | Creating a server in insecure TLS mode; changing the server address (the base URL, or an IMAP or SMTP host or port); rotating credentials; saving secrets together with a change of the connection settings; changing any TLS setting; deleting a server; raising the risk cap; switching a write or destructive tool back on (one or in bulk); enabling a disabled server; starting an OAuth authorization of a remote MCP server (**Authorize**). Disconnecting an authorization needs none. |
| Access          | Adding or extending a grant at write level or above (a grant that includes destructive tools also needs the slug typed); adding a member to a group whose grants reach write level or above. |
| Users           | Creating an administrator; changing anyone's role; disabling or enabling an administrator; resetting an administrator's password; deleting a user; resetting two-factor; creating a token for a service account. |
| Settings        | Lowering the audit retention; allowing service-account tokens that never expire; allowing private network targets for user-owned servers.                                                   |
| Your own tokens | Creating or rotating a token without a risk limit (or with the destructive limit); regenerating recovery codes.                                                                              |

No confirmation is needed to take access away or to stop things: removing a grant, removing a group member, disabling a server (the emergency stop), switching tools off, lowering the risk cap, revoking tokens, disabling a regular user.

## Audit log

**Audit log** has two tabs. Times are UTC.

**Tool calls.** Every `tools/call` through the gateway, allowed or denied: time, user, server, tool, risk, decision, outcome and duration. Open a row for details: request id, token id, source IP, client name, user id, upstream status, result size, the deny reason and matched grants, and the redacted arguments with their SHA-256.

- Denied calls are recorded too, including calls with an invalid token or an unavailable server (when the request was a `tools/call`).
- `tools/list` is not recorded.
- Arguments are stored redacted: values under keys that look secret (`password`, `token`, `secret`, `authorization`, `key` and similar) and values that look like credentials are replaced by `[REDACTED]`. A SHA-256 of the full arguments is kept. Stored JSON is capped at 4 KB.
- Results are not stored, only their size.
- On a remote MCP server (see [Remote MCP servers](#remote-mcp-servers)) the risk is **Unclassified**, and only `tools/call` is recorded, when the exchange ends. The outcome is **OK** for every `2xx` answer; a tool result with an error inside a `200` is still **OK**. The risk filter has no "Unclassified" option, so filter by server.
- Outcomes: **OK**, **Tool error** (the upstream answered, and the answer concerns this call: invalid arguments, not found, not permitted for this object, conflict), **Upstream error** (the server could not be reached, refused the stored credential, failed the TLS check, or answered with an unexpected error), **Timed out**, **Not executed** (denied, rate limited), **Cancelled**. **Upstream status** is the HTTP status the upstream answered with, when there was an answer.
- A flood of invalid tokens from one address is rate limited and not recorded, so it cannot fill the log.

**Admin events.** Every change made in the dashboard: who (actor), what (action), the target, and the change (before and after, never secrets). Examples: `instance.create`, `instance.set_tls`, `grant.create`, `grant.self_granted`, `user.set_role`, `user.reset_totp`, `instance.oauth_authorize` and `instance.oauth_disconnect` (upstream OAuth of a remote MCP server), `user.admin_recovery` (the `admin-recover` command; actor `operator (admin-recover)`), `token.create`, `token.rotate`, `token.revoke` (all three with the token's name as the target and its id in the details), `user.sessions_revoke_all` (signed-in sessions and unfinished sign-ins counted separately), `settings.update`, `system.update` (an update started from the dashboard), `audit.export`. Sign-ins and failed sign-ins are not part of the log. The event is written in the same transaction as the change: if the event cannot be written, the change does not happen.

**Filters.** Tool calls: **User** (exact name), **Server**, **Tool** (exact name), **Risk**, **Decision** (allow or deny), **Outcome**, **Time range** (last hour, 24 hours, 7 days, 30 days, or custom **From** and **To**). Admin events: **Actor**, **Action** (exact), **Time range**. Filters are in the URL, so you can bookmark or share a filtered view.

**Export.** **Export CSV** downloads the current tab with the current filters (up to 1,000,000 rows). The export is itself recorded as `audit.export`. Cells that start with `=`, `+`, `-` or `@` are prefixed with an apostrophe so spreadsheets show them as text.

**Retention.** A daily job deletes audit rows older than the retention period (default 90 days, minimum 30). It records an `audit.purge` event with the counts. Export what you need to keep before you shorten the period.

**Copy to a log server.** The operator can have every tool call sent to a syslog server such as Graylog as well (`SYSLOG_HOST`, see [Deployment](deployment.md#syslog-graylog)). That copy also contains calls on users' own servers, and their arguments unless **Settings → Record tool arguments** is off.

**Arguments switched off.** With **Settings → Record tool arguments** off, a call's details say "Not shown: recording of tool arguments is off" instead of the arguments, for older calls as well; the SHA-256 is still shown.

Users see their own calls under **My activity**, without deny reasons.

## Settings

**Settings** has these parts. Changes apply without a restart, and each one is recorded as `settings.update`.

**Sessions, tokens and retention**

| Setting                | Default  | Range             | Meaning                                                                                       |
| ---------------------- | -------- | ----------------- | --------------------------------------------------------------------------------------------- |
| Idle session timeout   | 30 min   | 1 to 1440 minutes | A dashboard session ends after this long without activity.                                    |
| Maximum session length | 12 h     | 1 to 720 hours    | A session ends this long after sign-in. Must not be shorter than the idle timeout.            |
| Default token lifetime | 90 days  | 1 to 3650 days    | Preselected when someone creates a token. Must not exceed the maximum.                        |
| Maximum token lifetime | 365 days | 1 to 3650 days    | No token can live longer. Existing tokens keep their expiry.                                  |
| Audit log retention    | 90 days  | 30 to 3650 days   | Older audit rows are deleted for good by a daily job. Lowering it needs a fresh confirmation. |
| Allow service-account tokens that never expire | Off | on / off | Lets administrators choose **Never expires** for a service account's token. Personal tokens always expire. Turning it on needs a fresh confirmation; turning it off does not change existing tokens. |
| Record tool arguments | On | on / off | Stores the arguments of every tool call (secrets redacted) and shows them in the audit log, on the **Activity** pages and in the CSV export, and sends them to the syslog server. For e-mail servers that is recipients, subject and the beginning of the text of every sent message. Off: new calls keep only a SHA-256 of their arguments, nothing goes to the syslog server, and the arguments of older calls are hidden everywhere as well (they stay stored until the retention period removes them). Turning it back on shows them again and needs a fresh confirmation. |

**User-owned servers**

| Setting                                                | Default | Range       | Meaning                                                                                                                                                                                                   |
| ------------------------------------------------------ | ------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Let users create their own servers                     | On      | on / off    | Every person may create servers under **My servers**. Turning it off only stops new ones: existing user-owned servers keep working and their owners can still change or delete them.                     |
| Servers per user                                       | 10      | 1 to 100    | How many servers one person may own at a time; deleted ones do not count. Lowering it keeps existing servers but blocks new ones above the limit.                                                        |
| Allow private network targets for user-owned servers   | Off     | on / off    | Lets user-owned servers connect to loopback, private and link-local addresses. Read [Private network targets](#private-network-targets) first. Turning it on needs a fresh confirmation.               |

**Deployment** (read-only): the public base URL, the version and commit if the image provides them, and whether the database schema is up to date ("Migrations pending" means the application is newer than its database).

**Updates** (security note: the updater service that makes this work holds the Docker socket, which is in effect **root on the host**. It is on by default; switch it off with `./setup.sh --no-updater` on the server, and updates are then only made with `./setup.sh update`): the installed and the newest published version, the release notes, and **Update to …**, which installs the newest version (database backup, new images, restart; a minute or two of downtime) after you confirm password and code. A dot on **Settings** in the sidebar shows that a newer version exists. If the updater service is switched off or cannot be reached, the section says how to update on the server instead (`./setup.sh update`). See [Deployment](deployment.md#updates-from-the-dashboard) for how it works and what you trust it with. Starting an update is recorded as `system.update`.

**Proxy diagnostics**: see below.

## Proxy diagnostics

The gateway relies on the reverse proxy for the client address and the host name (see [Deployment](deployment.md#reverse-proxy-requirements)). **Settings → Proxy diagnostics** shows what the application derives from the request that loaded the page. **Open Settings through your normal public address**, not through `localhost`.

| Check                                            | What it shows and what to do                                                                                                                                                                                                                                     |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Client IP seen by the app**                    | Your real address should appear here. A private or loopback address means the proxy forwards its own address or `TRUSTED_PROXY_HOPS` counts too many proxies. "Unusable" or "unknown" means `X-Forwarded-For` is missing or does not match `TRUSTED_PROXY_HOPS`. |
| **X-Forwarded-For as received**                  | The raw header. More entries than hops are expected only when a client sends its own header and the proxy appends; the proxy should overwrite.                                                                                                                   |
| **Trusted proxy hops**                           | The configured `TRUSTED_PROXY_HOPS`. `0` means the app cannot know client addresses.                                                                                                                                                                             |
| **Host header**, **Host matches the public URL** | Must match the host in `PUBLIC_BASE_URL`. The proxy must forward the original `Host`.                                                                                                                                                                            |
| **Public URL uses https**                        | If not, session cookies are not marked `Secure`. Only acceptable for local development.                                                                                                                                                                          |

Each check is shown as **OK**, **Check** (warning), **Problem** or **Info**, and the header shows how many things need attention. Wrong client addresses make rate limits, audit rows and `ADMIN_ALLOWED_CIDRS` unreliable, so fix them before go-live.

## Troubleshooting

### A client gets 401 or 404 from `/mcp/<slug>`

The gateway answers the same way for every token failure and for every reason a server is not reachable, so a caller cannot probe your setup.

| Response                                                    | Possible reasons                                                                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401` with `WWW-Authenticate: Bearer error="invalid_token"` | No `Authorization: Bearer` header, a mistyped or truncated token, an unknown, expired or revoked token, or a disabled user.                                   |
| `404`                                                       | The slug does not exist (or has a typo), the server is disabled or deleted, the token is restricted to other servers, the user has no grant on the server, or the server is someone else's own server. On a remote MCP server also: the user's grant is narrower than the whole server, the server's risk cap is below destructive, or the token's risk limit is below destructive. |
| `403`                                                       | The `Host` does not match `PUBLIC_BASE_URL`, or a browser `Origin` is not in `MCP_ALLOWED_ORIGINS`.                                                           |
| `405`                                                       | The client sent `GET` or `DELETE` to a server of a built-in connector. Only `POST` works there. (Remote MCP servers forward `GET` and `DELETE`.)             |
| `413`, `415`                                                | Body over 1 MiB, or the `Content-Type` is not `application/json`.                                                                                             |
| `429`                                                       | Too many invalid tokens from one address; or, on a remote MCP server, the token's call or request budget or the cap on open requests is reached (`Retry-After` says how long). |
| `502`, `503`, `504` on a remote MCP server                  | The gateway could not get a usable answer: `502` the remote server rejected the gateway's credential, could not be reached, redirected, or answered in a form that cannot be passed on; `503` an OAuth server is not authorized (authorize it again); `504` no answer headers within 120 seconds. See [Remote MCP server connector](remote-mcp.md#troubleshooting). |

Authentication is checked first, so a wrong token gives `401` even for a slug that does not exist. Find the real reason in **Audit log → Tool calls**: filter by user, and read **Decision**, the deny reason and the token in the row details. Only `tools/call` requests are recorded. Quick checks: the user's **Effective access** panel, the token's restrictions under **My tokens** (or on the user page), and whether the server is enabled.

A tool that is missing from `tools/list`, or answers "Unknown tool", is filtered by a cap, a switch or a missing grant (see [How a call is decided](#how-a-call-is-decided)).

### The connection test fails

| Step failed              | Typical message | What to do |
| ------------------------ | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DNS and TCP connection | "Could not reach Proxmox VE (ECONNREFUSED)", "The request to Proxmox VE timed out." | Check the base URL, port (8006 unless given), firewall and DNS from the gateway host. |
| TLS certificate | "The Proxmox VE certificate is not trusted (SELF_SIGNED_CERT_IN_CHAIN)." plus the presented certificate | Pin the certificate, use a custom CA, or fix the certificate. See [TLS for self-signed certificates](proxmox.md#tls-for-self-signed-certificates). |
| TLS certificate (pinned) | "The Proxmox VE certificate does not match the pinned fingerprint." | The certificate was renewed or replaced. Check it, then update the fingerprint. |
| Authentication | "Proxmox VE rejected the API token." | Check the token ID (`user@realm!name`) and secret. Rotate the credentials. |
| Privileges | "Permission denied by Proxmox VE: …" | Give the token more privileges (see [Proxmox connector](proxmox.md#prepare-proxmox)). With privilege separation, the **user** needs the roles as well as the token. |

A host name that is not in the certificate fails like any other certificate error. Use the name that is in the certificate, or a custom CA whose certificate covers it.

### The connection test fails (e-mail servers)

The connector tests the IMAP server first and then the SMTP server (if one is set). A failure of the SMTP server starts with "SMTP: ". The dashboard shows the message in the row of the checklist that matches the kind of failure (network, certificate, authentication). See [E-mail connector: Connection test](email.md#connection-test).

| Typical message                                                                                                                                                                   | What to do                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Could not reach the IMAP server (ENOTFOUND)." / "(ECONNREFUSED)." / "The IMAP server did not answer in time (ETIMEDOUT)." (the same for the SMTP server)                         | Check the host name, the port and the firewall from the gateway host. Outgoing connections to ports 993, 143, 465 or 587 are often blocked.                                                          |
| "The TLS handshake with the IMAP server failed (…). An administrator has to check the instance TLS settings and the port."                                                        | The port and the encryption setting do not belong together, for example **tls** on port 143. Use 993 with **tls**, or 143 with **starttls** (SMTP: 465 with **tls**, 587 with **starttls**).         |
| "The IMAP server did not complete STARTTLS. The connection was closed before login because the password must not be sent unencrypted. Check the port and the encryption setting." | The server did not offer STARTTLS, or the port expects TLS from the start. Check the port and the **encryption** setting. There is no unencrypted fallback.                                          |
| "The IMAP server certificate is not trusted (SELF_SIGNED_CERT_IN_CHAIN). An administrator has to check the instance TLS settings." plus the presented certificate                 | Use a custom CA, the system trust store with the host name the certificate was issued for, or a pin. See [E-mail connector: TLS](email.md#tls).                                                      |
| "The IMAP server certificate does not match the pinned fingerprint. An administrator has to check the instance TLS settings."                                                     | The certificate was renewed or replaced. Check it, then update the fingerprint.                                                                                                                      |
| "SMTP: The SMTP server smtp.example.com presents a different certificate than the pinned one (…). One pin covers both servers; …"                                                 | IMAP and SMTP present different certificates, and one pin cannot cover both. Use a custom CA or the system trust store.                                                                              |
| "The IMAP server rejected the username or password. An administrator has to check the instance credentials."                                                                      | Check the username (often the full address) and the password. If the provider uses app passwords, enter an app password, and make sure password sign-in for IMAP is allowed. Rotate the credentials. |
| "SMTP: The SMTP server rejected the username or password. An administrator has to check the instance credentials."                                                                | The same login is used for SMTP. Some providers need SMTP sign-in to be allowed separately.                                                                                                          |
| "Logged in to imap.example.com, but the mailbox has no INBOX."                                                                                                                    | The account has no INBOX under this login. Check that it is the right account.                                                                                                                       |

Warnings of a passing test (missing Sent or Drafts folder, no UIDPLUS, unrestricted recipients) are explained in [E-mail connector: Warnings](email.md#warnings).

At run time, the same problems reach users as error results and appear in the audit log as **Upstream error**, for example "The Proxmox VE certificate is not trusted (SELF_SIGNED_CERT_IN_CHAIN). An administrator has to check the instance TLS settings." The health status on **Servers** goes to **Down** and the overview shows the last error.

### "This is the last administrator who can sign in"

You tried to disable, demote or delete the only administrator who can sign in. Promote or create another administrator first, make sure they can sign in (accepted the invite, enrolled an authenticator), then retry.

### Lost password or authenticator of the only administrator

If another administrator exists, they use **Reset two-factor** (lost authenticator) or **Reset password** (lost password) on your user page.

If you are the only administrator, or no other administrator can sign in, whoever runs the deployment recovers the account on the host with the `admin-recover` command. It needs shell access to the application container (or, in development, to the repository with its `.env`): the same access that reads the database credentials, the master key and the first-run setup code. Nothing about it is reachable over the network.

```sh
# Docker Compose deployment
docker compose -f compose.prod.yaml exec app node /app/admin.mjs admin-recover your-username

# Development checkout
pnpm admin-recover your-username
```

The command, in one transaction:

- checks that the account is an active administrator (anything else, including an unknown name, is refused with the same message and nothing is changed),
- removes the authenticator and all recovery codes,
- ends every dashboard session of the account, including half-finished sign-ins,
- writes the event `user.admin_recovery` to the admin audit log, with the operator as a system actor,
- prints a one-time link that is valid for **30 minutes**. Running the command again replaces the previous link.

Open the link in a browser that can reach the dashboard (mind `ADMIN_ALLOWED_CIDRS`), set a new password, then enroll a new authenticator and save the new recovery codes, exactly as after an invitation. The link is a credential: it is printed only to your terminal, never to the server log; do not paste it into tickets or chats.

Personal access tokens of the account stay valid: they are credentials of MCP clients, losing a password or a phone does not expose them, and revoking them would break those clients. If you suspect the account itself was compromised, add `--revoke-tokens` to revoke all of them as well.

### The server does not start: `MASTER_KEY_FILE`

`MASTER_KEY_FILE` must be an **absolute** path. A relative path is refused at start because the server changes its working directory, so the path would silently point somewhere else. The messages:

- Application: `MASTER_KEY_FILE: must be an absolute path, got "./secrets/master.key" (the server changes its working directory, so a relative path would point elsewhere)`
- Container entrypoint: `MASTER_KEY_FILE must be an absolute path (got ./secrets/master.key)`, `MASTER_KEY_FILE (…) is not readable by uid 1000`, `MASTER_KEY_FILE must contain exactly 32 bytes (found …)`.

Fix the variable (in Docker it is `/run/secrets/master_key`, set in the compose file) and restart.

The start is also refused, and nothing is changed, when the key does not fit the database:

- `Start-up refused: the master key file … (MASTER_KEY_FILE) does not exist, but the database holds secrets and TOTP seeds encrypted with key k1-….` The key file is missing or `MASTER_KEY_FILE` points to the wrong place. Restore the file with the named key id from your backup.
- `Start-up refused: MASTER_KEY_FILE (…) holds key k1-…, but the stored secrets were encrypted with key k1-….` The file holds a different key (for example after restoring a database next to a new key). Put the original key in place.
- `Start-up refused: the master key file … does not exist. The database holds no encrypted data yet, so this is a fresh install: create the key first …` Only in the container, which never generates a key: create it as described in [Deployment](deployment.md#master-key).

Outside the container (`pnpm dev`, `pnpm start`) a missing key file is generated, with the warning **"A NEW MASTER KEY WAS GENERATED AT …"**, but only while the database holds no encrypted data at all (no server credential, no authenticator). Back that file up: it encrypts every server credential and every authenticator seed.

### First-run and sign-in messages

| Message                                                                                        | Meaning                                                                                    |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| "The setup code has expired or was used up. Restart the server to get a new one from its log." | The code is valid for 30 minutes and five wrong attempts.                                  |
| "This setup code is not correct."                                                              | Typo. Copy the code exactly as printed in the log.                                         |
| "Username, password or code is not correct."                                                   | Shown for every failed sign-in so it does not reveal which part was wrong.                 |
| "Too many attempts. Try again in N seconds." (or minutes)                                      | Too many failed attempts from your address. Wait as long as it says. |
| "Username, password or code is not correct." right after a mistake, with the right password     | After every failed attempt the account waits a moment (1 second, doubling up to 8) before it accepts the next one, and an attempt in that time fails the same way. Wait a few seconds. Five wrong codes in a row end the sign-in; start again with the password. |
| "This invitation link is not valid any more. Ask an administrator for a new one."              | The link expired (24 hours), was used, or was replaced by a newer one.                     |
| "Confirm your password and authentication code to continue."                                   | The action needs a fresh confirmation (see [Re-authentication](#re-authentication)).       |
| 421 "Misdirected Request" on the dashboard                                                     | `Host` is not the public host. Fix the proxy and `PUBLIC_BASE_URL`.                        |
| 403 "Forbidden" on the dashboard                                                               | The address is not in `ADMIN_ALLOWED_CIDRS`, or a form was posted from a different origin. |

If codes keep failing, check the clock of the gateway host and of the authenticator device. Both must be in sync.
