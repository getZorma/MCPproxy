<img src="assets/icon.svg" width="64" height="64" alt="">

# zorma-mcptools

A self-hosted MCP gateway with a web dashboard.

MCP clients such as Claude Code, Cursor or VS Code need credentials for the systems they work with. Handing every user or agent a shared API token for, say, a Proxmox cluster gives them all the same rights and leaves no record of who did what. This gateway sits in between. An administrator enters the upstream credential once. Users get **personal tokens** and **grants**: per server, up to a risk level, or per tool. The gateway shows each client only the tools its token may use, checks every call again, and writes every call to an audit log.

One Next.js app serves the dashboard and the MCP endpoints. MySQL 8.4 stores everything. The built-in connectors are **Proxmox VE**, **E-mail (IMAP/SMTP)**, **Paperless-ngx**, **Microsoft 365 Mail** and **PatchMon**; a sixth kind of server registers an **existing remote MCP server** and passes requests through to it.

## Features

- **MCP servers from connectors.** An admin creates a server by entering the upstream address and a credential (for Proxmox a base URL and an API token, for e-mail the IMAP and SMTP servers and a password). A connection test (DNS/TCP, TLS, authentication, privileges, version) runs before anything is saved. Every server gets its own endpoint `/mcp/<slug>`. The gateway tests each enabled server about once a minute.
- **Proxmox VE connector.** 33 tools: 19 read, 9 write, 5 destructive. Works with both virtual machines (KVM/QEMU) and containers (LXC), including creating them. Destructive tools use a two-step confirmation (preview, then a short-lived token). See [docs/proxmox.md](docs/proxmox.md).
- **Remote MCP servers.** Register an MCP server that already exists (Streamable HTTP, `https://`) with a static token or an OAuth 2 sign-in; with a static token, plain `http://` works too. The gateway checks and removes the caller's token, adds the server's own credential and forwards the request unchanged. It cannot see or classify the remote tools, so access is all-or-nothing (a whole-server grant), and only `tools/call` is audited. See [docs/remote-mcp.md](docs/remote-mcp.md).
- **User-owned servers.** If the administrators allow it (on by default, 10 per user), every user can add servers of their own under **My servers**. Only the owner can see, use or change them; administrators, groups and grants cannot reach them. By default they may only target public addresses, which keeps users from reaching the gateway's internal network.
- **E-mail connector.** 15 tools: 5 read, 5 write, 5 destructive. Reads and organises one mailbox over IMAP (folders, messages, attachments, flags, move, copy, drafts) and optionally sends over SMTP. Both connections are always encrypted. Sending, replying, forwarding and deleting use the two-step confirmation, and everything that comes out of a message is labelled as untrusted content. See [docs/email.md](docs/email.md).
- **Paperless-ngx connector.** 13 tools: 6 read, 5 write, 2 destructive. Search and read documents, file them (tags, correspondent, type, custom fields, notes), upload, change many at once, manage labels. Destructive tools use the same two-step confirmation. See [docs/paperless.md](docs/paperless.md).
- **Microsoft 365 Mail connector.** 17 tools: 6 read, 6 write, 5 destructive. Read, search, file and send mail in Exchange Online user and shared mailboxes through Microsoft Graph, with rights per mailbox, recipient rules, text from PDF/DOCX attachments and mail bodies kept out of the audit log. See [docs/m365-mail.md](docs/m365-mail.md).
- **PatchMon connector.** 7 tools: 6 read, 1 destructive. Which Linux hosts need (security) updates or a reboot, which stopped reporting, the packages, reports and agent jobs of one host, an estate-wide summary, and removing decommissioned hosts with the two-step confirmation. See [docs/patchmon.md](docs/patchmon.md).
- **Grants and caps.** Users and groups get grants per server: the whole server, every tool up to a risk level (`read` < `write` < `destructive`), or single tools, with an optional expiry. Per server there is a risk cap and a switch for every tool. Access is denied by default; caps win over grants.
- **Personal access tokens.** Bearer tokens with a mandatory expiry, an optional risk limit and an optional restriction to chosen servers. Shown once, stored as a hash, revocable and rotatable (rotation keeps the expiry). Administrators create the tokens of service accounts.
- **Roles.** `admin` manages the dashboard and has no MCP access by itself; `user`. Accounts are people or service accounts (no sign-in; tokens for automation).
- **Two-factor authentication for everyone.** TOTP is mandatory, with 10 recovery codes. Sign-in attempts are counted before they are checked and throttled per account and address. Anything that widens access (grants, raising a risk cap, switching tools back on, powerful tokens) asks for password and code again (re-authentication); taking access away never does.
- **Per-server upstream TLS.** System trust store, custom CA, pinned fingerprint, or (flagged as "TLS unverified") no verification. Plain `http://` upstreams are refused (except remote MCP servers with token authentication).
- **Audit log.** Every tool call, allowed or denied, and every dashboard change, with filters, CSV export and a retention period.
- **Encrypted secrets.** Upstream credentials and authenticator seeds are encrypted with AES-256-GCM using a key file you control.
- **Connect snippets.** Ready-made configuration for Claude Code, Cursor, VS Code, Claude Desktop (through `mcp-remote`) and curl.
- **Operations.** Health endpoints, graceful shutdown (running MCP calls get 20 seconds to finish), a proxy diagnostics page in the dashboard, an `admin-recover` command for a locked-out administrator, and **updates from the dashboard**: Settings › Updates shows new releases and installs them with one click (database backup, new images, restart). A small `updater` service with Docker access does the work; `./setup.sh --no-updater` switches it off.

