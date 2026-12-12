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
# A missing file is judged by migrate.mjs, which knows whether the database already holds data
# sealed with a key (and names that key id). The container never generates a key.
if [ -e "$MASTER_KEY_FILE" ]; then
  if [ ! -r "$MASTER_KEY_FILE" ]; then
    echo "MASTER_KEY_FILE ($MASTER_KEY_FILE) is not readable by uid $(id -u)" >&2
    exit 1
  fi
  key_bytes=$(wc -c < "$MASTER_KEY_FILE")
  if [ "$key_bytes" -ne 32 ]; then
    echo "MASTER_KEY_FILE must contain exactly 32 bytes (found $key_bytes)" >&2
    exit 1
  fi
fi

# Validates every environment variable (and exits with a readable message when one is wrong),
# applies pending migrations under a database lock (safe to run on every start) and checks the
# master key against the stored data (missing or wrong key: refuse, write nothing).
node /app/migrate.mjs

exec node /app/apps/web/server.js
