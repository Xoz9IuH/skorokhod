#!/bin/bash
# Проверка админских сценариев «СкороХод» на сервере: бэкап, восстановление, пользователи.
set -euo pipefail
R=/var/www/site/skorokhod
BIN="$R/tools/pg/usr/lib/postgresql/16/bin"
export LD_LIBRARY_PATH="$R/tools/pg/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
export PGPASSWORD=postgres
PSQL="$BIN/psql -h 127.0.0.1 -p 55432 -U postgres -d skorokhod"
NODE="$R/tools/node/bin/node"
API=https://skorokhod2026.duckdns.org/api/v1

echo "== 1. Маркерная запись =="
MARK="RST$(date +%H%M%S)"
$PSQL -q -c "INSERT INTO clients (client_no, client_type, name, status) VALUES ('$MARK','LEGAL','Restore Test','ACTIVE')"
echo "marker=$MARK"

echo "== 2. Резервная копия через админку =="
cat > /tmp/backup_api.js <<JS
const B='$API';
(async()=>{
  const d=await (await fetch(B+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({login:'admin',password:'admin123'})})).json();
  const H={Authorization:'Bearer '+d.token,'Content-Type':'application/json'};
  const r=await fetch(B+'/admin/backups',{method:'POST',headers:H,body:'{}'});
  const b=await r.json();
  console.log(r.status+' '+JSON.stringify(b));
  require('fs').writeFileSync('/tmp/backup.json',JSON.stringify(b));
})();
JS
$NODE /tmp/backup_api.js
BID=$($NODE -e "console.log(JSON.parse(require('fs').readFileSync('/tmp/backup.json')).backup_id)")
FNAME=$($NODE -e "console.log(JSON.parse(require('fs').readFileSync('/tmp/backup.json')).file_name)")
echo "backup_id=$BID file=$FNAME"

echo "== 3. Имитация инцидента: удаление =="
$PSQL -q -c "DELETE FROM clients WHERE client_no='$MARK'"
BEFORE=$($PSQL -tAc "SELECT count(*) FROM clients WHERE client_no='$MARK'")
echo "после удаления: $BEFORE"

echo "== 4. Восстановление через админку =="
cat > /tmp/restore_api.js <<JS
const B='$API';
(async()=>{
  const d=await (await fetch(B+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({login:'admin',password:'admin123'})})).json();
  const H={Authorization:'Bearer '+d.token,'Content-Type':'application/json'};
  const r=await fetch(B+'/admin/backups/$BID/restore',{method:'POST',headers:H,body:JSON.stringify({confirm:'$FNAME'})});
  console.log(r.status+' '+await r.text());
})();
JS
$NODE /tmp/restore_api.js
AFTER=$($PSQL -tAc "SELECT count(*) FROM clients WHERE client_no='$MARK'")
echo "после восстановления: $AFTER"

echo "== 5. Уборка маркера =="
$PSQL -q -c "DELETE FROM clients WHERE client_no='$MARK'"

echo "== 6. Итог =="
if [ "$BEFORE" = "0" ] && [ "$AFTER" = "1" ]; then echo "RESTORE_TEST=PASS"; else echo "RESTORE_TEST=FAIL"; exit 1; fi