## How it works

1. A client sends `POST /mcp/<slug>` with `Authorization: Bearer <token>`. Your reverse proxy terminates TLS in front of the app.
2. The gateway checks the token first, then the server, the caps and the grants. A failure gives the same `401` or `404` whatever the reason.
3. `tools/list` returns only the tools this caller may use. `tools/call` is authorized again; a tool that is not permitted looks like an unknown tool.
4. The connector calls the upstream system (for example the Proxmox API) with the server's stored credential. For a remote MCP server the request is forwarded to it as it is, with its credential in place of the caller's token.
5. The call and its outcome are written to the audit log.

Design decisions and the repository layout are in [docs/architecture.md](docs/architecture.md).

## Quick start with Docker

For a production-like run. You provide the reverse proxy, the public host name and the TLS certificate. The proxy has requirements the app relies on for security decisions, so read the deployment guide before you open the gateway to anyone: [docs/deployment.md](docs/deployment.md).

With the installer, on the server in an empty folder:

```sh
curl -fsSLO https://github.com/getZorma/MCPproxy/releases/latest/download/setup.sh
bash setup.sh --url https://gateway.example.com
```

It installs Docker if needed, creates the configuration and the master key, starts the app on port 3000 (all interfaces; only your proxy may be able to reach it) and prints the setup code. `./setup.sh update`, `backup` and `restore <dir>` do what they say. From a checkout, `scripts/setup.sh` builds the image from the source tree instead.

By hand, in short:

1. Copy `compose.prod.example.yaml` to `compose.prod.yaml`.
2. Create the master key `secrets/master.key` (32 random bytes) and a `.env` next to the compose file with `PUBLIC_BASE_URL=https://gateway.example.com` and `MYSQL_PASSWORD`.
3. `docker compose -f compose.prod.yaml up -d --build`.
4. Read the one-time **setup code** from the log (`docker compose -f compose.prod.yaml logs app`), open `https://gateway.example.com/setup` and create the first administrator.

Back up the master key separately from the database. Without it the stored credentials cannot be decrypted. The exact steps, backup, upgrade and the go-live checklist are in the deployment guide.

## Quick start for development

Requirements: Node 26, pnpm 12, Docker. The development server speaks plain http on localhost;
the production server (`pnpm start`, the container) insists on an https `PUBLIC_BASE_URL` behind
a TLS reverse proxy.

```sh
pnpm install
cp .env.example .env            # development values matching compose.yaml (http://localhost:3000)
pnpm db:up                      # MySQL 8.4 on 127.0.0.1:13416 (compose project zorma-mcptools)
pnpm db:migrate                 # apply migrations and seed required rows
pnpm dev                        # development server on http://localhost:3000
```

On the first start the server prints a one-time **setup code** to its log (valid for 30 minutes; restart the server for a new one):

```text
========================================================================
  FIRST-RUN SETUP
  Open http://localhost:3000/setup and enter this one-time setup code:

      XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-X

  Valid until 2026-01-01T12:30:00.000Z. Restart the server for a new one.
========================================================================
```

Open <http://localhost:3000/setup>, enter the code and choose a username and password. You then set up two-step verification (an authenticator app) and save your recovery codes.

**Master key.** If `MASTER_KEY_FILE` is not set (leave it unset in `.env`), `pnpm dev` and `pnpm start` use `<repository>/.data/master.key`. It is created on the first start, with a loud warning, but only while the database holds nothing encrypted; once a server secret or an authenticator exists, a missing key file stops the start with a message naming the key id the data needs, and no new key is written. Back it up if the data matters. A custom `MASTER_KEY_FILE` must be an absolute path.

