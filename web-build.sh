#!/usr/bin/env bash
#
# Deploy watchcat itself — the api and the dashboard — to the server it runs on.
# For the agent that goes on each *watched* host, use ./agent-build.sh.
#
# The server never builds: a 1 GB box cannot run `pnpm deploy` or `next build` (they OOM after
# minutes of GC). Images are cross-built for the server's CPU architecture and streamed with
# `docker save | docker load`, so no registry is needed.
#
#   ./web-build.sh tk                build, ship, sync, restart on `ssh tk`
#   ./web-build.sh tk --skip-build   ship the images already built here, sync, restart
#   ./web-build.sh tk --sync-only    rsync only (compose file, watchcat.yml, docs)
#   ./web-build.sh tk --dry-run      show what rsync would change, touch nothing
#
# The target is the first argument — anything `ssh` accepts, so an ~/.ssh/config alias or
# user@host. It falls back to WATCHCAT_HOST; with neither it stops. WATCHCAT_DIR (default: watchcat)
# is the directory on the remote home. The remote .env is never touched: secrets live on the
# server only. watchcat.yml IS synced, because it is edited here.
set -euo pipefail

HOST="${WATCHCAT_HOST:-}"
DIR="${WATCHCAT_DIR:-watchcat}"
IMAGES="watchcat-api:latest watchcat-web:latest"
BUILD=1
SHIP=1
DEPLOY=1
DRY_RUN=""

# The first bare word is the ssh target; everything else is a flag. Naming the host on the
# command line beats an environment variable you have to remember you exported.
HOST_GIVEN=0
for arg in "$@"; do
  case "$arg" in
    --skip-build) BUILD=0 ;;
    --sync-only) BUILD=0; SHIP=0; DEPLOY=0 ;;
    --dry-run | -n) DRY_RUN="--dry-run"; BUILD=0; SHIP=0; DEPLOY=0 ;;
    -*) echo "unknown option: $arg" >&2; exit 2 ;;
    *)
      if [ "$HOST_GIVEN" -eq 1 ]; then
        echo "only one ssh target is accepted, got a second: $arg" >&2
        exit 2
      fi
      HOST="$arg"
      HOST_GIVEN=1
      ;;
  esac
done

if [ -z "$HOST" ]; then
  echo "usage: ./web-build.sh <ssh-target> [--skip-build | --sync-only | --dry-run]" >&2
  echo "   or: WATCHCAT_HOST=<ssh-target> ./web-build.sh" >&2
  exit 2
fi

cd "$(dirname "$0")"

# Everything remote goes through this so the docker-group / sudo question is answered once.
REMOTE_DOCKER='if docker info >/dev/null 2>&1; then echo docker; else echo "sudo docker"; fi'

if ! ssh "$HOST" 'command -v rsync >/dev/null'; then
  echo "rsync is not installed on $HOST. Run there:  sudo dnf install -y rsync" >&2
  exit 1
fi

if [ "$BUILD" -eq 1 ]; then
  case "$(ssh "$HOST" uname -m)" in
    x86_64) PLATFORM=linux/amd64 ;;
    aarch64 | arm64) PLATFORM=linux/arm64 ;;
    *) echo "unknown remote architecture" >&2; exit 1 ;;
  esac
  echo "==> build for $PLATFORM"
  DOCKER_DEFAULT_PLATFORM="$PLATFORM" docker compose build
fi

if [ "$SHIP" -eq 1 ]; then
  # Saved to a file and sent with rsync rather than piped straight into ssh: a pipe that drops
  # halfway through a 400 MB stream starts over, rsync --partial resumes.
  #
  # Not gzipped, on purpose. `docker save` already emits compressed layer blobs, so `gzip -1`
  # bought 0.35% (203,187,200 -> 202,485,301 bytes) and cost the delta: rsync against the
  # previous upload matched 246x on the raw tar and 1.23x on the gzipped one.
  TARBALL="${TMPDIR:-/tmp}/watchcat-images.tar"
  echo "==> save images -> $TARBALL"
  # shellcheck disable=SC2086  # IMAGES is a word list on purpose.
  docker save $IMAGES > "$TARBALL"
  echo "==> ship images -> $HOST"
  ssh "$HOST" "mkdir -p $DIR"
  # --inplace so a hard-dropped connection leaves what arrived in the destination file, then the
  # next attempt continues from there. The keepalives stop macOS ssh from dying with "Result too
  # large" on a slow link.
  attempt=0
  # --no-whole-file is the default for a remote transfer, but stated here because it is the
  # whole point: without it the kept .images.tar on the server buys nothing.
  until rsync -a --inplace --partial --progress --timeout=60 --no-whole-file \
      -e 'ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o IPQoS=throughput' \
      "$TARBALL" "$HOST:$DIR/.images.tar"; do
    attempt=$((attempt + 1))
    # The link drops every 5-6 MB (macOS ssh, "Result too large"), so a first upload with no
    # delta base needs tens of resumes. 10 was below what one full transfer costs.
    if [ "$attempt" -ge 40 ]; then echo "upload keeps failing; giving up" >&2; exit 1; fi
    echo "--- upload interrupted, resuming (attempt $attempt)"
    sleep 5
  done
  # Deliberately not deleted after loading. rsync sends only the blocks that differ from the
  # file already there, so the next deploy ships the changed layers instead of the whole image
  # — ~0.4 MB against ~200 MB. The cost is that much disk sitting on the server.
  ssh "$HOST" "cd $DIR && \$($REMOTE_DOCKER) load -i .images.tar"
  rm -f "$TARBALL"
fi

echo "==> rsync -> $HOST:~/$DIR"
# shellcheck disable=SC2086  # DRY_RUN is empty or one flag.
rsync -az --delete $DRY_RUN \
  --filter='protect .env' \
  --filter='protect data/' \
  --filter='protect .images.tar' \
  --exclude='.git' \
  --exclude='.claude' \
  --exclude='node_modules' \
  --exclude='dist' \
  --exclude='.next' \
  --exclude='apps/api/src/generated' \
  --exclude='*.db' \
  --exclude='*.db-journal' \
  --exclude='*.swp' \
  --exclude='.DS_Store' \
  --exclude='.env' \
  --exclude='.env.local' \
  -v --stats \
  ./ "$HOST:$DIR/"

if [ "$DEPLOY" -eq 0 ]; then
  exit 0
fi

echo "==> restart on $HOST"
# shellcheck disable=SC2087  # $DIR and $REMOTE_DOCKER expand here on purpose; the rest runs remotely.
ssh "$HOST" bash -s <<EOF
set -euo pipefail
cd "\$HOME/$DIR"
DOCKER=\$($REMOTE_DOCKER)
if [ ! -f .env ]; then
  echo "WARNING: no .env on the server — alerts will not be sent. cp .env.example .env and set DISCORD_WEBHOOK_URL." >&2
fi
# No --build: the images were just loaded. --force-recreate because compose compares the image
# *name*, not its id — a container already running under 'watchcat-web' is left alone even after
# that tag has moved to a freshly loaded image, which silently keeps the old dashboard serving.
\$DOCKER compose up -d --force-recreate
\$DOCKER image prune -f >/dev/null
\$DOCKER compose ps
echo "--- api log"
\$DOCKER compose logs --tail=20 api
EOF
