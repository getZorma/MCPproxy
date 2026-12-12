<img src="assets/icon.svg" width="64" height="64" alt="">

# zorma-mcptools

A self-hosted MCP gateway with a web dashboard. An admin creates MCP server instances from
connector types (first connector: Proxmox VE) by entering a base URL and an API token; every
instance gets its own endpoint `/mcp/<slug>`. Users and groups receive grants per instance, and
the gateway filters `tools/list` and re-authorizes every `tools/call` against personal access
tokens.

One Next.js app serves both the dashboard and the MCP endpoints; MySQL 8.4 stores everything.
Design decisions, repository layout and conventions are in
[docs/architecture.md](docs/architecture.md). Read it before contributing.

## Quick start (development)

Requirements: Node 26, pnpm 12, Docker.

```sh
pnpm install
cp .env.example .env            # development values matching compose.yaml
pnpm db:up                      # MySQL 8.4 on 127.0.0.1:13416 (compose project zorma-mcptools)
pnpm db:migrate                 # apply migrations and seed required rows
pnpm --filter web dev           # http://localhost:3000
```

On the first start the server prints a one-time setup code to its log; open
<http://localhost:3000/setup> and enter it to create the first admin (who then enrolls TOTP).

Check it works:

```sh
curl -i http://localhost:3000/api/health/live
curl -i http://localhost:3000/api/health/ready
curl -i -X POST -H 'Content-Type: application/json' -d '{}' \
  http://localhost:3000/mcp/example                 # 401 without a bearer token
```

## Scripts

| Script             | What it does                                                               |
| ------------------ | -------------------------------------------------------------------------- |
| `pnpm lint`        | ESLint (type-aware) and Prettier check                                     |
| `pnpm format`      | Prettier write                                                             |
| `pnpm typecheck`   | `tsc` (TypeScript 7) in every package, after `next typegen` for the app    |
| `pnpm test`        | Vitest; MySQL integration tests run when `TEST_DATABASE_URL` is set        |
| `pnpm build`       | Production build of `apps/web` (standalone output)                         |
| `pnpm db:up`       | Start the development database and wait until it is healthy                |
| `pnpm db:down`     | Stop it (data stays in the `mysql-data` volume; `docker compose down -v` deletes it) |
| `pnpm db:generate` | Generate a SQL migration from schema changes in `packages/db/src/schema`   |
| `pnpm db:migrate`  | Apply pending migrations to `DATABASE_URL`                                 |

Run the production build locally with `pnpm build && pnpm --filter web start`.