Check that it works:

```sh
curl -i http://localhost:3000/api/health/live
curl -i http://localhost:3000/api/health/ready
curl -i -X POST -H 'Content-Type: application/json' -d '{}' \
  http://localhost:3000/mcp/example                 # 401 without a bearer token
```

To change the port, set it in `PUBLIC_BASE_URL` in `.env` and start with `pnpm --filter web exec next dev -p <port>`. The public URL, the port and the `Host` header must agree: the app refuses requests whose host does not match `PUBLIC_BASE_URL`.

The dev database is shared by everything that uses this compose project. `pnpm db:down` stops it; `docker compose down -v` also deletes its data.

**Production build locally.** `pnpm build && pnpm start` runs the standalone server with the repository's `.env`, in production mode. That mode requires `PUBLIC_BASE_URL` to be `https://…` and refuses the development value `http://localhost:3000` with a message saying so. Put a TLS-terminating proxy in front, set `PUBLIC_BASE_URL` to its https origin (for example in the environment: `PUBLIC_BASE_URL=https://mcp.example.test pnpm start`) and reach the app through the proxy. The browser tests do exactly this (`apps/web/e2e/tls-front.ts`).

**Locked out?** `pnpm admin-recover <username>` resets an administrator's authenticator and prints a one-time link to set a new password (see the [admin guide](docs/admin-guide.md#lost-password-or-authenticator-of-the-only-administrator)).

## Repository layout

```text
apps/web/                 Next.js app (the only deployable): dashboard and /mcp/<slug>
packages/
  shared/                 types, schemas, configuration parsing
  connector-sdk/          what a connector implements; upstream HTTP with TLS modes
  connectors/proxmox/     the Proxmox VE connector (tools, privilege mapping, test fake)
  connectors/email/       the e-mail connector (IMAP and SMTP, tools, test fakes)
  connectors/paperless/   the Paperless-ngx connector (tools, permission mapping, test fake)
  connectors/m365-mail/   the Microsoft 365 Mail connector (Graph client, tools, attachment extraction, test fake)
  connectors/patchmon/    the PatchMon connector (Integration API client, tools, scope probe, test fake)
  connectors/remote-mcp/  the remote MCP server connector (passthrough client, probe, test fake)
  db/                     Drizzle schema, migrations, migrate script
  auth/                   passwords, TOTP, sessions, tokens, secret encryption, policy
  core/                   services: servers, users, groups, grants, audit, settings
  gateway/                MCP request handling (framework-free)
  jobs/                   in-process scheduler: health checks, purges
docker/                   Dockerfile and entrypoint
deploy/updater/           the updater service (updates from the dashboard)
scripts/                  setup.sh (install, update, backup) and the release installer build
docs/                     documentation (below)
compose.yaml              MySQL for development and tests
compose.prod.example.yaml example production stack, built from a checkout
compose.release.yaml      the stack setup.sh installs (embedded into the release installer)
```

## Scripts

