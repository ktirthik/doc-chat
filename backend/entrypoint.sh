#!/bin/sh
set -e
echo "[entrypoint] Running DB migrations..."
node dist/db/migrate.js
echo "[entrypoint] Starting backend..."
exec node dist/index.js
