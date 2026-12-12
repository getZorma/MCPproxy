#!/bin/sh
# Container entrypoint: validate configuration, migrate the database, start the server.
set -eu

# Docker sets HOSTNAME to the container id; the server must listen on all interfaces.
HOSTNAME=0.0.0.0
export HOSTNAME

if [ -z "${MASTER_KEY_FILE:-}" ]; then
  echo "MASTER_KEY_FILE is not set" >&2
  exit 1
fi
case "$MASTER_KEY_FILE" in
  /*) ;;
  *)
    echo "MASTER_KEY_FILE must be an absolute path (got $MASTER_KEY_FILE)" >&2
    exit 1
    ;;
esac
if [ ! -r "$MASTER_KEY_FILE" ]; then
  echo "MASTER_KEY_FILE ($MASTER_KEY_FILE) is not readable by uid $(id -u)" >&2
  exit 1
fi
key_bytes=$(wc -c < "$MASTER_KEY_FILE")
if [ "$key_bytes" -ne 32 ]; then
  echo "MASTER_KEY_FILE must contain exactly 32 bytes (found $key_bytes)" >&2
  exit 1
fi

# Validates every environment variable (and exits with a readable message when one is wrong),
# then applies pending migrations under a database lock. Safe to run on every start.
node /app/migrate.mjs

exec node /app/apps/web/server.js
