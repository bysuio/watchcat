# syntax=docker/dockerfile:1
#
# Build context is the repository root (see docker-compose.yml).

FROM node:25-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS builder
# python3/make/g++ are only a fallback: better-sqlite3 normally installs a prebuilt binding, and
# compiles from source when no prebuild matches the platform.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/agent/package.json apps/agent/
COPY apps/web/package.json apps/web/
COPY packages/host-metrics/package.json packages/host-metrics/
# The trailing `...` pulls in workspace dependencies. Without it the @watchcat/host-metrics
# link is missing and the api build fails on an unresolved import — which a local `pnpm build`
# never reproduces, because there the symlink is already in node_modules.
RUN pnpm install --filter @watchcat/api... --frozen-lockfile

COPY packages/host-metrics packages/host-metrics
COPY apps/api apps/api
# The shared package emits the .d.ts the api compiles against, so it has to go first.
RUN pnpm --filter @watchcat/host-metrics run build \
  && pnpm --filter @watchcat/api run build

# `pnpm deploy --legacy` writes a self-contained, hoisted node_modules tree that survives being
# copied into another stage — pnpm's symlinked store does not.
RUN pnpm deploy --filter @watchcat/api --prod --legacy /out

FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=builder /out/node_modules ./node_modules
COPY --from=builder /out/package.json ./package.json
COPY --from=builder /out/dist ./dist
COPY --from=builder /out/prisma ./prisma
COPY --from=builder /out/prisma.config.ts ./prisma.config.ts
COPY apps/api/docker-entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# Runs as root on purpose: reading /var/run/docker.sock and nginx's log directory otherwise
# needs the host's docker/adm gids baked in, which differ per machine. See docs/security.md
# for the read-only socket-proxy alternative.
ENV DATABASE_URL=file:/data/watchcat.db \
    WATCHCAT_CONFIG=/etc/watchcat/watchcat.yml \
    PORT=4000
VOLUME /data
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
