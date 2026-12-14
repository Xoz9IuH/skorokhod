-- =====================================================================
--  СкороХод — скрипт 16. Оферты курьерам и демо-заказ «Ростикс».
--  Клиент оформляет заказ → система выбирает ближайшего свободного курьера
--  и предлагает ему взять заказ. Курьер принимает или отклоняет.
-- =====================================================================
\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS courier_offers (
    offer_id     bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shipment_id  bigint       NOT NULL REFERENCES shipments(shipment_id) ON DELETE CASCADE,
    courier_id   bigint       NOT NULL REFERENCES couriers(courier_id),
    status       varchar(20)  NOT NULL DEFAULT 'OFFERED'
                 CHECK (status IN ('OFFERED','ACCEPTED','REJECTED','EXPIRED')),
    distance_km  numeric(8,2),
    created_at   timestamptz  NOT NULL DEFAULT now(),
    responded_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS courier_offers_active_idx
    ON courier_offers (shipment_id) WHERE status = 'OFFERED';
CREATE INDEX IF NOT EXISTS courier_offers_courier_idx
    ON courier_offers (courier_id, status, created_at DESC);
COMMENT ON TABLE courier_offers IS 'Предложения заказов курьерам: ближайший свободный курьер принимает или отклоняет';

-- Демо-клиент «Ростикс»
INSERT INTO clients (client_no, client_type, name, phone, email, status)
SELECT 'CL-ROSTIK', 'SHOP', 'Ростикс', '+79005550101', 'orders@rostik.demo', 'ACTIVE'
WHERE NOT EXISTS (SELECT 1 FROM clients WHERE client_no = 'CL-ROSTIK');

INSERT INTO contracts (contract_no, client_id, tariff_id, payment_terms, sla_hours, valid_from, status)
SELECT 'CTR-ROSTIK', c.client_id, t.tariff_id, 'COD', 4, current_date - 100, 'ACTIVE'
  FROM clients c CROSS JOIN (SELECT tariff_id FROM tariffs WHERE status = 'ACTIVE' ORDER BY tariff_id LIMIT 1) t
 WHERE c.client_no = 'CL-ROSTIK'
   AND NOT EXISTS (SELECT 1 FROM contracts WHERE contract_no = 'CTR-ROSTIK');

INSERT INTO addresses (client_id, zone_id, address_type, city, street, building,
                       latitude, longitude, contact_name, contact_phone)
SELECT c.client_id, 1, 'PICKUP', 'Москва', 'Ростикс', '12',
       55.752000, 37.615000, 'Ростикс, администратор', '+79005550101'
  FROM clients c WHERE c.client_no = 'CL-ROSTIK'
   AND NOT EXISTS (SELECT 1 FROM addresses a WHERE a.client_id = c.client_id AND a.address_type = 'PICKUP');

INSERT INTO addresses (client_id, zone_id, address_type, city, street, building,
                       latitude, longitude, contact_name, contact_phone)
SELECT c.client_id, 2, 'DELIVERY', 'Москва', 'ул. Тверская', '18',
       55.764500, 37.603500, 'Клиент', '+79001112233'
  FROM clients c WHERE c.client_no = 'CL-ROSTIK'
   AND NOT EXISTS (SELECT 1 FROM addresses a WHERE a.client_id = c.client_id AND a.address_type = 'DELIVERY');

-- Демо-заказ: курочка из «Ростикса»
DO $$
DECLARE
    v_client bigint;
    v_user   bigint;
    v_order  record;
    v_ship   bigint;
    v_courier bigint;
    v_pick   bigint;
    v_deliv  bigint;
BEGIN
    SELECT client_id INTO v_client FROM clients WHERE client_no = 'CL-ROSTIK';
    SELECT user_id INTO v_user FROM users WHERE login = 'operator1';
    SELECT courier_id INTO v_courier FROM users WHERE login = 'courier1';

    IF v_client IS NOT NULL AND v_user IS NOT NULL AND v_courier IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM courier_offers) THEN

        SELECT * INTO v_order FROM sp_order_create(v_client, v_user, 'MOBILE',
          '[{"weight":1.2,"volume":0.01,"value":650,"cod":650,"urgent":false,"zone":2,"services":[]}]'::jsonb);

        SELECT min(shipment_id) INTO v_ship FROM shipments WHERE order_id = v_order.order_id;
        SELECT address_id INTO v_pick FROM addresses WHERE client_id = v_client AND address_type = 'PICKUP';
        SELECT address_id INTO v_deliv FROM addresses WHERE client_id = v_client AND address_type = 'DELIVERY';

        INSERT INTO shipment_addresses (shipment_id, address_id, address_role, recipient_name, recipient_phone)
        VALUES (v_ship, v_pick, 'PICKUP', 'Ростикс', '+79005550101'),
               (v_ship, v_deliv, 'DELIVERY', 'Клиент', '+79001112233');

        INSERT INTO courier_offers (shipment_id, courier_id, distance_km, status)
        VALUES (v_ship, v_courier, 2.4, 'OFFERED');
    END IF;
END $$;

\echo '=== Оферты курьеров ==='
SELECT o.offer_id, o.status, s.tracking_no, c.full_name AS courier, o.distance_km
  FROM courier_offers o
  JOIN shipments s USING (shipment_id)
  JOIN couriers c USING (courier_id)
 ORDER BY o.offer_id DESC LIMIT 5;
