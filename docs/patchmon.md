# PatchMon connector

This guide covers the PatchMon connector: how to prepare PatchMon, which TLS option to pick, and what each tool does. Tool names, risk levels and scopes are taken from the connector source (`packages/connectors/patchmon/src`).

Related: [Administrator guide](admin-guide.md) · [Security](security.md) · [User guide](user-guide.md) · [Proxmox connector](proxmox.md) · [Paperless-ngx connector](paperless.md)

## What the connector does

[PatchMon](https://github.com/PatchMon/PatchMon) monitors Linux hosts through an agent and shows which packages need updates. The gateway talks to PatchMon's **Integration API** (`/api/v1/api`) with one API credential (a token key and a token secret, sent as HTTP Basic auth). Every user who connects to the server shares that credential upstream. The gateway decides who may call which tool; PatchMon only sees the credential.

- 7 tools: 6 read, 1 destructive.
- Lists hosts with their patch state, summarises the whole estate, shows one host in detail (OS, kernel, reboot, disks, Docker, notes, network), its packages with available and security updates, its report history and its agent jobs, and removes decommissioned hosts.
- The Integration API is read-only apart from deleting hosts. It cannot start patch runs, change hosts, groups or notes, or reach the Docker, compliance or patching pages of PatchMon; the connector cannot either.
- The gateway talks to the API over HTTPS only. Plain `http://` is refused, because the Basic auth header carries the secret. Put PatchMon behind a reverse proxy with TLS.
- It has been tested against an in-process fake of the Integration API, written from the PatchMon 2.x server source (`internal/middleware/api_auth.go`, `api_scope.go`, `internal/handler/api_hosts.go`), and once by hand against PatchMon 2.1.8 in a local container (connection test with both scopes, every tool, host deletion). The hosts there had synthetic agent reports, not real agents; real fleets, older versions and IP allowlists behind proxies are **not tested**.

## Prepare PatchMon

1. Sign in to PatchMon as an administrator and open **Settings → Integrations**, tab **Auto-Enrollment & API**.
2. Click **New Token** and choose the usage type **API**. Credentials of type Auto-Enrollment or GetHomepage do not work with the Integration API (PatchMon answers `Invalid API key type`).
3. Give it a name, for example `mcp-gateway`, and the scopes you need:
   - `host: get` for the 6 read tools. Every tool needs it.
   - `host: delete` in addition, only if you want `patchmon_host_delete`.
4. Optional: **Allowed IP Addresses**. Enter the address the gateway's requests come from as PatchMon sees it (behind a reverse proxy that is what PatchMon resolves as the client address). A wrong entry makes every call fail with "IP allowlist"; the connection test says so.
5. Optional: an **Expiration Date**. When it passes, PatchMon answers `API key has expired`.
6. Copy the **Token Key** (`patchmon_ae_…`) and the **Token Secret**. The secret is shown only once.
7. In the gateway enter the address of the PatchMon web interface as **Base URL** (for example `https://patchmon.example.com`; a trailing `/api/v1` is removed), the token key as **Token key** and the secret as **Token secret**. The token key is not secret on its own and stays visible in the server settings, so you can tell which PatchMon credential a server uses.

### What the connection test checks

PatchMon has no endpoint that lists the scopes of a credential, so the test tries them:

1. `GET /api/v1/api/hosts?include=stats` checks that the credentials are valid and hold `host:get`, and yields the facts: number of hosts, hosts with security updates, hosts with any update, hosts waiting for a reboot. A credential that is valid but lacks `host:get` still connects, with the warning `no_read_scope`.
2. `DELETE /api/v1/api/hosts/zorma-scope-check` checks `host:delete`. The id is deliberately not a UUID: PatchMon checks the scope first (403 without it) and then refuses the id with 400 before it looks anything up, so **nothing is deleted**. You will see this request in PatchMon's logs.

The test lists every tool as allowed or not allowed. It warns when the credential may delete hosts (`delete_scope`; only needed for `patchmon_host_delete`), when PatchMon has no hosts yet, and when TLS verification is disabled.

### Credential hygiene

- The credential works for anyone who has it, without the gateway's grants, caps and audit log. Keep it in the gateway only, and use the IP allowlist in PatchMon.
- Create separate credentials for separate gateway servers, for example a read-only one for assistants and one with `host: delete` for a clean-up server with a narrow grant.
- To rotate, create a new credential in PatchMon, enter it in the gateway (**Rotate credentials**; change the token key in the configuration if it changed), then delete the old one in PatchMon.

## TLS for self-signed certificates

| Option | Use it when |
| --- | --- |
| System trust store | The proxy has a certificate from a public or already trusted CA (for example Let's Encrypt). |
| Custom CA certificate (best for private CAs) | Your internal CA signs the certificate. Paste the CA certificate (PEM). |
| Pinned certificate fingerprint | The certificate is self-signed and you do not want to distribute a CA. |
| Do not verify (insecure) | Only for a short test on a network you control. The connection test shows the presented certificate so you can pin it instead. |

## Tool reference

Names are a permission contract and never change. Every result is kept below about 25,000 characters. The Integration API returns complete lists; the connector filters, sorts and pages them itself (`page`, `page_size`, `next_page`).

Wherever a tool takes `host`, it accepts the host id (UUID) or exactly the friendly name, hostname or IP address PatchMon shows (case-insensitive). A name that matches several hosts returns the candidates; pass the id then. `patchmon_host_delete` accepts ids only.

| Tool | Risk | Scope | What it does |
| --- | --- | --- | --- |
| `patchmon_host_list` | read | `host:get` | Hosts with IP, groups, OS, status, reporting state, patch position, update and security update counts, pending reboot and last report. Filters: host groups, text in name or IP, OS, patch position, status, reporting state, reboot. Sorts by name, security updates, updates or last report. |
| `patchmon_fleet_summary` | read | `host:get` | Overview of all hosts or some host groups: counts by status, reporting state and patch position, reboots, update totals, hosts per OS and per group, the hosts with the most security updates and the hosts that stopped reporting. |
| `patchmon_host_get` | read | `host:get` | One host: names, IP, machine id, OS, agent version, groups, package counts, system facts (kernel running and installed, uptime, CPU, RAM, load, disks, SELinux), reboot reason, Docker, notes; optionally gateway, DNS and interfaces. |
| `patchmon_host_packages` | read | `host:get` | Packages of one host with installed and available version, security updates first. Default: packages with an update; also only security updates or all packages; filter by name. |
| `patchmon_host_report_list` | read | `host:get` | The latest package reports of one host's agent (up to 100): time, success or error, package counts at that time. |
| `patchmon_host_job_list` | read | `host:get` | The agent's job queue (waiting, active, delayed, failed) and its latest jobs with status, attempt, times, error and output (shortened to 2,000 characters). |
| `patchmon_host_delete` | destructive | `host:get`, `host:delete` | Removes a host and everything PatchMon stored about it (packages, repositories, history, Docker data, jobs, group memberships). Two-step confirmation. |

### The status fields

PatchMon reports four different states per host, and the tools pass them on with PatchMon's meaning:

| Field | Values | Meaning |
| --- | --- | --- |
| `status` | `pending`, `active`, `inactive` | What the PatchMon web interface shows. `inactive`: silent for more than twice the update interval. |
| `reporting_state` | `reporting`, `overdue`, `stale` | How fresh the data is. `overdue`: one interval missed; `stale`: more than two. |
| `update_state` | `up_to_date`, `updates_pending`, `security_required` | The patch position. |
| `needs_reboot` | `true`, `false` | The agent reported that a reboot is pending (for example a new kernel). |

PatchMon before 2.0.3 sends neither `reporting_state` nor the web interface status. The connector then derives `update_state` from the update counts and shows PatchMon's enrolment status (`pending` or `active`) as `status`; the `reporting_state` filter finds nothing.

## Destructive tools: two-step confirmation

`patchmon_host_delete` works like the destructive tools of the other connectors. The first call changes nothing; it returns a preview (host name, IP, OS, groups, package counts) and a `confirmation_token`. The model should show the preview to the user and repeat the call with the same `host_id` and the token within 120 seconds. The token is bound to the user, the server, the arguments and the host's identity (id, machine id, names, IP): if the host was replaced in between, the token is refused. A grant "up to write" never reaches this tool.

Deleting a host in PatchMon does not touch the machine, but the agent's credentials stop working, so the host only reports again after it is enrolled anew.

## Prompt injection through host data

Hostnames, package descriptions, agent job output and host notes reach the model through the read tools. Notes are written by PatchMon users; the rest comes from the monitored machines and their package repositories. Somebody who controls one monitored machine can put text into these fields. The impact is limited because the only tool that changes anything is the confirmed host deletion, but treat the output like any other untrusted data (see [Security](security.md#prompt-injection-can-only-be-bounded)).

## Known limitations

- **Tested once by hand against PatchMon 2.1.8** with synthetic hosts, not yet with real agents or in production use.
- **Read-only apart from deletion.** The Integration API has no endpoints for patch runs, host groups, notes, Docker, compliance, alerts or the dashboard statistics.
- **No server-side paging or filtering** in the Integration API, except host groups. Every list call reads all hosts (with their counts); a package call reads all packages of the host. Thousands of hosts work, but each call costs PatchMon one full host query.
- **Host group names containing commas** cannot be used as filters; PatchMon splits the filter at commas. Use the group id instead.
- **HTTPS only**, no plain `http://`.
