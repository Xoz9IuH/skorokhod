#!/bin/bash
set -uo pipefail
R=/var/www/site/skorokhod
BIN="$R/tools/pg/usr/lib/postgresql/16/bin"
LIB="$R/tools/pg/usr/lib/x86_64-linux-gnu"
export LD_LIBRARY_PATH="$LIB:${LD_LIBRARY_PATH:-}"
export PATH="$BIN:$PATH"
export PGPASSWORD=postgres
cd "$R/db"
psql -h 127.0.0.1 -p 55432 -U postgres -d postgres -f main.sql > "$R/logs/main_deploy.log" 2>&1
echo "exit=$?"
tail -8 "$R/logs/main_deploy.log"
echo '--- errors ---'
grep -i 'ERROR' "$R/logs/main_deploy.log" | head -10 || true
echo '--- counts ---'
psql -h 127.0.0.1 -p 55432 -U postgres -d skorokhod -tAc "SELECT (SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('public','audit','log')) || ' tables';"