| Script                       | What it does                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `pnpm lint`                  | ESLint (type-aware) and Prettier check                                               |
| `pnpm format`                | Prettier write                                                                       |
| `pnpm typecheck`             | `tsc` (TypeScript 7) in every package, after `next typegen` for the app              |
| `pnpm test`                  | Vitest; MySQL integration tests run when `TEST_DATABASE_URL` is set                  |
| `pnpm build`                 | Production build of `apps/web` (standalone output)                                   |
| `pnpm db:up`                 | Start the development database and wait until it is healthy                          |
| `pnpm db:down`               | Stop it (data stays in the `mysql-data` volume; `docker compose down -v` deletes it) |
| `pnpm db:generate`           | Generate a SQL migration from schema changes in `packages/db/src/schema`             |
| `pnpm db:migrate`            | Apply pending migrations to `DATABASE_URL`                                           |
| `pnpm dev`                   | Start the app in development mode (http://localhost:3000)                            |
| `pnpm start`                 | Run the standalone production build with the repository's `.env` (needs an https `PUBLIC_BASE_URL`) |
| `pnpm admin-recover <user>`  | Recover an administrator who lost password or authenticator (operator command)       |
| `pnpm --filter web test:e2e` | Playwright browser tests (after `pnpm build`; needs `TEST_DATABASE_URL`)             |

## Documentation

| Document                                     | For                                                                                       |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [docs/admin-guide.md](docs/admin-guide.md)   | Administrators: first run, servers, users, groups, permissions, audit, troubleshooting    |
| [docs/user-guide.md](docs/user-guide.md)     | Users: invite, tokens, connecting Claude Code, Cursor, VS Code, Claude Desktop            |
| [docs/proxmox.md](docs/proxmox.md)           | Preparing Proxmox VE, TLS options, and the tool reference                                 |
| [docs/email.md](docs/email.md)               | Preparing a mailbox, settings, TLS, the tool reference and the risks of reading mail      |
| [docs/paperless.md](docs/paperless.md)       | Preparing Paperless-ngx, TLS options, and the tool reference                              |
| [docs/m365-mail.md](docs/m365-mail.md)       | Preparing Microsoft 365 (app, Exchange RBAC), mailboxes and rights, and the tool reference |
| [docs/patchmon.md](docs/patchmon.md)         | Preparing a PatchMon API credential, TLS options, and the tool reference                  |
| [docs/remote-mcp.md](docs/remote-mcp.md)     | Remote MCP servers: adding one, OAuth, how requests are passed through, limits, errors    |
| [docs/security.md](docs/security.md)         | Threat model, token and two-factor advice, what is logged                                 |
| [docs/deployment.md](docs/deployment.md)     | Operators: Docker Compose, reverse proxy requirements, backup, upgrade, go-live checklist |
| [docs/architecture.md](docs/architecture.md) | Contributors: decisions, request handling, repository conventions                         |

## Current limitations

- **Single replica.** One application instance only. Rate limits, confirmation tokens and caches live in the process.
- **Bearer tokens only, towards the gateway.** Clients cannot sign in to the gateway with OAuth. A personal access token is a long-lived secret that works from anywhere until it expires or is revoked. (The gateway itself can use OAuth towards a remote MCP server.)
- **Five built-in connectors and the remote MCP connector.** Proxmox VE, E-mail (IMAP/SMTP), Paperless-ngx, Microsoft 365 Mail and PatchMon, plus the passthrough connector for existing MCP servers. Connectors are compiled in; there is no plugin loading.
- **Remote MCP servers are all-or-nothing.** The gateway cannot classify their tools, so there are no per-tool grants, switches or risk caps for them, and only `tools/call` is audited. One shared credential or OAuth sign-in per server. See [docs/remote-mcp.md](docs/remote-mcp.md#known-limitations).
- **Proxmox VE 9.x is the target;** 8.x is best effort. The connector has been tested against a fake of the Proxmox API that is checked against the official API schema, **not yet against a real Proxmox cluster**.
- **E-mail connector tested against fakes only.** It has been tested against in-process fake IMAP and SMTP servers, **not yet against real mail providers**. It signs in with a password (an app password where the provider has them); OAuth2 is not supported. Sending is plain text only. See [docs/email.md](docs/email.md#known-limitations).
- **Paperless-ngx connector (REST API version 9)** is tested against a fake and once by hand against Paperless-ngx 3.6.0, not yet against other versions or in production use.
- **Microsoft 365 Mail connector tested against fakes only.** It has been tested against a fake of Entra ID and Microsoft Graph, **not yet against a real tenant**.
- **PatchMon connector** is tested against a fake and once by hand against PatchMon 2.1.8 with synthetic hosts, not yet with real agents or in production use. PatchMon's Integration API is read-only apart from deleting hosts, so the connector cannot start patch runs. See [docs/patchmon.md](docs/patchmon.md#known-limitations).
- **Shared upstream credential.** All users of a server act through one credential (an API token, for e-mail one mailbox login, for Microsoft 365 one app registration, or the account of a remote server's OAuth sign-in). The gateway is the only authorization boundary. Use a least-privilege token or a dedicated mailbox. See [docs/security.md](docs/security.md).
- **No master key rotation.** Replacing the key makes stored secrets and authenticators unreadable, so the app refuses to start with a key that does not fit the data.
- **MySQL 8.4 only.** No MariaDB, no other database.
- **Recovering the only administrator needs the host.** There is no self-service recovery in the dashboard; the operator runs `admin-recover <username>` on the host and hands over a one-time link. Keep a second administrator. See the [administrator guide](docs/admin-guide.md#lost-password-or-authenticator-of-the-only-administrator).

## License

Copyright © 2026 Zorma

This program is free software: you can redistribute it and/or modify it under the terms of the [GNU Affero General Public License, version 3](LICENSE), as published by the Free Software Foundation. It is distributed without any warranty; see the license for details.

If you run a modified version and let others use it over a network, the license requires you to offer those users the source code of your version.
