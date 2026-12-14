#!/bin/bash
set -euo pipefail
R=/var/www/site/skorokhod
mkdir -p "$R/tools/pg" /tmp/pgdeb
cd /tmp/pgdeb
for p in postgresql-16 postgresql-client-16 postgresql-common libpq5 libllvm17t64 libxslt1.1; do
  apt-get download "$p"
done
for f in *.deb; do dpkg-deb -x "$f" "$R/tools/pg"; done
BIN="$R/tools/pg/usr/lib/postgresql/16/bin"
LIB="$R/tools/pg/usr/lib/x86_64-linux-gnu"
export LD_LIBRARY_PATH="$LIB:${LD_LIBRARY_PATH:-}"
export PATH="$BIN:$PATH"
echo "PG binaries:"
ls "$BIN" | head -5
"$BIN/postgres" --version
