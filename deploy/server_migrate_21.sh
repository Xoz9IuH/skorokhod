#!/bin/bash
# Обновление схемы на сервере без пересоздания базы: применяем только новые
# миграции (идемпотентны) и проверяем, что данные на месте.
set -uo pipefail
R=/var/www/site/skorokhod
BIN="$R/tools/pg/usr/lib/postgresql/16/bin"
LIB="$R/tools/pg/usr/lib/x86_64-linux-gnu"
export LD_LIBRARY_PATH="$LIB:${LD_LIBRARY_PATH:-}"
export PATH="$BIN:$PATH"
export PGPASSWORD=postgres
cd "$R/db"

echo '--- backup before migration ---'
"$BIN/pg_dump" -h 127.0.0.1 -p 55432 -U postgres -d skorokhod \
  -f "$R/backups/skorokhod_before_21.dump" 2>/dev/null && echo BACKUP_OK || echo BACKUP_SKIPPED

echo '--- 21_order_economics.sql ---'
psql -h 127.0.0.1 -p 55432 -U postgres -d skorokhod -f 21_order_economics.sql > "$R/logs/migration_21.log" 2>&1
echo "exit=$?"
tail -4 "$R/logs/migration_21.log"
grep -i 'ERROR' "$R/logs/migration_21.log" | head -5 || true

echo '--- checks ---'
psql -h 127.0.0.1 -p 55432 -U postgres -d skorokhod -tAc \
  "SELECT (SELECT count(*) FROM delivery_zones WHERE active AND min_lat IS NOT NULL) || ' zones, ' ||
          (SELECT count(*) FROM courier_compensations) || ' compensations, ' ||
          (SELECT count(*) FROM shipments) || ' shipments, ' ||
          (SELECT count(*) FROM orders) || ' orders';"
psql -h 127.0.0.1 -p 55432 -U postgres -d skorokhod -tAc \
  "SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname='orders_source_check';"
