-- =====================================================================
--  20_courier_pro.sql
--  Яндекс Про-режим: онлайн-статус курьера, типы транспорта заказа,
--  таймер оффера, этапы выполнения, отмены, доход и KPI диспетчерской.
--  Скрипт идемпотентен.
-- =====================================================================
\set ON_ERROR_STOP on

-- ---- Курьеры: онлайн, рейтинг, документы, комиссия -------------------
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS is_online     boolean NOT NULL DEFAULT false;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS online_since  timestamptz;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS rating        numeric(3,2) DEFAULT 4.98;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS doc_status    varchar(20) NOT NULL DEFAULT 'PASSED';
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS commission_rate numeric(5,4) NOT NULL DEFAULT 0.1500;
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS balance       numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE couriers DROP CONSTRAINT IF EXISTS couriers_doc_status_chk;
ALTER TABLE couriers ADD CONSTRAINT couriers_doc_status_chk
  CHECK (doc_status IN ('PASSED','PENDING','REJECTED'));

-- ---- Отправления: тип транспорта, этапы, отмена ----------------------
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS courier_type  varchar(10) NOT NULL DEFAULT 'AUTO';
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS arrived_pickup_at timestamptz;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS picked_up_at  timestamptz;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS arrived_dropoff_at timestamptz;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS cancel_reason varchar(120);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS cancelled_at  timestamptz;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS confirmation_code varchar(8);
ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_courier_type_chk;
ALTER TABLE shipments ADD CONSTRAINT shipments_courier_type_chk
  CHECK (courier_type IN ('FOOT','BIKE','AUTO'));

-- ---- Офферы: таймер 20 секунд --------------------------------------
ALTER TABLE courier_offers ADD COLUMN IF NOT EXISTS expires_at timestamptz;
UPDATE courier_offers SET expires_at = created_at + interval '20 seconds'
 WHERE expires_at IS NULL;
ALTER TABLE courier_offers ALTER COLUMN expires_at SET DEFAULT (now() + interval '20 seconds');

-- ---- Заказы: комментарий, готовность, отмена -----------------------
ALTER TABLE orders ADD COLUMN IF NOT EXISTS comment varchar(300);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_ready_at timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason varchar(120);

-- ---- Индексы под диспетчерскую и мобильный клиент -------------------
CREATE INDEX IF NOT EXISTS idx_gps_courier_time
  ON gps_points (courier_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_shipments_status_created
  ON shipments (status_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_offers_expires
  ON courier_offers (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_route_stops_status
  ON route_stops (route_id, stop_status);

-- ---- Комментарий отправителя и код подтверждения --------------------
COMMENT ON COLUMN orders.comment IS 'Комментарий оператора/отправителя: домофон, квартира, ориентиры';
COMMENT ON COLUMN shipments.confirmation_code IS '4-значный код подтверждения получения';

-- ---- Демо-данные: онлайн-статус, рейтинг, комиссия -----------------
UPDATE couriers SET rating = coalesce(rating, 4.98),
                    commission_rate = coalesce(commission_rate, 0.1500),
                    doc_status = coalesce(doc_status, 'PASSED')
 WHERE rating IS NULL OR commission_rate IS NULL OR doc_status IS NULL;

-- ---- Доход курьера за день -----------------------------------------
CREATE OR REPLACE VIEW v_courier_earnings AS
SELECT s.shipment_id,
       s.tracking_no,
       s.delivery_cost,
       round(s.delivery_cost * cu.commission_rate, 2) AS commission,
       round(s.delivery_cost * (1 - cu.commission_rate), 2) AS net_amount,
       s.cod_amount,
       s.delivered_at,
       s.created_at,
       s.status_code,
       cu.courier_id,
       cu.full_name AS courier_name,
       cl.name AS client_name,
       a.city, a.street, a.building,
       o.comment
  FROM shipments s
  JOIN route_stops rs ON rs.shipment_id = s.shipment_id
  JOIN routes r ON r.route_id = rs.route_id
  JOIN couriers cu ON cu.courier_id = r.courier_id
  JOIN orders o ON o.order_id = s.order_id
  JOIN clients cl ON cl.client_id = o.client_id
  LEFT JOIN shipment_addresses sa ON sa.shipment_id = s.shipment_id AND sa.address_role = 'DELIVERY'
                                   AND sa.address_id IS NOT NULL
  LEFT JOIN addresses a ON a.address_id = sa.address_id
  WHERE s.status_code = 'DELIVERED';

-- ---- KPI диспетчерской ---------------------------------------------
CREATE OR REPLACE VIEW v_dispatch_kpi AS
SELECT
  (SELECT count(*) FROM shipments WHERE status_code IN ('DELIVERED','CLOSED')
    AND delivered_at::date = current_date) AS delivered_today,
  (SELECT coalesce(sum(delivery_cost),0) FROM shipments
    WHERE status_code IN ('DELIVERED','CLOSED') AND delivered_at::date = current_date) AS revenue_today,
  (SELECT count(*) FROM shipments WHERE status_code = 'FAILED'
    AND updated_at::date = current_date) AS failed_today,
  (SELECT count(*) FROM shipments WHERE status_code = 'NEW') AS waiting,
  (SELECT count(*) FROM routes WHERE status = 'IN_PROGRESS') AS active_routes,
  (SELECT count(*) FROM couriers WHERE is_online) AS online_couriers;

-- ---- Автозакрытие просроченных офферов -----------------------------
CREATE OR REPLACE FUNCTION sp_expire_offers() RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  v_count int;
BEGIN
  UPDATE courier_offers
     SET status = 'EXPIRED', responded_at = now()
   WHERE status = 'OFFERED' AND expires_at < now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

\echo '=== 20_courier_pro.sql применён ==='
