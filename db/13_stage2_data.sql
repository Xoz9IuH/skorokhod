-- =====================================================================
--  СкороХод — этапы 5–8
--  Наполнение новых объектов: смены курьеров, GPS-трекинг,
--  импорт с откатом, решения по претензиям, веб-хуки.
--  Скрипт идемпотентен: повторный запуск не дублирует данные.
-- =====================================================================

\set ON_ERROR_STOP on
SET app.user_id = '6';
SET app.ip = '10.0.0.1';

-- ---------------------------------------------------------------------
-- 1. Решения по претензиям: 40 из 61 претензии рассмотрены
-- ---------------------------------------------------------------------
INSERT INTO claim_compensations (claim_id, decision, amount, decided_by, decided_at, comment)
SELECT c.claim_id,
       CASE WHEN c.claim_id % 3 = 0 THEN 'REJECTED'
            WHEN c.claim_id % 3 = 1 THEN 'FULL'
            ELSE 'PARTIAL' END,
       CASE WHEN c.claim_id % 3 = 0 THEN 0
            WHEN c.claim_id % 3 = 1 THEN c.amount_claimed
            ELSE round(c.amount_claimed * 0.5, 2) END,
       2,
       c.created_at + interval '5 days',
       'Решение по результатам расследования'
  FROM claims c
 WHERE c.claim_id <= 40
   AND NOT EXISTS (SELECT 1 FROM claim_compensations cc WHERE cc.claim_id = c.claim_id);

UPDATE claims c
   SET resolution = CASE WHEN cc.decision = 'REJECTED' THEN 'REJECTED' ELSE 'APPROVED' END,
       compensation_amount = cc.amount,
       status = 'CLOSED',
       decided_at = cc.decided_at
  FROM claim_compensations cc
 WHERE cc.claim_id = c.claim_id
   AND c.status = 'NEW';

-- ---------------------------------------------------------------------
-- 2. Смены курьеров за две недели: открытые и закрытые со сверкой COD
-- ---------------------------------------------------------------------
INSERT INTO courier_shifts (courier_id, vehicle_id, started_at, closed_at, status, cash_declared, closed_by)
SELECT v.courier_id, v.vehicle_id,
       (current_date - d) + time '08:00',
       (current_date - d) + time '19:00',
       'CLOSED', 0, 1
  FROM vehicles v
 CROSS JOIN generate_series(1, 14) AS d
 WHERE v.courier_id IS NOT NULL
   AND NOT EXISTS (
       SELECT 1 FROM courier_shifts s
        WHERE s.courier_id = v.courier_id
          AND s.started_at = (current_date - d) + time '08:00');

INSERT INTO courier_shifts (courier_id, vehicle_id, started_at, status)
SELECT v.courier_id, v.vehicle_id, current_date + time '08:00', 'OPEN'
  FROM vehicles v
 WHERE v.courier_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM courier_shifts s WHERE s.courier_id = v.courier_id AND s.status = 'OPEN')
   AND NOT EXISTS (SELECT 1 FROM courier_shifts s WHERE s.courier_id = v.courier_id AND s.started_at = current_date + time '08:00');

-- ---------------------------------------------------------------------
-- 3. GPS-трекинг: по 12 точек на каждый завершённый маршрут
-- ---------------------------------------------------------------------
INSERT INTO gps_points (courier_id, route_id, recorded_at, lat, lon, accuracy_m, source)
SELECT r.courier_id, r.route_id,
       coalesce(r.actual_start, r.planned_start) + (g * interval '12 minutes'),
       round(55.70 + (g * 0.004)::numeric, 6),
       round(37.60 + (g * 0.005)::numeric, 6),
       8.0, 'MOBILE'
  FROM routes r
 CROSS JOIN generate_series(1, 12) AS g
 WHERE r.status = 'COMPLETED'
   AND NOT EXISTS (
       SELECT 1 FROM gps_points p
        WHERE p.route_id = r.route_id
          AND p.recorded_at = coalesce(r.actual_start, r.planned_start) + (g * interval '12 minutes'));

-- ---------------------------------------------------------------------
-- 4. Импорт: три пакета (заявки магазина, GPS, банковская выписка)
-- ---------------------------------------------------------------------
INSERT INTO import_batches (import_type, file_name, rows_total, rows_loaded, rows_failed, status, started_by, started_at, finished_at, error_report)
SELECT x.t, x.f, x.total, x.ok, x.bad, x.st, 2,
       now() - interval '20 days', now() - interval '20 days' + interval '3 minutes',
       CASE WHEN x.bad > 0 THEN jsonb_build_array(jsonb_build_object('line', 17, 'error', 'Адрес не сопоставлен зоне')) ELSE NULL END
  FROM (VALUES ('ORDERS', 'shop_orders_2026-11.csv', 5000, 4987, 13, 'DONE'),
               ('GPS', 'courier_gps_2026-11-20.json', 1250, 1250, 0, 'DONE'),
               ('BANK', 'bank_statement_2026-11.csv', 120, 120, 0, 'DONE')) AS x(t, f, total, ok, bad, st)
 WHERE NOT EXISTS (SELECT 1 FROM import_batches b WHERE b.file_name = x.f);

-- ---------------------------------------------------------------------
-- 5. Веб-хуки: подписка интернет-магазина на доставку и возврат
-- ---------------------------------------------------------------------
INSERT INTO webhook_subscriptions (client_id, event_code, url)
SELECT c.client_id, e.event_code, 'https://shop.example.ru/hooks/skorokhod/' || lower(e.event_code)
  FROM (SELECT client_id FROM clients WHERE client_type = 'SHOP' ORDER BY client_id LIMIT 3) c
 CROSS JOIN (VALUES ('DELIVERED'), ('RETURN')) AS e(event_code)
 WHERE NOT EXISTS (
       SELECT 1 FROM webhook_subscriptions w
        WHERE w.client_id = c.client_id AND w.event_code = e.event_code);

-- ---------------------------------------------------------------------
-- 6. Пользовательские настройки для всех учётных записей
-- ---------------------------------------------------------------------
INSERT INTO user_settings (user_id)
SELECT u.user_id FROM users u
 WHERE NOT EXISTS (SELECT 1 FROM user_settings s WHERE s.user_id = u.user_id);

-- ---------------------------------------------------------------------
-- 7. Контроль: сводка по новым объектам
-- ---------------------------------------------------------------------
\echo '=== Сводка по объектам этапов 5–8 ==='
SELECT 'претензии рассмотрены' AS metric, count(*) AS cnt FROM claims WHERE status = 'CLOSED'
UNION ALL SELECT 'компенсации', count(*) FROM claim_compensations
UNION ALL SELECT 'смены курьеров', count(*) FROM courier_shifts
UNION ALL SELECT 'GPS-точки', count(*) FROM gps_points
UNION ALL SELECT 'пакеты импорта', count(*) FROM import_batches
UNION ALL SELECT 'подписки веб-хуков', count(*) FROM webhook_subscriptions
UNION ALL SELECT 'настройки пользователей', count(*) FROM user_settings;
