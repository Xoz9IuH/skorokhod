-- =====================================================================
--  Скрипт 10. Проверочные запросы CRUD и демонстрация транзакций
--  Выполняется после 01–09. Не изменяет данные (демо-транзакция
--  откатывается).
-- =====================================================================
\set ON_ERROR_STOP on

\echo '=== CRUD: CREATE (создание заявки через процедуру) ==='
BEGIN;
-- контекст сессии для триггеров журналирования
SELECT set_config('app.user_id', (SELECT user_id::text FROM users WHERE login = 'operator1'), true);
SELECT * FROM sp_order_create(
    2,
    (SELECT user_id FROM users WHERE login = 'operator1'),
    'SITE',
    '[{"weight": 2.5, "volume": 0.02, "value": 5000, "cod": 0, "urgent": true, "zone": 2, "services": ["PACK"]},
      {"weight": 0.7, "volume": 0.005, "value": 1200, "cod": 0, "urgent": false, "zone": 3, "services": []}]'::jsonb
);
ROLLBACK;

\echo '=== READ: реестр отправлений ==='
SELECT tracking_no, client_name, status_name, sla_state, courier_name
FROM v_shipments_registry
ORDER BY created_at DESC
LIMIT 5;

\echo '=== READ: карточка отправления ==='
SELECT tracking_no, address_from, address_to, recipient_name, confirmation_type
FROM v_shipment_card
WHERE confirmation_type IS NOT NULL
ORDER BY tracking_no
LIMIT 3;

\echo '=== UPDATE: смена статуса (демо-транзакция) ==='
BEGIN;
SELECT set_config('app.user_id', (SELECT user_id::text FROM users WHERE login = 'dispatcher1'), true);
CREATE TEMP TABLE _demo_shipment ON COMMIT DROP AS
SELECT tracking_no FROM shipments WHERE status_code = 'AT_WAREHOUSE' ORDER BY shipment_id LIMIT 1;
SELECT sp_change_shipment_status(
    (SELECT tracking_no FROM _demo_shipment),
    'IN_ROUTE',
    (SELECT user_id FROM users WHERE login = 'dispatcher1'),
    'Демонстрация смены статуса');
SELECT s.tracking_no, s.status_code
FROM shipments s JOIN _demo_shipment d USING (tracking_no);
ROLLBACK;

\echo '=== Транзакция с откатом: проверка атомарности ==='
-- Ожидаемо завершается ошибкой (вес 900 кг > 500 кг), после чего транзакция
-- откатывается: в базе не остаётся ни заявки, ни отправлений
\set ON_ERROR_STOP off
BEGIN;
SELECT sp_order_create(2,
    (SELECT user_id FROM users WHERE login = 'operator1'),
    'SITE',
    '[{"weight": 900, "volume": 0.01, "value": 0, "cod": 0, "urgent": false, "zone": 1}]'::jsonb);
ROLLBACK;
\set ON_ERROR_STOP on

\echo '=== Отчёты: SLA/OTIF (клиенты с наибольшим числом просрочек) ==='
SELECT client_name, delivered_cnt, on_time_cnt, otif_pct, avg_hours, overdue_cnt
FROM sp_report_sla(current_date - 120, current_date)
ORDER BY otif_pct ASC NULLS LAST, overdue_cnt DESC
LIMIT 5;

\echo '=== Контроль загрузки маршрутов ==='
SELECT route_no, courier_name, stops_cnt, load_kg, capacity_kg, load_pct_kg, overloaded
FROM v_route_load
ORDER BY load_pct_kg DESC NULLS LAST
LIMIT 5;

\echo '=== Журнал аудита ==='
SELECT occurred_at, coalesce(u.full_name, 'система') AS user_name,
       a.action, a.object_name, a.object_pk
FROM audit.audit_log a
LEFT JOIN users u ON u.user_id = a.user_id
ORDER BY occurred_at DESC
LIMIT 5;
