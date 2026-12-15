# Deployment

This document is for the operator. It describes what the application needs from its environment, how to run it with Docker Compose, how to back it up and upgrade it, and a checklist for going live. Design decisions are in [architecture.md](architecture.md).

The project ships **no reverse proxy configuration**. You run the proxy yourself; this document lists the requirements it has to meet. The application relies on several of them for security decisions, so treat them as part of the product, not as tuning advice.

## Topology

```
Internet ──TLS──▶ your reverse proxy ──HTTP──▶ app (127.0.0.1:3000) ──▶ MySQL 8.4 (private network)
                                                       │
                                                       └──▶ upstream systems (e.g. Proxmox VE API, remote MCP servers and their OAuth servers)
```

- One public host name serves everything: the dashboard at `/` and the MCP endpoints at `/mcp/<slug>`.
- The application speaks plain HTTP and must only be reachable from the proxy. The example compose file publishes it on `127.0.0.1` only; an installation made by `setup.sh` listens on all interfaces by default and needs a firewall for this (see [Installing with setup.sh](#installing-with-setupsh)). MySQL is not published at all.
- v1 is specified for a **single application replica**. Do not scale it out.

## Reverse proxy requirements

### TLS and headers sent to the browser

1. **TLS 1.2 or newer** with a certificate valid for the public host. Disable older protocol versions.
2. **HSTS**: send `Strict-Transport-Security` with a long `max-age` (at least one year) on every response once you are sure HTTPS works. The application does not send it, because it cannot know whether TLS is in front of it.
3. Do not strip or rewrite the security headers the application sets on dashboard pages (`Content-Security-Policy`, `X-Content-Type-Options`, `Referrer-Policy`, `Cache-Control`, `X-Frame-Options`). Do not add a second, conflicting `Content-Security-Policy`.
4. Leave response compression to the proxy, but never compress or buffer `/mcp/*` streams (see below).

### Forwarded headers: overwrite, never append

The application takes the client address and the requested host from headers your proxy sets. A client can send any header it likes, so the proxy must **replace** the value, not add to it:

| Header | Requirement |
| --- | --- |
| `X-Forwarded-For` | Set to the address the proxy received the connection from, **discarding** any value sent by the client. With one proxy the header then has exactly one entry. |
| `X-Forwarded-Proto` | Set to `https`, discarding the client's value. The application does not use it for security decisions (the scheme comes from `PUBLIC_BASE_URL`), but other tools in the chain may. |
| `X-Forwarded-Host` | Set to the public host (or remove it), discarding the client's value. If present, every entry must equal the public host or the request is refused with `421`. |
| `Host` | Forward the **public** host name unchanged. A different `Host` (including the internal upstream name) is refused: `421` on the dashboard, `403` on `/mcp/*`. |
| `X-Real-IP`, `Forwarded` | Ignored by the application. Remove or overwrite them anyway, so nothing else in your stack trusts a forged copy. |

How the client address is derived: the application takes the entry that is `TRUSTED_PROXY_HOPS` positions from the **right** of `X-Forwarded-For`. It never takes the leftmost entry. If you run exactly one proxy (the default), that proxy overwrites the header and the single entry is the client. If your proxy sits behind another trusted proxy (for example a CDN or an external load balancer) that **appends** to the header, set `TRUSTED_PROXY_HOPS=2`. When the header has fewer entries than configured, the client address is unknown: rate limits then share one bucket and `ADMIN_ALLOWED_CIDRS` denies the request. If the proxy sends no `X-Forwarded-For` at all, the server fills in the address of the connection, which is the proxy itself: every request then appears to come from the proxy.

The application believes this header from whoever connects to it. That is why the application port must be reachable only from the proxy: anyone who can connect to it directly can claim any client address.

A quick check after every proxy change, from outside:

```sh
curl -sk -H 'X-Forwarded-For: 10.9.9.9' -H 'X-Forwarded-Host: evil.example.net' \
  -o /dev/null -w '%{http_code}\n' https://<public-host>/
```

The result must be the normal answer (`303` to `/login` when you are not signed in), not `421`: the proxy replaced both headers. Then sign in and open **Settings → Proxy diagnostics** through the public address: "Client IP seen by the app" must be your real address (not `10.9.9.9`, not the proxy's), the host must match and the public URL must use https.

### `/mcp/*`: streaming, timeouts, body size

- **No response buffering** for `/mcp/*`. Responses can be server-sent event streams; buffering stalls them until the end of the request. The application sends `X-Accel-Buffering: no` and `Cache-Control: no-store, no-transform`; do not override them.
- **No compression** of `/mcp/*` responses. `no-transform` says so, and event streams stall behind a compressing proxy. Do not add `Content-Encoding` or transform bodies.
- **Read and idle timeouts long enough for streams.** `/mcp/*` carries long-lived `GET` event streams of remote MCP servers and `POST` answers that are streamed. The gateway ends every such exchange after 30 minutes, and clients reconnect, so timeouts of at least 30 minutes (and a proxy that does not cut idle streams earlier) give the cleanest behaviour; at the very least use more than 60 seconds (120 seconds or more is sensible). Tool calls wait for upstream systems and a streamed response may stay open with long gaps between events. Set the send timeout and idle connection timeout accordingly.
- **Request body limit**: 1 MiB for `/mcp/*`. The application enforces the same limit, so the proxy limit only protects it earlier. For the dashboard, a few MiB is plenty.
- Allow `POST`, `GET` and `DELETE` on `/mcp/*` and let them through to the application. Remote MCP servers use all three; for the other servers the application answers `GET` and `DELETE` itself (`401` without a valid token, `405` otherwise). Do not answer them at the proxy.
- Do not enable response caching for anything, and put no caching proxy or CDN in front of `/mcp/*`.

### What to expose

**Recommended: expose only `/mcp/*` publicly** and keep the dashboard private:

- Public: `POST`, `GET` and `DELETE` on `/mcp/*` (clients authenticate with a personal access token).
- Restricted by source IP (VPN, office range) at the proxy: `/` and every other path, including Server Actions, which are POSTs to dashboard paths, and `/oauth/upstream/callback`, the redirect URI of OAuth sign-ins at remote MCP servers. That path is a **dashboard** path (it needs the signed-in session of the person who started the authorization, and `ADMIN_ALLOWED_CIDRS` applies to it), so the browser of whoever authorizes a server must be allowed to reach it, not the remote server's host. Do not expose it publicly on its own.
- Not exposed at all: `/api/health/*` (for your orchestrator and monitoring, reachable on the loopback port).

If the dashboard has to be public, you still get defence in depth from `ADMIN_ALLOWED_CIDRS` (see below), but restricting it at the proxy is simpler to audit. Either way the restriction includes `/login` and `/invite/…`: users outside the allowed networks need a VPN (or another allowed path) to sign in, accept their invitation and manage their tokens.

The application also enforces, regardless of the proxy:

- Dashboard: `Host` must be the public host (`421`), non-`GET` requests need an `Origin` header equal to the public origin (`403`), and `ADMIN_ALLOWED_CIDRS` is checked against the client address when set, for every dashboard path including the sign-in, setup and invitation pages.
- `/mcp/*`: `Host` must be the public host (`403`), an `Origin` header (only sent by browsers) must be listed in `MCP_ALLOWED_ORIGINS`, and the bearer token is checked before anything else, whatever the method.

## Environment variables

The application reads its configuration once at start-up and refuses to start with a readable message listing every problem. Empty values count as unset.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | – | `mysql://user:password@host:port/database`. URL-encode special characters in the password (or use a hex password). Query parameters are passed to the MySQL driver as connection options: use `ssl` for a database outside the private network; `allowPublicKeyRetrieval=true` is only for the private compose network. Contains a secret; never log it. |
| `PUBLIC_BASE_URL` | yes | – | Public origin, e.g. `https://mcp.example.com`: scheme, host and optional port, no path. Must be `https://` when `NODE_ENV=production` (the container's setting). Absolute URLs, the `Secure` flag of cookies and the expected `Host`/`Origin` derive from it, never from request headers. |
| `MASTER_KEY_FILE` | yes | – | Absolute path to a file with exactly 32 bytes; encrypts upstream secrets with AES-256-GCM. Relative paths are refused (the server changes its working directory at start). See [Master key](#master-key). |
| `TRUSTED_PROXY_HOPS` | no | `1` | Number of trusted reverse proxies in front of the app (0 to 10). `0` means "no trustworthy client address": rate limits share one bucket and `ADMIN_ALLOWED_CIDRS` denies everything. |
| `MCP_ALLOWED_ORIGINS` | no | empty | Comma-separated browser origins allowed to call `/mcp/*` (e.g. `https://app.example.com`). Empty means no browser origin is allowed; non-browser clients send no `Origin` and are unaffected. No wildcards. |
| `ADMIN_ALLOWED_CIDRS` | no | unset | Comma-separated IPv4/IPv6 addresses or CIDR ranges (`10.0.0.0/8,2001:db8::/32`) allowed to reach the dashboard. Unset means no restriction. It covers **every** dashboard path, including `/login`, `/setup` and `/invite/…`: people outside these ranges cannot sign in, accept an invitation or use an `admin-recover` link (they get `403`), while their existing tokens keep working on `/mcp/*`, which the list does not cover. |
| `SYSLOG_HOST` | no | unset | Host name or IP address of a syslog server (e.g. a Graylog **Syslog UDP** input). When set, every MCP tool call is also sent there over UDP; see [Syslog (Graylog)](#syslog-graylog). Unset means off, and the other `SYSLOG_*` variables are ignored. |
| `SYSLOG_PORT` | no | `514` | UDP port of the syslog server. |
| `SYSLOG_FACILITY` | no | `local0` | Syslog facility: `kern`, `user`, `mail`, `daemon`, `auth`, `syslog`, `lpr`, `news`, `uucp`, `cron`, `authpriv`, `ftp`, `ntp`, `audit`, `alert`, `clock`, `local0` … `local7`. |
| `SYSLOG_APP_NAME` | no | `zorma` | RFC 5424 APP-NAME of the messages (1 to 48 printable ASCII characters, no spaces). |

Container-only settings (set by the image; change only if you know why):

| Variable | Value | Meaning |
| --- | --- | --- |
| `NODE_ENV` | `production` | Enables the HTTPS requirement for `PUBLIC_BASE_URL`. |
| `PORT` | `3000` | Listening port inside the container. |
| `HOSTNAME` | `0.0.0.0` | Listening address inside the container (forced by the entrypoint). |
| `MIGRATIONS_FOLDER` | `/app/migrations` | Where the entrypoint finds the SQL migrations. |
| `ZORMA_MASTER_KEY_GENERATE` | `0` | The container never generates a master key; a missing `MASTER_KEY_FILE` stops the start. |
| `ZORMA_VERSION`, `ZORMA_COMMIT` | build arguments, empty by default | Shown under Settings → Deployment. Set them when building (`--build-arg`, or the variables of the same name for `compose.prod.yaml`). |

## Installing with setup.sh

The quickest way to a running instance. One script installs Docker if it is missing, writes `docker-compose.yml`, `.env` and the master key, starts the stack and prints the setup code. It does **not** set up the reverse proxy; that stays your part (see above).

On the server, in an empty folder (one installation per host; the Compose project is called `zorma-mcp`):

```sh
mkdir -p /opt/zorma-mcp && cd /opt/zorma-mcp
curl -fsSLO https://github.com/getZorma/MCPproxy/releases/latest/download/setup.sh
bash setup.sh --url https://mcp.example.com
```

`--url` is the public address your proxy serves. The app then listens on port 3000 of **all interfaces**; point the proxy there. The app believes the `X-Forwarded-For` header of whoever connects to it, so a firewall must make sure that only the proxy reaches this port. Note that ports published by Docker bypass host firewalls such as `ufw`: restrict the port in the `DOCKER-USER` chain or in a firewall in front of the host. If the proxy runs on the same host, use `--port 127.0.0.1:3000` instead and no firewall rule is needed. From a checkout of the repository, `scripts/setup.sh` does the same but builds the image from the source tree and installs into `<repository>/instance`.

| Command | What it does |
| --- | --- |
| `./setup.sh` | Checks an existing installation and starts it again. With options it changes settings (below). Prints a fresh setup code while no administrator exists. |
| `./setup.sh update` | Downloads the newest installer, dumps the database, pulls the new image and restarts. Migrations run at start. The dashboard does the same with one click, see [Updates from the dashboard](#updates-from-the-dashboard). |
| `./setup.sh backup` | Dumps the database and copies `.env` to `./backups/<timestamp>` (mode 0700). The master key is deliberately not included. |
| `./setup.sh restore <dir>` | Saves the current state, replaces the database with the dump in `<dir>` and restarts the app. The master key in `secrets/master.key` must be the one the dump was made with. |
| `./setup.sh status`, `./setup.sh logs [app\|mysql]` | State of the services; follow the logs. |
| `./setup.sh admin-recover <username> [--revoke-tokens]` | See [Recovering the only administrator](#recovering-the-only-administrator). |

| Option | Meaning |
| --- | --- |
| `--url <https://host>` | `PUBLIC_BASE_URL`. Required for the first installation. |
| `--port <port\|ip:port>` | Where the app listens for the proxy (default `3000`). A bare port listens on all interfaces: a firewall must then make sure only the proxy can connect. `127.0.0.1:3000` or a private address restricts it. |
| `--proxy-hops <n>` | `TRUSTED_PROXY_HOPS`. |
| `--admin-cidrs <list\|none>` | `ADMIN_ALLOWED_CIDRS`. |
| `--mcp-origins <list\|none>` | `MCP_ALLOWED_ORIGINS`. |
| `--images <file.tar.gz>` | Load the images from the offline package of a release instead of the registry. |
| `--image <name:tag>` | Use an image from your own registry; later updates keep that registry and change only the version. The updater image must be there too, see [Updates from the dashboard](#updates-from-the-dashboard). |
| `--no-updater`, `--updater` | Switch the `updater` service (updates from the dashboard) off or on again. On by default for release installations. |

What ends up in the folder:

| Path | Content |
| --- | --- |
| `docker-compose.yml` | Written by `setup.sh` on every run. Put your own changes into `docker-compose.override.yml`. |
| `.env` | Database password, public address, listening address, proxy settings, and the values for the updater (`ZORMA_DIR`, `ZORMA_UPDATER_IMAGE`, `ZORMA_RELEASE_URL`, `UPDATER_TOKEN`, `COMPOSE_PROFILES`). |
| `secrets/master.key` | The [master key](#master-key), created once with a new installation, readable by uid 1000 only. If it is missing later, `setup.sh` stops instead of creating a new one. |
| `data/mysql` | The database files. |
| `backups/` | Dumps made by `backup`, by `update` and before a `restore`. Copy them off the host and delete old ones yourself. |

**Moving to another host:** install there with `setup.sh --url …` after putting the old `secrets/master.key` in place (the script keeps an existing key), then `./setup.sh restore <backup folder>`.

### Updates from the dashboard

**Settings → Updates** shows the installed version and the newest published release, with its release notes, and installs it with one click. It does what `./setup.sh update` does: dump the database, pull the new images, restart. The output and the result appear in the dashboard, which reloads itself when the new version answers. The dashboard and the MCP endpoints are unavailable for a minute or two meanwhile. Starting an update needs a fresh confirmation of password and code and is recorded as the admin event `system.update` (`system.update_failed` if it could not be started). A dot on **Settings** in the sidebar tells administrators that a newer version exists.

How it works:

- The app looks at the GitHub release list at `ZORMA_RELEASE_URL` (written by `setup.sh`, the same address the installer was built with) at most every six hours and when an administrator presses **Check for updates** (at most every 30 seconds). Nothing is sent but the request itself. An installation from the source tree has no update address, so it only says so.
- The app has no access to Docker. A separate service, **`updater`** (`deploy/updater`, image `<image>:<version>-updater`), runs the update. It accepts exactly two requests, **status** and **update to the newest version**, from the app only (password: `UPDATER_TOKEN` in `.env`, generated by `setup.sh`), is reachable only inside the Docker network, and takes neither a version nor a command from the caller. The target is always the newest release; the installer verifies it is a valid installer before it runs.
- The update itself runs in a short-lived helper container that executes the installation's own `setup.sh update` in the installation folder (mounted at the same path as on the host, so Compose finds `./data`). Backups it makes are handed back to the owner of the installation.

**Trust.** The updater holds the Docker socket, which is, in effect, root on the host: whoever can talk to it can start a container that mounts the whole host. That is why it is small and narrow, and why starting an update needs a fresh confirmation. If you do not accept that, switch it off with `./setup.sh --no-updater`: the dashboard still shows that a new version exists, but updates are then only made with `./setup.sh update` on the server. `./setup.sh --updater` switches it on again.

Requirements: the classic Docker socket at `/var/run/docker.sock` and an installation folder that can be mounted into a container at the same path (`ZORMA_DIR` in `.env`, set by `setup.sh`). **The first move to a version that has the updater is made with `./setup.sh update`**, which then switches it on. With your own registry, offline or private, the `-updater` image must be available as well: it is named like the app image with `-updater` added to the tag (`registry.example.com/zorma:<version>-updater`), and the offline package of a release contains it.

**Releases** are made by pushing a tag `v<version>`: the workflow `.github/workflows/release.yml` pushes the image and the updater image (`<version>-updater`) to `ghcr.io/getzorma/mcpproxy`, builds the installer (`scripts/build-installer.sh` embeds `compose.release.yaml` and the version) and attaches it and the offline image package to the GitHub release. The container package must be public for servers to pull without `docker login`.

The rest of this document describes the same stack by hand, which is also what the script does internally.

## Running with Docker Compose

Requirements: Docker with Compose v2, a reverse proxy as described above.

1. Copy `compose.prod.example.yaml` to `compose.prod.yaml` in the root of a checkout of the repository (the build context is the checkout). Use a checkout dedicated to the deployment: the development tooling (`pnpm dev`, `pnpm db:migrate`, the tests) reads the same `.env` file. `compose.prod.yaml`, `.env` and `secrets/` are ignored by git. The file sets the Compose project name `zorma` (`name:`); change it if another stack on the host already uses that name.
2. Create the master key (see below) in `secrets/master.key`.
3. Create `.env` next to the compose file (Compose reads it for the variables in the file):

   ```sh
   PUBLIC_BASE_URL=https://mcp.example.com
   MYSQL_PASSWORD=<output of: openssl rand -hex 24>
   # optional: APP_PORT, TRUSTED_PROXY_HOPS, MCP_ALLOWED_ORIGINS, ADMIN_ALLOWED_CIDRS
   # optional, shown under Settings → Deployment: ZORMA_VERSION, ZORMA_COMMIT (build arguments)
   ```

4. Build and start:

   ```sh
   ZORMA_COMMIT=$(git rev-parse --short HEAD) docker compose -f compose.prod.yaml up -d --build
   docker compose -f compose.prod.yaml ps      # app and mysql must be "healthy"
   ```

   The first start initialises MySQL (about 20 seconds) before the app starts; later starts take a few seconds. While no administrator exists, the app prints a one-time setup code to its log: `docker compose -f compose.prod.yaml logs app`, then open `https://<public-host>/setup`. The code is valid for 30 minutes; restart the app for a new one.

On every start the entrypoint validates the configuration, applies pending database migrations (serialised by a database lock, safe to repeat), checks the master key against the stored data (see [Master key](#master-key)) and starts the server. The app container runs as a non-root user with a read-only root file system and no capabilities.

Check it from the host, then through your proxy:

```sh
curl -i http://127.0.0.1:3000/api/health/live      # 200 {"status":"ok"}
curl -i http://127.0.0.1:3000/api/health/ready     # 200 once the database answers
curl -i -X POST -H 'Content-Type: application/json' -d '{}' \
  https://<public-host>/mcp/example                # 401 with WWW-Authenticate: Bearer
```

`/api/health/live` only says the process is up (used by the container health check). `/api/health/ready` also queries the database.

Shutdown: on `SIGTERM` the app stops accepting connections, ends open event streams of remote MCP servers at once (clients reconnect) and lets MCP requests that are already running finish for up to 20 seconds, so their results reach the client and their audit rows are written. Tool calls still running after that are cancelled (audited with the outcome `cancelled`), token usage is written and the process exits. The compose file allows 30 seconds (`stop_grace_period`, which `docker stop` on that container uses too); keep it at least that long, or the process is killed before it has written everything. An idle keep-alive connection from the proxy can add up to 5 seconds.

## Master key

The master key encrypts every upstream secret (for example Proxmox API tokens and the OAuth tokens of remote MCP servers) stored in the database. Anyone who has both the database and the key can read those secrets; anyone who has only one cannot.

Create it once, before the first start:

```sh
mkdir -p secrets
head -c 32 /dev/urandom > secrets/master.key
chmod 0400 secrets/master.key
sudo chown 1000:1000 secrets/master.key     # the container runs as uid 1000
```

The compose file mounts it as a secret at `/run/secrets/master_key`. The container never creates a key. On every start it checks the key against the database and refuses to start, without changing anything, when:

- the path is not absolute, or the file is unreadable or not exactly 32 bytes;
- the file is missing. If the database already holds encrypted data (an instance secret or a TOTP seed), the log names the key id the data expects (`k1-…`) and the path: restore that key from your backup. On a fresh install it tells you to create the key as shown above;
- the file holds a different key than the one the stored data was encrypted with (for example a fresh key after restoring a database). The log names both key ids.

Put the right key in place and start again. Outside the container (`pnpm dev`, `pnpm start`), a missing key file is generated at start only while the database holds no encrypted data at all; as soon as one secret or TOTP seed exists, a missing file stops the start in the same way, so a lost or misplaced key file can never be silently replaced by a new one.

Rules:

- **Back the key up separately from the database dump** (different system, different access rights, for example a password manager or an offline medium). A backup that contains both defeats the encryption; a backup that contains neither the key nor a copy of it elsewhere is useless for the secrets.
- **Losing the key loses the secrets and every authenticator.** Without it the stored upstream credentials (OAuth tokens of remote MCP servers included) and the TOTP seeds of all accounts cannot be decrypted: every server needs its credential entered again (OAuth servers must be authorized again), and nobody can sign in with their authenticator. Every account needs a two-factor reset; with no administrator able to sign in, start with `admin-recover` (see [Recovering the only administrator](#recovering-the-only-administrator)), and you also need a new key file, which the application only generates on an empty database: restore it from your backup instead. Users, grants, tokens and the audit log are unaffected.
- Never commit it, put it in an image, an environment variable, a ticket or a chat. The repository ignores `*.key`.
- v1 has no key-rotation procedure. Replacing the key makes the stored secrets unreadable, which is why the application refuses to start with a different key.

## Backup

Back up two things, and keep them apart:

1. **The database.** Online dump without locking tables (the application user is enough):

   ```sh
   docker compose -f compose.prod.yaml exec -T mysql sh -c \
     'exec mysqldump -uzorma -p"$MYSQL_PASSWORD" --single-transaction --no-tablespaces \
        --routines --triggers --hex-blob zorma' | gzip > "zorma-$(date +%F).sql.gz"
   ```

   `--hex-blob` matters: ids are `BINARY(16)`. The dump includes the migration history table, so a restored database knows which migrations were applied.

2. **The master key** (`secrets/master.key`), stored separately as described above. It does not change, so one safe copy is enough.

Schedule the database dump (cron or a systemd timer on the host), keep several generations, copy them off the machine, and encrypt them if the storage is not under your control. The dump contains password hashes, token hashes and encrypted secrets, and the audit log.

Also back up your reverse proxy configuration and `.env`; both are yours, not the project's.

## Restore

Into an empty database, for example on a new host:

1. Put the original `secrets/master.key` and `.env` in place. The key must be the one that was in use when the dump was made.
2. Start only the database and wait until it is healthy:

   ```sh
   docker compose -f compose.prod.yaml up -d --wait mysql
   ```

   Without `--wait` the next step can reach the database before it accepts connections (`ERROR 2002`); on the very first start this takes about 20 seconds.

3. Load the dump:

   ```sh
   gunzip -c zorma-2026-01-01.sql.gz | docker compose -f compose.prod.yaml exec -T mysql sh -c \
     'exec mysql -uzorma -p"$MYSQL_PASSWORD" zorma'
   ```

   A dump contains `DROP TABLE IF EXISTS`, so loading it into a database that already has tables replaces them. For a clean restore of a damaged installation, stop the app first (`docker compose -f compose.prod.yaml stop app`).

4. Start the application. It applies any migrations newer than the dump and comes up:

   ```sh
   docker compose -f compose.prod.yaml up -d app
   ```

5. Verify: `ps` shows both services healthy, `/api/health/ready` answers `200`, you can sign in (this decrypts your TOTP secret), and an instance's connection test succeeds (this decrypts its upstream secret). If the app keeps restarting with "Start-up refused: MASTER_KEY_FILE (…) holds key k1-…, but the stored secrets were encrypted with key k1-…", the key does not belong to this dump; "… does not exist, but the database holds secrets …" means the key file is not where `MASTER_KEY_FILE` points. Both messages name the key id the dump needs.

Test this procedure on a spare machine before you need it.

## Upgrade

Migrations only move forward; there is no automatic downgrade. The only way back is to restore a backup taken before the upgrade, together with the previous image.

1. **Back up the database** (see above) and confirm the key backup exists.
2. Read the change log of the release for notes on configuration or proxy changes. The release that adds remote MCP servers brings two migrations (`instance_oauth`, `instance_oauth_flows`: new tables, nothing is rewritten), no new environment variable, and one proxy requirement: `GET` and `DELETE` on `/mcp/*` must now reach the application, and streams must not be buffered, compressed or cut off early (see [`/mcp/*`: streaming, timeouts, body size](#mcp-streaming-timeouts-body-size)). Remote servers that use OAuth need `/oauth/upstream/callback` to be reachable for the administrators' browsers.
3. Fetch the new version and rebuild:

   ```sh
   git pull
   docker compose -f compose.prod.yaml build
   ```

4. Restart the application. The entrypoint applies the new migrations before the server starts, so expect a short interruption (a few seconds, longer if a migration is heavy):

   ```sh
   docker compose -f compose.prod.yaml up -d
   docker compose -f compose.prod.yaml logs -f app     # "Migrations applied." then "Ready"
   ```

5. Verify the health endpoints and sign in. If the new version misbehaves: stop the app, restore the backup (see [Restore](#restore)), check out the previous version, rebuild and start.

Run migrations only with one application instance. Never run two versions against the same database at the same time.

## Recovering the only administrator

If the only administrator loses the password and/or the authenticator (and has no recovery code left), recover the account from the host:

```sh
docker compose -f compose.prod.yaml exec app node /app/admin.mjs admin-recover <username>
# add --revoke-tokens if the account may be compromised
```

It resets the account's authenticator and recovery codes, ends its sessions, audits the event and prints a one-time link (valid 30 minutes) to set a new password and enroll a new authenticator. Personal access tokens stay valid unless `--revoke-tokens` is given. The link appears only in your terminal; the command does not write it to the container log. Details: [admin guide](admin-guide.md#lost-password-or-authenticator-of-the-only-administrator).

## Syslog (Graylog)

With `SYSLOG_HOST` set, every MCP tool call that the audit log records (see the [Admin guide](admin-guide.md#audit-log)), allowed or denied, on every kind of server, is also sent as one UDP datagram to that syslog server, in the moment it is recorded. The database stays the record of truth: the syslog copy is fire and forget, so a slow, unreachable or misconfigured log server never delays or fails a tool call, and a lost datagram is not sent again. Send failures are logged (`syslog send failed`, at most once a minute, with the running count). Host names are resolved at most once a minute.

Messages follow RFC 5424 (UTF-8, at most 8 KiB). Example, wrapped for reading:

```
<134>1 2026-12-15T10:11:12.345Z mcp.example.com zorma 17 tool_call
  [mcp@32473 requestId="…" decision="allow" outcome="ok" user="alice" userId="…"
   sourceIp="203.0.113.7" client="claude-code" instance="pve-main" instanceId="…"
   tool="pve_guest_list" risk="read" matchedGrantIds="…" upstreamStatus="200" durationMs="12"
   resultBytes="345" argsSha256="…" args="{\"node\":\"pve1\"}"]
  tools/call pve-main/pve_guest_list by alice from 203.0.113.7: ok in 12 ms
```

- **HOSTNAME** is the host of `PUBLIC_BASE_URL`, **MSGID** is `tool_call`.
- **Severity**: `warning` (4) for a denied call, `notice` (5) for an allowed call that did not end `ok` (tool error, upstream error, timeout, cancelled), `info` (6) otherwise.
- **Structured data** `mcp@32473` (32473 is the documentation enterprise number of RFC 5612) carries the audit fields, each one left out when it is empty: `requestId`, `decision`, `denyReason`, `outcome`, `user`, `userId`, `tokenId`, `sourceIp`, `client`, `instance` (slug), `instanceId`, `instanceOwnerId` (set for a user's own server), `tool`, `risk`, `matchedGrantIds` (comma-separated), `upstreamStatus`, `durationMs`, `resultBytes`, `argsSha256`, and `args`, the redacted arguments as JSON (cut to fit, then `argsTruncated="true"`; left out while **Settings → Record tool arguments** is off, see the [Admin guide](admin-guide.md#settings)). The values are the ones described under the audit log, e.g. `denyReason` is `token_invalid`, `no_grant`, `rate_limited` and so on.
- Control characters and line breaks in values (a tool or client name is chosen by the caller) are replaced by `U+FFFD`, so a caller cannot forge a log line.

**Graylog**: create an input of type **Syslog UDP** on the chosen port (ports below 1024 need extra privileges in Graylog; `1514` is common) and set `SYSLOG_HOST` and `SYSLOG_PORT` to it. Graylog turns the structured data into message fields (`decision`, `user`, `tool`, …), so a stream or alert on `decision:deny` works without extractors. rsyslog and syslog-ng accept the same messages.

What to keep in mind:

- **UDP is not reliable and not encrypted.** Datagrams can be lost or read on the way. Keep the log server in the same private network (or reach it through a VPN), and use the audit log in the dashboard when completeness matters. Allow outbound UDP to the log server if the gateway host filters egress.
- **Users' own servers are included.** Calls on servers that users created for themselves are not shown to administrators in the dashboard, but the syslog copy contains them like every other call (`instanceOwnerId` tells them apart, so you can route or drop them in the log server). Whoever reads the log server learns who used which of their own servers and tools, with which (redacted) arguments. Tell your users so; see [Security](security.md#users-own-servers).
- Only `tools/call` is sent, the same set as the audit log: `tools/list`, other MCP methods and dashboard changes (**Admin events**) are not.
- The settings take effect at start: change them in `.env` and recreate the container.

## Operations notes

- **Logs**: `docker compose -f compose.prod.yaml logs app`. Secrets, tokens and `Authorization` headers are never logged; keep it that way in any proxy access log (do not log request headers).
- **Monitoring**: probe `/api/health/ready` from the host or an internal monitor, not through the public proxy.
- **Time**: keep the host clock synchronised; TOTP codes and token expiry depend on it.
- **MySQL**: the database uses MySQL 8.4 only (no MariaDB). Keep the volume on reliable storage, and update the MySQL image's patch version regularly (`docker compose pull mysql`, then recreate; take a backup first).

## Go-live checklist

Work through this list on the real host name, from outside the network.

1. **DNS and certificate**: the public host resolves to the proxy, the certificate is valid and not self-signed, TLS 1.0 and 1.1 are rejected.
2. **HSTS** is sent on responses from the proxy.
3. **Forwarded headers are overwritten**: the check in [Forwarded headers](#forwarded-headers-overwrite-never-append) passes, Settings → Proxy diagnostics shows your real address and https, and `TRUSTED_PROXY_HOPS` equals the number of proxies that really sit in front of the app.
4. **Public Host is forwarded**: a request with a different `Host` header to the dashboard answers `421`.
5. **`/mcp/*` streaming works**: no buffering, read timeout above 60 seconds, a request body above 1 MiB is rejected, `POST /mcp/example` with `Content-Type: application/json` and no token answers `401` with `WWW-Authenticate` (without the content type it is `415`), `GET /mcp/example` and `DELETE /mcp/example` without a token answer `401` as well (they reach the application and are authenticated first), and the responses carry `Cache-Control: no-store, no-transform` unchanged. If you use remote MCP servers, a `GET` event stream through the proxy delivers events as they arrive and is not cut off before the gateway ends it after 30 minutes.
6. **Dashboard access is restricted**: only `/mcp/*` is public, or the dashboard is limited by IP at the proxy and/or `ADMIN_ALLOWED_CIDRS`. `/api/health/*` is not reachable from the internet.
7. **The application port is reachable only from the proxy** (bound to loopback or a private address, or closed by a firewall) and MySQL is not published; a port scan of the host shows only the proxy ports (and SSH, if you use it).
8. **`PUBLIC_BASE_URL` is the exact public origin** (`https://`, same host and port the browser uses). In the browser's developer tools, the session cookie shows `Secure`, `HttpOnly` and `SameSite`.
9. **Master key**: exactly 32 bytes, mode `0400`, readable by uid 1000, and a copy exists somewhere other than where the database backups are kept.
10. **Database backups run on a schedule, are copied off the host, and a restore has been rehearsed** on another machine.
11. **`MCP_ALLOWED_ORIGINS` is empty** unless a browser-based client really needs it, and then lists only that origin.
12. **First-run setup is done before the dashboard is reachable by anyone else**: create the first administrator, enrol TOTP, store the recovery codes offline, then open access.
