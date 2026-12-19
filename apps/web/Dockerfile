# syntax=docker/dockerfile:1
#
# Build context is the repository root (see docker-compose.yml).

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS builder
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/api/package.json apps/api/
RUN pnpm install --filter @watchcat/web --frozen-lockfile

COPY apps/web apps/web
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @watchcat/web run build

FROM base AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app

# `output: standalone` emits a server bundling only the modules actually imported, so no
# node_modules install is needed here. In a workspace the server lands under apps/web/.
COPY --from=builder --chown=node:node /repo/apps/web/.next/standalone/ ./
COPY --from=builder --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static

# The dashboard only proxies to the api: it needs no socket, no host mount and no root. `node`
# ships with the base image; owning the tree lets Next write its runtime cache under .next.
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/web/server.js"]
