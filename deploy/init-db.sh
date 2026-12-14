#!/bin/bash
set -euo pipefail
export PGPASSWORD="${PGPASSWORD:-postgres}"

echo "Ожидание PostgreSQL..."
until pg_isready -h db -U postgres -d skorokhod >/dev/null 2>&1; do sleep 2; done

echo "Проверка развёрнутой схемы..."
if psql -h db -U postgres -d skorokhod -tAc "SELECT 1 FROM information_schema.tables WHERE table_name='shipments' LIMIT 1" | grep -q 1; then
  echo "БД уже развёрнута — пропускаем main.sql"
  exit 0
fi

echo "Развёртывание схемы и демоданных..."
cd /db
psql -h db -U postgres -d postgres -f main.sql
echo "Готово."
