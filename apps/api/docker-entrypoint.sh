#!/bin/sh
set -e

# Bring the SQLite file up to the current schema before the app opens it. Safe to run on every
# start: `migrate deploy` applies only migrations that have not been applied yet.
echo "watchcat: applying database migrations..."
npx --no-install prisma migrate deploy

exec node dist/main.js
