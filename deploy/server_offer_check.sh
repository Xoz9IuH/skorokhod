#!/bin/bash
export LD_LIBRARY_PATH=/var/www/site/skorokhod/tools/pg/usr/lib/x86_64-linux-gnu
export PGPASSWORD=postgres
PSQL=/var/www/site/skorokhod/tools/pg/usr/lib/postgresql/16/bin/psql
$PSQL -h 127.0.0.1 -p 55432 -U postgres -d skorokhod -c "SELECT order_id, order_no FROM orders ORDER BY order_id DESC LIMIT 5;"
$PSQL -h 127.0.0.1 -p 55432 -U postgres -d skorokhod -c "SELECT offer_id, shipment_id, courier_id, status FROM courier_offers ORDER BY offer_id DESC LIMIT 5;"
