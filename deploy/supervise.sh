#!/bin/bash
# Простой супервайзер: раз в 30 секунд проверяет PostgreSQL и API и поднимает их при падении.
R=/var/www/site/skorokhod
BIN="$R/tools/pg/usr/lib/postgresql/16/bin"
export PATH="$R/tools/node/bin:$PATH"
export LD_LIBRARY_PATH="$R/tools/pg/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
export PGPASSWORD=postgres

while true; do
  if ! "$BIN/pg_isready" -h 127.0.0.1 -p 55432 -U postgres >/dev/null 2>&1; then
    bash "$R/deploy/server_pg_start.sh" >> "$R/logs/supervisor.log" 2>&1 || true
  fi
  if ! curl -fsS http://127.0.0.1:3000/api/v1/health >/dev/null 2>&1; then
    bash "$R/deploy/server_app_start.sh" >> "$R/logs/supervisor.log" 2>&1 || true
  fi
  sleep 30
done
