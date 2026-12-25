# syntax=docker/dockerfile:1
# Build from the repository root:  docker build -f docker/Dockerfile -t zorma-mcptools .

ARG NODE_IMAGE=node:26-slim

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
ENV NEXT_TELEMETRY_DISABLED=1 CI=1
RUN npm install --global --no-fund --no-audit pnpm@12.30.1
WORKDIR /repo

# Dependencies first, so source changes do not invalidate this layer. Every workspace manifest
# is needed for the frozen lockfile check.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY packages/auth/package.json packages/auth/
COPY packages/connector-sdk/package.json packages/connector-sdk/
COPY packages/connectors/email/package.json packages/connectors/email/
COPY packages/connectors/m365-mail/package.json packages/connectors/m365-mail/
COPY packages/connectors/paperless/package.json packages/connectors/paperless/
COPY packages/connectors/patchmon/package.json packages/connectors/patchmon/
COPY packages/connectors/proxmox/package.json packages/connectors/proxmox/
COPY packages/connectors/remote-mcp/package.json packages/connectors/remote-mcp/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/gateway/package.json packages/gateway/
COPY packages/jobs/package.json packages/jobs/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

COPY . .
# `public` may not exist in the repository; the runtime stage copies it unconditionally.
RUN mkdir -p apps/web/public \
    && pnpm build \
    # Self-contained files for the migration step and the operator commands: the standalone output
    # only contains what the server imports, and the workspace packages are TypeScript sources.
    # Native addons (argon2) are copied next to the bundles.
    && pnpm --filter web exec esbuild ../../docker/migrate.mjs ../../docker/admin.mjs \
        --bundle --platform=node --format=esm --target=node26 --minify \
        --loader:.node=copy --out-extension:.js=.mjs \
        --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" \
        --outdir=/repo/dist

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
# npm is not needed at runtime and ships vulnerable dependencies of its own (tar)
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
# Shown under Settings → Deployment. Pass them at build time, e.g.
#   --build-arg ZORMA_VERSION=1.2.0 --build-arg ZORMA_COMMIT=$(git rev-parse --short HEAD)
# Declared in this stage only, so changing them does not invalidate the build stage's cache.
ARG ZORMA_VERSION=""
ARG ZORMA_COMMIT=""
LABEL org.opencontainers.image.version="${ZORMA_VERSION}" \
      org.opencontainers.image.revision="${ZORMA_COMMIT}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV ZORMA_VERSION=${ZORMA_VERSION} \
    ZORMA_COMMIT=${ZORMA_COMMIT}
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    MIGRATIONS_FOLDER=/app/migrations \
    ZORMA_MASTER_KEY_GENERATE=0
WORKDIR /app

# Next.js standalone server (traced production dependencies only), then the assets it does not copy.
COPY --from=build --chown=root:root /repo/apps/web/.next/standalone ./
COPY --from=build --chown=root:root /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=root:root /repo/apps/web/public ./apps/web/public
COPY --from=build --chown=root:root /repo/packages/db/drizzle ./migrations
COPY --from=build --chown=root:root /repo/dist/ ./
COPY --chown=root:root docker/entrypoint.sh docker/healthcheck.mjs ./
# Next.js may write its runtime cache here; everything else is read-only for the runtime user.
RUN chmod 0555 entrypoint.sh \
    && mkdir -p apps/web/.next/cache \
    && chown node:node apps/web/.next/cache

USER node
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=40s --retries=3 \
    CMD ["node", "/app/healthcheck.mjs"]

ENTRYPOINT ["/app/entrypoint.sh"]
