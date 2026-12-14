-- =====================================================================
--  СкороХод — этапы 5–8
--  Демонстрация серверной логики: расчёт стоимости, маршрут,
--  доставка с POD и COD, закрытие смены, претензия, импорт, RLS.
--  Каждая операция выполняется в транзакции и откатывается,
--  поэтому демонстрационные записи не остаются в базе.
-- =====================================================================
\set ON_ERROR_STOP on

SET app.user_id = '1';
SET app.ip = '10.0.0.10';
SET app.role = 'admin';

\echo '=== 1. Калькулятор стоимости доставки ==='
SELECT * FROM fn_calc_delivery_cost(
    (SELECT contract_id FROM contracts WHERE status = 'ACTIVE' ORDER BY contract_id LIMIT 1),
    2, 2.5, 0.02, true, ARRAY['PACK']::varchar[], current_date);

\echo '=== 2. Полный цикл: заявка -> забор -> склад -> маршрут -> доставка ==='
BEGIN;
SELECT 'заявка' AS step, order_no, total_amount
  FROM sp_order_create(
        2,
        (SELECT user_id FROM users WHERE login = 'operator1'),
        'SITE',
        '[{"weight": 2.5, "volume": 0.02, "value": 5000, "cod": 1200, "urgent": false, "zone": 2, "services": ["PACK"]}]'::jsonb);

WITH s AS (
    SELECT shipment_id, tracking_no FROM shipments
     WHERE order_id = (SELECT max(order_id) FROM orders)
)
SELECT 'забор' AS step, s.tracking_no
  FROM s
 CROSS JOIN LATERAL (SELECT sp_change_shipment_status(s.tracking_no, 'PICKED_UP',
        (SELECT user_id FROM users WHERE login = 'operator1'), 'Забран у отправителя')) x;

WITH s AS (
    SELECT tracking_no FROM shipments WHERE order_id = (SELECT max(order_id) FROM orders)
)
SELECT 'склад' AS step, s.tracking_no
  FROM s
 CROSS JOIN LATERAL (SELECT sp_change_shipment_status(s.tracking_no, 'AT_WAREHOUSE',
        (SELECT user_id FROM users WHERE login = 'operator1'), 'Принят на склад')) x;

-- маршрут на существующую зону и курьера (демонстрационный)
INSERT INTO routes (route_no, courier_id, vehicle_id, zone_id, route_date, planned_start, status)
SELECT 'MR-DEMO-0001',
       (SELECT courier_id FROM users WHERE login = 'courier1'),
       (SELECT vehicle_id FROM vehicles WHERE capacity_kg >= 300 ORDER BY vehicle_id LIMIT 1),
       2, current_date, now(), 'PLANNED';

SELECT 'маршрут' AS step, sp_route_assign_shipment(
    (SELECT route_id FROM routes WHERE route_no = 'MR-DEMO-0001'),
    (SELECT tracking_no FROM shipments WHERE order_id = (SELECT max(order_id) FROM orders)),
    (SELECT user_id FROM users WHERE login = 'dispatcher1'));

SELECT 'старт' AS step, sp_route_start(
    (SELECT route_id FROM routes WHERE route_no = 'MR-DEMO-0001'),
    (SELECT user_id FROM users WHERE login = 'dispatcher1')), 'ok';

DO $$
DECLARE s record;
BEGIN
    FOR s IN SELECT tracking_no FROM shipments WHERE order_id = (SELECT max(order_id) FROM orders) LOOP
        PERFORM sp_change_shipment_status(s.tracking_no, 'DELIVERED',
            (SELECT user_id FROM users WHERE login = 'courier1'), 'Доставлено, POD фото');
    END LOOP;
END $$;

\echo '--- результат доставки ---'
SELECT s.tracking_no, s.status_code, s.delivered_at IS NOT NULL AS has_delivery_time,
       (SELECT count(*) FROM cod_settlements c WHERE c.shipment_id = s.shipment_id) AS cod_rows
  FROM shipments s
 WHERE s.order_id = (SELECT max(order_id) FROM orders);
ROLLBACK;

\echo '=== 3. Смена курьера: закрытие при несверенном COD запрещено ==='
BEGIN;
UPDATE courier_shifts SET status = 'CLOSED', closed_at = started_at + interval '1 hour'
 WHERE status = 'OPEN' AND courier_id = (SELECT courier_id FROM users WHERE login = 'courier1');
SET app.user_id = '6';
SELECT sp_shift_open((SELECT courier_id FROM users WHERE login = 'courier1')) AS shift_id;
DO $$
DECLARE v_shift bigint;
BEGIN
    SELECT shift_id INTO v_shift FROM courier_shifts WHERE status = 'OPEN' ORDER BY shift_id DESC LIMIT 1;
    BEGIN
        PERFORM sp_shift_close(v_shift, 100);
        RAISE NOTICE 'смена закрыта (COD сверен)';
    EXCEPTION WHEN OTHERS THEN
        RAISE NOTICE 'ожидаемая ошибка: %', SQLERRM;
    END;
END $$;
ROLLBACK;

\echo '=== 4. Решение по претензии ==='
BEGIN;
SELECT 'претензия' AS step, c.claim_no, c.amount_claimed, c.resolution, c.status
  FROM claims c WHERE c.status = 'NEW' ORDER BY c.claim_id LIMIT 1;
SELECT 'решение' AS step, sp_claim_decide(c.claim_id, 'PARTIAL', round(c.amount_claimed * 0.5, 2),
        (SELECT user_id FROM users WHERE login = 'operator1'), 'Частичное удовлетворение')
  FROM claims c WHERE c.status = 'NEW' ORDER BY c.claim_id LIMIT 1;
SELECT claim_no, resolution, compensation_amount, status FROM claims
 WHERE claim_id = (SELECT max(claim_id) FROM claim_compensations);
ROLLBACK;

\echo '=== 5. Импорт с контролем ошибок ==='
BEGIN;
INSERT INTO import_batches (import_type, file_name, rows_total, started_by)
VALUES ('ORDERS', 'demo_import.csv', 3, (SELECT user_id FROM users WHERE login = 'operator1'))
RETURNING batch_id;
SELECT sp_import_finish(currval(pg_get_serial_sequence('import_batches', 'batch_id'))::bigint, 2, 1,
    jsonb_build_array(jsonb_build_object('line', 3, 'error', 'Не указан вес отправления')));
SELECT file_name, rows_loaded, rows_failed, status FROM import_batches ORDER BY batch_id DESC LIMIT 1;
ROLLBACK;

\echo '=== 6. Изоляция данных клиента (RLS) ==='
BEGIN;
SET LOCAL app.role = 'client';
SET LOCAL app.client_id = '2';
SELECT 'client sees' AS who, count(*) AS shipments FROM shipments;
SET LOCAL app.client_id = '3';
SELECT 'other client sees' AS who, count(*) AS shipments FROM shipments;
ROLLBACK;

\echo '=== 7. Отчёты этапов 5–8 ==='
SELECT * FROM v_courier_performance ORDER BY total_stops DESC LIMIT 5;
SELECT * FROM v_ar_aging ORDER BY debt_amount DESC LIMIT 3;
SELECT * FROM v_claims_quality WHERE total_claims > 0;

\echo '=== Проверка серверной логики этапов 5–8 завершена ==='
