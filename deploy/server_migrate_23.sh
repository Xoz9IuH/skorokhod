#!/bin/bash
# Применение миграции 23 (контур администратора БД: мониторинг и архивация).
set -euo pipefail
R=/var/www/site/skorokhod
BIN="$R/tools/pg/usr/lib/postgresql/16/bin"
export LD_LIBRARY_PATH="$R/tools/pg/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
export PGPASSWORD=postgres
"$BIN/psql" -h 127.0.0.1 -p 55432 -U postgres -d skorokhod -q -v ON_ERROR_STOP=1 \
  -f "$R/db/23_db_admin_archive.sql"
"$BIN/psql" -h 127.0.0.1 -p 55432 -U postgres -d skorokhod -c \
  "SELECT status, score, connections_used, cache_hit_pct, dead_ratio_pct FROM fn_db_health();"
echo MIGRATION_23_OK
