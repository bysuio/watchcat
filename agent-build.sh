#!/usr/bin/env bash
#
# Build watchcat-agent here and ship it to the hosts you want watched.
# For watchcat itself — the api and the dashboard — use ./web-build.sh.
#
# The agent is the only thing a watched host runs: it reports container health, CPU, memory,
# disk and the access log over two read-only routes (docs/decisions/0002-host-agent.md).
#
#   ./agent-build.sh tk                    build for tk's architecture, ship, restart
#   ./agent-build.sh tk app-b app-c        several hosts in one go
#   ./agent-build.sh tk --skip-build       ship the image already built here
#
# Targets are anything `ssh` accepts — an ~/.ssh/config alias or user@host. WATCHCAT_AGENT_DIR
# (default: project/watchcat-agent) is the path under each remote home holding that host's
# docker-compose.yml and .env. The remote .env is never touched: the token lives there only.
#
# Once the image is published to a registry this script stops being needed — the host does
# `docker compose pull && docker compose up -d` instead (.github/workflows/release-agent.yml).
set -euo pipefail

DIR="${WATCHCAT_AGENT_DIR:-project/watchcat-agent}"
IMAGE="watchcat-agent:latest"
BUILD=1
HOSTS=()

for arg in "$@"; do
  case "$arg" in
    --skip-build) BUILD=0 ;;
    -*) echo "unknown option: $arg" >&2; exit 2 ;;
    *) HOSTS+=("$arg") ;;
  esac
done

if [ "${#HOSTS[@]}" -eq 0 ]; then
  echo "usage: ./agent-build.sh <ssh-target> [more targets...] [--skip-build]" >&2
  echo "   eg: ./agent-build.sh tk" >&2
  exit 2
fi

cd "$(dirname "$0")"

# Everything remote goes through this so the docker-group / sudo question is answered once.
REMOTE_DOCKER='if docker info >/dev/null 2>&1; then echo docker; else echo "sudo docker"; fi'

for HOST in "${HOSTS[@]}"; do
  echo "==================== $HOST ===================="

  if ! ssh "$HOST" "test -f $DIR/docker-compose.yml"; then
    echo "No $DIR/docker-compose.yml on $HOST." >&2
    echo "Copy apps/agent/docker-compose.example.yml there and set WATCHCAT_AGENT_TOKEN in" >&2
    echo "$DIR/.env first — see docs/security.md#the-agent." >&2
    exit 1
  fi

  if [ "$BUILD" -eq 1 ]; then
    # Built per host: a fleet is rarely all one architecture, and Docker's cache makes a repeat
    # build for an architecture already done almost free.
    case "$(ssh "$HOST" uname -m)" in
      x86_64) PLATFORM=linux/amd64 ;;
      aarch64 | arm64) PLATFORM=linux/arm64 ;;
      *) echo "unknown architecture on $HOST" >&2; exit 1 ;;
    esac
    echo "==> build for $PLATFORM"
    DOCKER_DEFAULT_PLATFORM="$PLATFORM" docker build -f apps/agent/Dockerfile -t "$IMAGE" .
  fi

  # Saved to a file and sent with rsync rather than piped straight into ssh: a pipe that drops
  # halfway through starts over, rsync --partial resumes.
  TARBALL="${TMPDIR:-/tmp}/watchcat-agent.tar.gz"
  echo "==> save image -> $TARBALL"
  docker save "$IMAGE" | gzip -1 > "$TARBALL"

  echo "==> ship image -> $HOST"
  ssh "$HOST" "mkdir -p $DIR"
  attempt=0
  until rsync -a --inplace --partial --progress --timeout=60 \
      -e 'ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o IPQoS=throughput' \
      "$TARBALL" "$HOST:$DIR/.agent.tar.gz"; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 10 ]; then echo "upload keeps failing; giving up" >&2; exit 1; fi
    echo "--- upload interrupted, resuming (attempt $attempt)"
    sleep 5
  done
  rm -f "$TARBALL"

  echo "==> restart on $HOST"
  # shellcheck disable=SC2087  # $DIR and $REMOTE_DOCKER expand here on purpose.
  ssh "$HOST" bash -s <<EOF
set -euo pipefail
cd "\$HOME/$DIR"
DOCKER=\$($REMOTE_DOCKER)
\$DOCKER load -i .agent.tar.gz
rm -f .agent.tar.gz
if [ ! -f .env ]; then
  echo "WARNING: no .env in $DIR — the agent refuses to start without WATCHCAT_AGENT_TOKEN." >&2
fi
# --force-recreate because compose compares the image *name*, not its id: a container already
# running under \`watchcat-agent\` is left alone even after that tag has moved to the image
# just loaded.
\$DOCKER compose up -d --force-recreate
sleep 2
\$DOCKER compose ps
echo "--- agent log"
\$DOCKER logs watchcat-agent 2>&1 | tail -6
EOF
done
