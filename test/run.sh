#!/bin/bash
# Checks the database rules in a throwaway Postgres. `test/run.sh serve` also serves the app on port 4871 to try by hand.
set -euo pipefail
cd "$(dirname "$0")/.."
BIN="${PG_BIN:-/Applications/Postgres.app/Contents/Versions/18/bin}"; PORT=$((54000 + $$ % 1000))
DIR="$(mktemp -d)"
trap '"$BIN/pg_ctl" -D "$DIR/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR"' EXIT
trap 'kill "${SERVER:-}" 2>/dev/null; exit 0' TERM INT HUP
"$BIN/initdb" -D "$DIR/db" -U postgres -A trust >/dev/null
"$BIN/pg_ctl" -D "$DIR/db" -w -l "$DIR/log" -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" start >/dev/null || { cat "$DIR/log"; exit 1; }
run() { "$BIN/psql" -h 127.0.0.1 -p $PORT -U postgres -qAt -v ON_ERROR_STOP=1 -f "$1"; }
run test/supabase-stub.sql; run supabase/schema.sql; run supabase/002-portions.sql; run supabase/003-recipes.sql; run supabase/004-two-step.sql
run test/rules.sql 2>&1 | grep -vE '^$' | sed 's/^psql:[^ ]* //'
echo "All database checks passed."
if [ "${1:-}" = serve ]; then node test/dev-server.mjs "$BIN/psql" $PORT "${APP_PORT:-4871}" & SERVER=$!; wait "$SERVER"; fi
