#!/bin/bash
set -euo pipefail
R=/var/www/site/skorokhod
BIN="$R/tools/pg/usr/lib/postgresql/16/bin"
LIB="$R/tools/pg/usr/lib/x86_64-linux-gnu"
export LD_LIBRARY_PATH="$LIB:${LD_LIBRARY_PATH:-}"
export PATH="$BIN:$PATH"
mkdir -p "$R/data" "$R/run" "$R/logs"

if [ ! -f "$R/data/pgdata/PG_VERSION" ]; then
  initdb -D "$R/data/pgdata" -A trust -U postgres --encoding=UTF8 --locale=C
fi

if ! pg_isready -h 127.0.0.1 -p 55432 -U postgres >/dev/null 2>&1; then
  pg_ctl -D "$R/data/pgdata" -o "-p 55432 -k $R/run -c listen_addresses=127.0.0.1" -l "$R/logs/pg.log" start
fi

sleep 2
psql -h 127.0.0.1 -p 55432 -U postgres -d postgres -c "ALTER USER postgres PASSWORD 'postgres';"
psql -h 127.0.0.1 -p 55432 -U postgres -d postgres -tAc "SELECT version();"
echo PG_READY
