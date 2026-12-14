#!/bin/bash
set -euo pipefail
R=/var/www/site/skorokhod
export PATH="$R/tools/node/bin:$PATH"

# освобождаем порт 3000 от временного тестового сервера и старой копии приложения
pkill -f "python3 -m http.server 3000" 2>/dev/null || true
pkill -f "node server/index.js" 2>/dev/null || true
sleep 1

cd "$R/app"
SECRET_FILE="$R/run/jwt_secret"
if [ -f "$SECRET_FILE" ]; then
  JWT_SECRET="$(cat "$SECRET_FILE")"
else
  JWT_SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  echo "$JWT_SECRET" > "$SECRET_FILE"
  chmod 600 "$SECRET_FILE"
fi
nohup env PGHOST=127.0.0.1 PGPORT=55432 PGDATABASE=skorokhod \
  PGUSER=postgres PGPASSWORD=postgres PORT=3000 JWT_SECRET="$JWT_SECRET" \
  NODE_ENV=production OFFER_TTL_SECONDS="${OFFER_TTL_SECONDS:-20}" \
  PG_BIN_DIR="$R/tools/pg/usr/lib/postgresql/16/bin" \
  PG_LIB_DIR="$R/tools/pg/usr/lib/x86_64-linux-gnu" \
  BACKUP_DIR="$R/backups" \
  node server/index.js > "$R/logs/app.log" 2>&1 &
echo $! > "$R/run/app.pid"
sleep 2
curl -fsS http://127.0.0.1:3000/api/v1/health
echo
echo APP_STARTED
