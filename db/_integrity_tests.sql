-- =====================================================================
--  Служебный сценарий проверки ограничений целостности (приложение З).
--  Каждая проверка выполняется в отдельной транзакции и откатывается.
--  Ожидаемые ошибки не прерывают выполнение скрипта.
-- =====================================================================
\set ON_ERROR_STOP off

\echo 'TEST 01. Нарушение внешнего ключа: несуществующий клиент в заявке'
BEGIN;
INSERT INTO orders (order_no, client_id, contract_id, source, status, total_amount, payment_status)
VALUES ('ORD-BAD-0001', 999999, 1, 'SITE', 'NEW', 100, 'UNPAID');
ROLLBACK;

\echo 'TEST 02. Нарушение уникальности: повторный трек-номер'
BEGIN;
INSERT INTO shipments (order_id, tracking_no, weight_kg, volume_m3, declared_value, cod_amount,
                       status_code, zone_id, delivery_cost, created_at, sla_deadline)
SELECT order_id, tracking_no, 1, 0.01, 100, 0, 'NEW', 1, 100, now(), now() + interval '24 hours'
  FROM shipments ORDER BY shipment_id LIMIT 1;
ROLLBACK;

\echo 'TEST 03. Нарушение CHECK: вес отправления 900 кг (максимум 500 кг)'
BEGIN;
INSERT INTO shipments (order_id, tracking_no, weight_kg, volume_m3, declared_value, cod_amount,
                       status_code, zone_id, delivery_cost, created_at, sla_deadline)
SELECT order_id, 'SKH-BAD-900', 900, 0.01, 100, 0, 'NEW', 1, 100, now(), now() + interval '24 hours'
  FROM orders ORDER BY order_id LIMIT 1;
ROLLBACK;

\echo 'TEST 04. Нарушение CHECK: оплаченная сумма больше суммы счёта'
BEGIN;
UPDATE invoices SET paid_amount = amount + 1 WHERE invoice_id = 1;
ROLLBACK;

\echo 'TEST 05. Нарушение CHECK: дата окончания периода раньше начала'
BEGIN;
UPDATE invoices SET period_to = period_from - 1 WHERE invoice_id = 1;
ROLLBACK;

\echo 'TEST 06. Нарушение уникальности: второй действующий договор клиента'
BEGIN;
INSERT INTO contracts (client_id, contract_no, tariff_id, payment_terms, sla_hours, valid_from, status)
SELECT c.client_id, 'CTR-BAD-0001', t.tariff_id, 'POSTPAID', 24, current_date, 'ACTIVE'
  FROM contracts c CROSS JOIN tariffs t
 WHERE c.status = 'ACTIVE' AND t.status = 'ACTIVE'
 ORDER BY c.contract_id LIMIT 1;
ROLLBACK;

\echo 'TEST 07. Недопустимый переход статуса: NEW -> DELIVERED'
BEGIN;
UPDATE shipments SET status_code = 'DELIVERED', delivered_at = now()
 WHERE shipment_id = (SELECT shipment_id FROM shipments WHERE status_code = 'NEW' ORDER BY shipment_id LIMIT 1);
ROLLBACK;

\echo 'TEST 08. Перегруз транспортного средства (вместимость 20 кг)'
BEGIN;
INSERT INTO routes (route_no, courier_id, vehicle_id, zone_id, route_date, planned_start, status)
SELECT 'MR-TEST-CAP', courier_id, vehicle_id, 1, current_date + 1, now() + interval '1 day', 'PLANNED'
  FROM vehicles WHERE capacity_kg = 20;
INSERT INTO route_stops (route_id, shipment_id, sequence_no)
SELECT (SELECT route_id FROM routes WHERE route_no = 'MR-TEST-CAP'), 861, 1;
INSERT INTO route_stops (route_id, shipment_id, sequence_no)
SELECT (SELECT route_id FROM routes WHERE route_no = 'MR-TEST-CAP'), 246, 2;
INSERT INTO route_stops (route_id, shipment_id, sequence_no)
SELECT (SELECT route_id FROM routes WHERE route_no = 'MR-TEST-CAP'), 582, 3;
ROLLBACK;

\echo 'TEST 09. Дублирование последовательности точек маршрута'
BEGIN;
INSERT INTO route_stops (route_id, shipment_id, sequence_no)
SELECT (SELECT route_id FROM routes WHERE route_date > current_date ORDER BY route_id LIMIT 1), 861, 1;
INSERT INTO route_stops (route_id, shipment_id, sequence_no)
SELECT (SELECT route_id FROM routes WHERE route_date > current_date ORDER BY route_id LIMIT 1), 246, 1;
ROLLBACK;

\echo 'TEST 10. Нарушение CHECK: отрицательная сумма наложенного платежа'
BEGIN;
INSERT INTO cod_settlements (shipment_id, client_id, collected_amount, commission_amount)
SELECT s.shipment_id, s.order_id, -1, 0 FROM shipments s
 WHERE NOT EXISTS (SELECT 1 FROM cod_settlements c WHERE c.shipment_id = s.shipment_id)
 ORDER BY s.shipment_id LIMIT 1;
ROLLBACK;

\echo 'TEST 11. Нарушение CHECK: недоставка без причины'
BEGIN;
INSERT INTO route_stops (route_id, shipment_id, sequence_no, stop_status)
SELECT (SELECT route_id FROM routes WHERE route_date > current_date ORDER BY route_id DESC LIMIT 1), 582, 1, 'FAILED';
ROLLBACK;

\echo 'TEST 12. Нарушение CHECK: возврат платежа без счёта'
BEGIN;
INSERT INTO payments (payment_no, invoice_id, client_id, payment_type, method, amount)
SELECT 'PAY-BAD-0001', NULL, client_id, 'REFUND', 'CASH', 100
  FROM clients ORDER BY client_id LIMIT 1;
ROLLBACK;

\echo 'TEST 13. Запрет физического удаления счёта (триггер)'
BEGIN;
DELETE FROM invoices WHERE invoice_id = 1;
ROLLBACK;

\echo 'TEST 14. Атомарность: заявка с перегрузом откатывается целиком'
BEGIN;
SELECT count(*) AS orders_before FROM orders;
DO $$
BEGIN
    PERFORM sp_order_create(
        2,
        (SELECT user_id FROM users WHERE login = 'operator1'),
        'SITE',
        '[{"weight": 900, "volume": 0.02, "value": 5000, "cod": 0, "urgent": false, "zone": 2, "services": []}]'::jsonb
    );
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Ожидаемая ошибка: %', SQLERRM;
END $$;
SELECT count(*) AS orders_after_failed_insert FROM orders;
ROLLBACK;

\echo '=== ПРОВЕРКИ ЗАВЕРШЕНЫ ==='
