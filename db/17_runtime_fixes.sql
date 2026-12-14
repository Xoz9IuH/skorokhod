-- =====================================================================
--  17_runtime_fixes.sql
--  Исправления жизненного цикла доставки и ограничений оферт.
--  Скрипт идемпотентен: его можно применять к уже развёрнутой базе.
-- =====================================================================
\set ON_ERROR_STOP on

-- Курьер после «Забрал» едет к клиенту: PICKED_UP -> IN_ROUTE -> DELIVERED.
-- Разрешаем также прямой переход для старых сценариев и склада.
CREATE OR REPLACE FUNCTION shipment_transition_allowed(p_old varchar, p_new varchar)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN p_old = p_new THEN true
        WHEN p_old = 'NEW'          AND p_new IN ('PICKED_UP','FAILED','RETURN','ON_HOLD') THEN true
        WHEN p_old = 'PICKED_UP'    AND p_new IN ('IN_ROUTE','DELIVERED','AT_WAREHOUSE','RETURN','FAILED','ON_HOLD') THEN true
        WHEN p_old = 'AT_WAREHOUSE' AND p_new IN ('IN_ROUTE','DELIVERED','ON_HOLD','RETURN','FAILED') THEN true
        WHEN p_old = 'IN_ROUTE'     AND p_new IN ('DELIVERED','FAILED','ON_HOLD','RETURN') THEN true
        WHEN p_old = 'ON_HOLD'      AND p_new IN ('AT_WAREHOUSE','IN_ROUTE','RETURN','FAILED') THEN true
        WHEN p_old = 'DELIVERED'    AND p_new IN ('CLOSED','RETURN') THEN true
        WHEN p_old = 'FAILED'       AND p_new IN ('RETURN','AT_WAREHOUSE') THEN true
        WHEN p_old = 'RETURN'       AND p_new = 'CLOSED' THEN true
        ELSE false
    END;
$$;

-- На одно отправление — только одно активное предложение курьеру.
-- Частичный уникальный индекс уже создан в 16_offers.sql; дубль не нужен.
DROP INDEX IF EXISTS ux_courier_offers_active;

CREATE INDEX IF NOT EXISTS idx_courier_offers_status
    ON courier_offers (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_route_stops_shipment
    ON route_stops (shipment_id);

CREATE INDEX IF NOT EXISTS idx_users_courier
    ON users (courier_id) WHERE courier_id IS NOT NULL;

-- Маршрут без открытых точек не должен висеть «в работе».
UPDATE routes r
   SET status = 'COMPLETED',
       actual_end = coalesce(actual_end, now())
 WHERE r.status = 'IN_PROGRESS'
   AND NOT EXISTS (SELECT 1 FROM route_stops rs
                    WHERE rs.route_id = r.route_id
                      AND rs.stop_status IN ('PLANNED','ARRIVED'));

\echo '=== 17_runtime_fixes.sql применён ==='
