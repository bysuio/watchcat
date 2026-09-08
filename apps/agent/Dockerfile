# syntax=docker/dockerfile:1
#
# watchcat-agent: the one process a watched host runs.
#
# Reports container health and host resources over a single read-only endpoint, replacing both
# a Docker socket proxy and a metrics exporter (docs/decisions/0002-host-agent.md).
#
# Build context is the repository root:
#   docker build -f apps/agent/Dockerfile -t watchcat-agent .

# Alpine, unlike the api image: the agent has no native dependencies — dockerode is pure JS —
# so musl costs nothing here, and it takes the image from 369 MB to 251 MB (78 MB to 58 MB on
# the wire). The api cannot follow: better-sqlite3 ships glibc prebuilds and would compile from
# source on musl. This one is copied to every watched host, so its size is the one that matters.
FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable
WORKDIR /repo

FROM base AS builder
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/agent/package.json apps/agent/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/host-metrics/package.json packages/host-metrics/
RUN pnpm install --filter @watchcat/agent... --frozen-lockfile

COPY packages/host-metrics packages/host-metrics
COPY apps/agent apps/agent
RUN pnpm --filter @watchcat/host-metrics run build \
  && pnpm --filter @watchcat/agent run build

# `pnpm deploy --legacy` writes a self-contained, hoisted node_modules tree that survives being
# copied into another stage — pnpm's symlinked store does not.
RUN pnpm deploy --filter @watchcat/agent --prod --legacy /out

FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=builder /out/node_modules ./node_modules
COPY --from=builder /out/package.json ./package.json
COPY --from=builder /out/dist ./dist

# `docker exec watchcat-agent watchcat-setup` prints the web-server config to paste, with this
# host's real paths filled in. It only reads and prints — the agent never writes a web server's
# configuration or reloads it.
RUN printf '#!/bin/sh\nexec node /app/dist/setup/main.js "$@"\n' > /usr/local/bin/watchcat-setup \
  && chmod +x /usr/local/bin/watchcat-setup

# Runs as root to read /var/run/docker.sock without baking the host's docker gid into the image;
# the gid differs per machine. Use `user:` and `group_add:` in compose to avoid that — the agent
# only ever reads. See docs/security.md.
# Stamped by the release workflow so the dashboard can show which agents are behind. Without
# it every published image would report the source default and the version column would be a
# constant.
ARG WATCHCAT_AGENT_VERSION=dev
ENV WATCHCAT_AGENT_VERSION=${WATCHCAT_AGENT_VERSION} \
    WATCHCAT_AGENT_PORT=9797 \
    WATCHCAT_HOST_ROOT=/host
EXPOSE 9797

# /health needs no token, so the check works without baking the secret into the image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.WATCHCAT_AGENT_PORT||9797)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/main.js"]
