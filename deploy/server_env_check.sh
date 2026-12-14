#!/bin/bash
pid=$(pgrep -f 'node server/index.js' | head -1)
echo PID=$pid
tr '\0' '\n' < /proc/$pid/environ | grep -E '^(PGHOST|PGPORT|PGDATABASE|PGUSER|PORT)=' || true
