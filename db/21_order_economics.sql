-- =====================================================================
--  21_order_economics.sql
--  Тарифная сетка «СкороХод»: 8 зон Москвы, сезонные/погодные/
--  рыночные коэффициенты, транспортные лимиты и приоритет экспресса.
--  Скрипт идемпотентен: повторный запуск не дублирует данные.
-- =====================================================================
\set ON_ERROR_STOP on

-- ---------------------------------------------------------------- couriers
ALTER TABLE couriers ADD COLUMN IF NOT EXISTS transport_mode varchar(10) NOT NULL DEFAULT 'FOOT';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'couriers_transport_mode_chk') THEN
    ALTER TABLE couriers ADD CONSTRAINT couriers_transport_mode_chk
      CHECK (transport_mode IN ('FOOT','BIKE','AUTO'));
  END IF;
END $$;
COMMENT ON COLUMN couriers.transport_mode IS 'Способ передвижения курьера: пешком / велосипед / автомобиль';

-- --------------------------------------------------------------- shipments
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS length_cm numeric(6,1);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS width_cm  numeric(6,1);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS height_cm numeric(6,1);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS service_level varchar(10) NOT NULL DEFAULT 'STANDARD';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shipments_service_level_chk') THEN
    ALTER TABLE shipments ADD CONSTRAINT shipments_service_level_chk
      CHECK (service_level IN ('STANDARD','EXPRESS'));
  END IF;
END $$;
COMMENT ON COLUMN shipments.service_level IS 'Тариф клиента: обычный или экспресс (приоритет в очереди, цена ×2)';

-- --------------------------------------------------------------- zones grid
ALTER TABLE delivery_zones ADD COLUMN IF NOT EXISTS coefficient numeric(4,2) NOT NULL DEFAULT 1.00;
ALTER TABLE delivery_zones ADD COLUMN IF NOT EXISTS min_lat numeric(9,6);
ALTER TABLE delivery_zones ADD COLUMN IF NOT EXISTS max_lat numeric(9,6);
ALTER TABLE delivery_zones ADD COLUMN IF NOT EXISTS min_lon numeric(9,6);
ALTER TABLE delivery_zones ADD COLUMN IF NOT EXISTS max_lon numeric(9,6);
ALTER TABLE delivery_zones ADD COLUMN IF NOT EXISTS center_lat numeric(9,6);
ALTER TABLE delivery_zones ADD COLUMN IF NOT EXISTS center_lon numeric(9,6);

-- Восемь приблизительных районов-квадратов Москвы. Сетка нужна для
-- быстрого расчёта коэффициента без внешних геосервисов.
INSERT INTO delivery_zones
  (zone_code, zone_name, city, postal_prefix, delivery_days, active,
   coefficient, min_lat, max_lat, min_lon, max_lon, center_lat, center_lon)
VALUES
  ('MSK-1','Москва — Северо-Запад','Москва','125',1,true,1.00,55.800000,55.920000,37.350000,37.620000,55.860000,37.485000),
  ('MSK-2','Москва — Северо-Восток','Москва','127',1,true,1.10,55.800000,55.920000,37.620000,37.900000,55.860000,37.760000),
  ('MSK-3','Москва — Запад',      'Москва','121',1,true,1.20,55.680000,55.800000,37.350000,37.620000,55.740000,37.485000),
  ('MSK-4','Москва — Центр',      'Москва','101',1,true,1.60,55.680000,55.800000,37.620000,37.900000,55.740000,37.760000),
  ('MSK-5','Москва — Юго-Запад',  'Москва','117',1,true,1.10,55.560000,55.680000,37.350000,37.620000,55.620000,37.485000),
  ('MSK-6','Москва — Юго-Восток', 'Москва','109',1,true,1.30,55.560000,55.680000,37.620000,37.900000,55.620000,37.760000),
  ('MSK-7','Москва — Восток',     'Москва','105',1,true,1.40,55.680000,55.800000,37.900000,38.050000,55.740000,37.975000),
  ('MSK-8','Москва — Юг',         'Москва','115',1,true,1.20,55.480000,55.560000,37.550000,37.950000,55.520000,37.750000)
ON CONFLICT (zone_code) DO UPDATE SET
  zone_name = EXCLUDED.zone_name, city = EXCLUDED.city,
  postal_prefix = EXCLUDED.postal_prefix, delivery_days = EXCLUDED.delivery_days,
  active = EXCLUDED.active, coefficient = EXCLUDED.coefficient,
  min_lat = EXCLUDED.min_lat, max_lat = EXCLUDED.max_lat,
  min_lon = EXCLUDED.min_lon, max_lon = EXCLUDED.max_lon,
  center_lat = EXCLUDED.center_lat, center_lon = EXCLUDED.center_lon;

-- Старые укрупнённые зоны больше не используются (остаются в справочнике).
UPDATE delivery_zones SET active = false
 WHERE zone_code IN ('MSK-C','MSK-N','MSK-S','MO','REG');

-- ------------------------------------------------------ pricing settings
CREATE TABLE IF NOT EXISTS pricing_settings (
  id               boolean PRIMARY KEY DEFAULT true CHECK (id),
  base_price       numeric(10,2) NOT NULL DEFAULT 199.00 CHECK (base_price > 0),
  weekend_coef     numeric(4,2)  NOT NULL DEFAULT 0.50,
  holiday_coef     numeric(4,2)  NOT NULL DEFAULT 0.50,
  bad_weather_coef numeric(4,2)  NOT NULL DEFAULT 1.00,
  high_demand_coef numeric(4,2)  NOT NULL DEFAULT 0.50,
  low_demand_coef  numeric(4,2)  NOT NULL DEFAULT 0.50,
  express_multiplier numeric(4,2) NOT NULL DEFAULT 2.00 CHECK (express_multiplier >= 1),
  foot_coef        numeric(4,2)  NOT NULL DEFAULT 1.00,
  bike_coef        numeric(4,2)  NOT NULL DEFAULT 2.00,
  auto_coef        numeric(4,2)  NOT NULL DEFAULT 5.00,
  updated_at       timestamptz   NOT NULL DEFAULT now()
);
INSERT INTO pricing_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;
COMMENT ON TABLE pricing_settings IS 'Настройки тарифной сетки: база, сезонные, погодные и рыночные коэффициенты';

CREATE TABLE IF NOT EXISTS city_conditions (
  id           boolean PRIMARY KEY DEFAULT true CHECK (id),
  bad_weather  boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO city_conditions (id) VALUES (true) ON CONFLICT (id) DO NOTHING;
COMMENT ON TABLE city_conditions IS 'Текущие погодные условия города (влияют на коэффициент)';

CREATE TABLE IF NOT EXISTS holidays (
  holiday_date date PRIMARY KEY,
  name         varchar(120) NOT NULL
);
INSERT INTO holidays (holiday_date, name) VALUES
  ('2026-01-01','Новый год'), ('2026-01-02','Новогодние каникулы'),
  ('2026-01-03','Новогодние каникулы'), ('2026-01-04','Новогодние каникулы'),
  ('2026-01-05','Новогодние каникулы'), ('2026-01-06','Новогодние каникулы'),
  ('2026-01-07','Рождество'), ('2026-01-08','Новогодние каникулы'),
  ('2026-02-23','День защитника Отечества'), ('2026-03-08','Международный женский день'),
  ('2026-05-01','Праздник Весны и Труда'), ('2026-05-09','День Победы'),
  ('2026-06-12','День России'), ('2026-11-04','День народного единства')
ON CONFLICT (holiday_date) DO NOTHING;

-- --------------------------------------------------------------- support
CREATE TABLE IF NOT EXISTS support_threads (
  thread_id   bigserial PRIMARY KEY,
  client_id   bigint NOT NULL REFERENCES clients(client_id) ON DELETE CASCADE,
  order_id    bigint REFERENCES orders(order_id) ON DELETE SET NULL,
  subject     varchar(200) NOT NULL DEFAULT 'Обращение в поддержку',
  status      varchar(20) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  created_by  bigint REFERENCES users(user_id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_threads_client_idx ON support_threads (client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS support_threads_status_idx ON support_threads (status, updated_at DESC);
COMMENT ON TABLE support_threads IS 'Обращения клиентов в поддержку (замена претензиям)';

CREATE TABLE IF NOT EXISTS support_messages (
  message_id  bigserial PRIMARY KEY,
  thread_id   bigint NOT NULL REFERENCES support_threads(thread_id) ON DELETE CASCADE,
  sender_id   bigint REFERENCES users(user_id),
  sender_role varchar(20) NOT NULL DEFAULT 'client',
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  read_at     timestamptz
);
CREATE INDEX IF NOT EXISTS support_messages_thread_idx ON support_messages (thread_id, created_at);

-- ------------------------------------------------------- zone resolution
CREATE OR REPLACE FUNCTION fn_zone_for_point(p_lat numeric, p_lon numeric)
RETURNS integer
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_id integer;
BEGIN
  IF p_lat IS NOT NULL AND p_lon IS NOT NULL THEN
    SELECT zone_id INTO v_id FROM delivery_zones
     WHERE active AND min_lat IS NOT NULL
       AND p_lat BETWEEN min_lat AND max_lat
       AND p_lon BETWEEN min_lon AND max_lon
     ORDER BY zone_code LIMIT 1;
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  END IF;
  SELECT zone_id INTO v_id FROM delivery_zones
   WHERE active AND min_lat IS NOT NULL
   ORDER BY ((center_lat - coalesce(p_lat, center_lat))^2 +
             (center_lon - coalesce(p_lon, center_lon))^2) LIMIT 1;
  IF v_id IS NULL THEN
    SELECT zone_id INTO v_id FROM delivery_zones ORDER BY zone_id LIMIT 1;
  END IF;
  RETURN v_id;
END;
$$;
COMMENT ON FUNCTION fn_zone_for_point IS 'Определяет зону по координатам; вне сетки — ближайший центр';

-- ------------------------------------------------------ transport limits
CREATE OR REPLACE FUNCTION fn_required_transport(
  p_weight numeric, p_length numeric DEFAULT NULL,
  p_width numeric DEFAULT NULL, p_height numeric DEFAULT NULL)
RETURNS varchar
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_w numeric := coalesce(p_weight, 0);
  v_l numeric := coalesce(p_length, 30);
  v_wd numeric := coalesce(p_width, 20);
  v_h numeric := coalesce(p_height, 10);
  v_d1 numeric; v_d2 numeric; v_d3 numeric;
BEGIN
  v_d1 := greatest(v_l, v_wd, v_h);
  v_d3 := least(v_l, v_wd, v_h);
  v_d2 := v_l + v_wd + v_h - v_d1 - v_d3;

  IF v_w <= 15 AND v_d1 <= 50 AND v_d2 <= 50 AND v_d3 <= 50 THEN
    RETURN 'FOOT';
  ELSIF v_w <= 30 AND v_d1 <= 50 AND v_d2 <= 50 AND v_d3 <= 50 THEN
    RETURN 'BIKE';
  ELSIF v_w <= 200 AND v_d1 <= 200 AND v_d2 <= 150 AND v_d3 <= 100 THEN
    RETURN 'AUTO';
  END IF;
  RAISE EXCEPTION 'Габариты или вес превышают возможности транспорта (макс. 200 кг и 200×150×100 см)'
    USING ERRCODE = '22023';
END;
$$;
COMMENT ON FUNCTION fn_required_transport IS 'Минимально необходимый транспорт по весу и габаритам';

CREATE OR REPLACE FUNCTION fn_courier_transport_radius(p_mode varchar)
RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE upper(coalesce(p_mode,'FOOT'))
           WHEN 'AUTO' THEN 50.0
           WHEN 'BIKE' THEN 7.0
           ELSE 2.0
         END;
$$;
COMMENT ON FUNCTION fn_courier_transport_radius IS 'Максимальное расстояние до точки А для пешего/вело/авто, км';

-- ------------------------------------------------------- market demand
CREATE OR REPLACE FUNCTION fn_demand_delta()
RETURNS numeric
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_waiting integer;
  v_online  integer;
BEGIN
  SELECT count(*) INTO v_waiting FROM shipments s
   WHERE s.status_code = 'NEW'
     AND NOT EXISTS (SELECT 1 FROM route_stops rs WHERE rs.shipment_id = s.shipment_id)
     AND NOT EXISTS (SELECT 1 FROM courier_offers o
                      WHERE o.shipment_id = s.shipment_id
                        AND o.status = 'OFFERED' AND o.expires_at > now());
  SELECT count(*) INTO v_online FROM couriers WHERE is_online AND status = 'ACTIVE';
  IF v_waiting = 0 THEN RETURN 0; END IF;
  IF v_online = 0 OR v_waiting >= v_online * 1.5 THEN RETURN 0.50; END IF;
  IF v_online >= v_waiting * 2 AND v_waiting <= 2 THEN RETURN -0.50; END IF;
  RETURN 0;
END;
$$;
COMMENT ON FUNCTION fn_demand_delta IS 'Надбавка при дефиците курьеров и скидка при их избытке';

-- ------------------------------------------------------- price calculation
CREATE OR REPLACE FUNCTION fn_calc_order_price(
  p_zone_id integer,
  p_weight numeric,
  p_length numeric DEFAULT NULL,
  p_width numeric DEFAULT NULL,
  p_height numeric DEFAULT NULL,
  p_service_level varchar DEFAULT 'STANDARD',
  p_date date DEFAULT current_date,
  p_services text[] DEFAULT NULL)
RETURNS TABLE (
  base_amount numeric, transport_amount numeric, zone_amount numeric,
  weekend_amount numeric, holiday_amount numeric, weather_amount numeric,
  demand_amount numeric, express_amount numeric, services_amount numeric,
  urgent_amount numeric, total_amount numeric,
  zone_coef numeric, transport_coef numeric, coefficient numeric,
  required_transport varchar, service_level varchar,
  is_weekend boolean, is_holiday boolean, bad_weather boolean)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  s pricing_settings%ROWTYPE;
  v_zone delivery_zones%ROWTYPE;
  v_mode varchar;
  v_transport numeric;
  v_weekend numeric := 0;
  v_holiday numeric := 0;
  v_weather numeric := 0;
  v_demand numeric := 0;
  v_is_weekend boolean := false;
  v_is_holiday boolean := false;
  v_bad_weather boolean := false;
  v_level varchar := upper(coalesce(nullif(p_service_level,''),'STANDARD'));
  v_base numeric;
  v_transport_amount numeric;
  v_zone_amount numeric;
  v_weekend_amount numeric;
  v_holiday_amount numeric;
  v_weather_amount numeric;
  v_demand_amount numeric;
  v_express_amount numeric;
  v_services numeric := 0;
  v_subtotal numeric;
  v_total numeric;
BEGIN
  SELECT * INTO s FROM pricing_settings WHERE id LIMIT 1;
  IF NOT FOUND THEN
    INSERT INTO pricing_settings (id) VALUES (true) RETURNING * INTO s;
  END IF;
  SELECT * INTO v_zone FROM delivery_zones WHERE zone_id = p_zone_id;
  IF NOT FOUND THEN
    SELECT * INTO v_zone FROM delivery_zones WHERE active ORDER BY zone_code LIMIT 1;
  END IF;

  v_mode := fn_required_transport(p_weight, p_length, p_width, p_height);
  v_transport := CASE v_mode WHEN 'AUTO' THEN s.auto_coef
                            WHEN 'BIKE' THEN s.bike_coef
                            ELSE s.foot_coef END;

  v_is_weekend := extract(isodow FROM p_date) IN (6,7);
  v_is_holiday := EXISTS (SELECT 1 FROM holidays h WHERE h.holiday_date = p_date);
  SELECT coalesce(c.bad_weather,false) INTO v_bad_weather FROM city_conditions c WHERE c.id LIMIT 1;
  v_bad_weather := coalesce(v_bad_weather,false);
  v_demand := fn_demand_delta();

  IF v_is_weekend THEN v_weekend := s.weekend_coef; END IF;
  IF v_is_holiday THEN v_holiday := s.holiday_coef; END IF;
  IF v_bad_weather THEN v_weather := s.bad_weather_coef; END IF;

  v_base := s.base_price;
  v_transport_amount := round(v_base * (v_transport - 1), 2);
  v_subtotal := v_base + v_transport_amount;
  v_zone_amount := round(v_subtotal * (coalesce(v_zone.coefficient,1) - 1), 2);
  v_subtotal := v_subtotal + v_zone_amount;

  v_weekend_amount := round(v_subtotal * v_weekend, 2);
  v_holiday_amount := round(v_subtotal * v_holiday, 2);
  v_weather_amount := round(v_subtotal * v_weather, 2);
  v_demand_amount := round(v_subtotal * v_demand, 2);
  v_subtotal := v_subtotal + v_weekend_amount + v_holiday_amount + v_weather_amount + v_demand_amount;

  IF v_level = 'EXPRESS' THEN
    v_express_amount := v_subtotal;
  ELSE
    v_express_amount := 0;
  END IF;
  v_total := greatest(0, v_subtotal + v_express_amount + v_services);

  RETURN QUERY SELECT
    v_base, v_transport_amount, v_zone_amount,
    v_weekend_amount, v_holiday_amount, v_weather_amount,
    v_demand_amount, v_express_amount, v_services,
    v_express_amount,
    v_total,
    coalesce(v_zone.coefficient,1), v_transport,
    round(v_total / nullif(v_base,0), 2),
    v_mode, v_level,
    v_is_weekend, v_is_holiday, v_bad_weather;
END;
$$;
COMMENT ON FUNCTION fn_calc_order_price IS 'Расчёт стоимости: база, транспорт, зона, выходной, праздник, погода, спрос и экспресс';

-- ------------------------------------------------ replace order creation
CREATE OR REPLACE FUNCTION sp_order_create(p_client_id bigint, p_user_id bigint,
                                           p_source varchar, p_items jsonb)
RETURNS TABLE(order_id bigint, order_no varchar, total_amount numeric)
LANGUAGE plpgsql
AS $function$
DECLARE
    v_contract        contracts%ROWTYPE;
    v_order_id        bigint;
    v_order_no        varchar(24);
    v_total           numeric(12,2) := 0;
    v_item            jsonb;
    v_shipment_id     bigint;
    v_cost            record;
    v_zone            integer;
    v_pickup          jsonb;
    v_delivery        jsonb;
    v_pickup_address  bigint;
    v_delivery_address bigint;
    v_weight          numeric;
    v_length          numeric;
    v_width           numeric;
    v_height          numeric;
    v_volume          numeric;
    v_level           varchar;
    v_cod             numeric;
    v_value           numeric;
BEGIN
    IF NOT fn_has_permission(p_user_id, 'orders', 'create') THEN
        RAISE EXCEPTION 'Недостаточно прав для создания заявки (пользователь %)', p_user_id
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_contract
      FROM contracts
     WHERE client_id = p_client_id AND status = 'ACTIVE'
       AND current_date BETWEEN valid_from AND coalesce(valid_to, 'infinity'::date)
     LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'У клиента % нет действующего договора', p_client_id USING ERRCODE = 'P0002';
    END IF;

    IF p_items IS NULL OR jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Заявка должна содержать хотя бы одно отправление' USING ERRCODE = '22023';
    END IF;

    v_order_no := fn_next_number('ORDER');

    INSERT INTO orders (order_no, client_id, contract_id, source, status, payment_status, created_by)
    VALUES (v_order_no, p_client_id, v_contract.contract_id,
            coalesce(p_source,'MANUAL'), 'ACCEPTED',
            CASE WHEN v_contract.payment_terms = 'COD' THEN 'COD' ELSE 'UNPAID' END,
            p_user_id)
    RETURNING orders.order_id INTO v_order_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        v_pickup := v_item->'pickup';
        v_delivery := v_item->'delivery';
        v_weight := greatest(coalesce((v_item->>'weight')::numeric, 0.1), 0.1);
        v_length := coalesce((v_item->>'length')::numeric, 30);
        v_width  := coalesce((v_item->>'width')::numeric, 20);
        v_height := coalesce((v_item->>'height')::numeric, 10);
        v_volume := coalesce(nullif((v_item->>'volume')::numeric, 0),
                             round(v_length * v_width * v_height / 1000000.0, 4));
        v_cod := coalesce((v_item->>'cod')::numeric, 0);
        v_value := coalesce((v_item->>'value')::numeric, 0);
        v_level := CASE WHEN upper(coalesce(v_item->>'service_level','STANDARD')) = 'EXPRESS'
                        OR coalesce((v_item->>'urgent')::boolean,false)
                        THEN 'EXPRESS' ELSE 'STANDARD' END;

        -- Зона определяется по точке Б, затем по точке А, затем по ручному коду.
        IF v_delivery IS NOT NULL AND nullif(v_delivery->>'lat','') IS NOT NULL
           AND nullif(v_delivery->>'lon','') IS NOT NULL THEN
          v_zone := fn_zone_for_point((v_delivery->>'lat')::numeric, (v_delivery->>'lon')::numeric);
        ELSIF v_pickup IS NOT NULL AND nullif(v_pickup->>'lat','') IS NOT NULL
           AND nullif(v_pickup->>'lon','') IS NOT NULL THEN
          v_zone := fn_zone_for_point((v_pickup->>'lat')::numeric, (v_pickup->>'lon')::numeric);
        ELSE
          SELECT zone_id INTO v_zone FROM delivery_zones
           WHERE active AND zone_id = coalesce((v_item->>'zone')::integer, zone_id)
           ORDER BY zone_id LIMIT 1;
          v_zone := coalesce(v_zone, fn_zone_for_point(NULL, NULL));
        END IF;

        SELECT * INTO v_cost
          FROM fn_calc_order_price(v_zone, v_weight, v_length, v_width, v_height,
                                   v_level, current_date,
                                   coalesce((SELECT array_agg(x) FROM jsonb_array_elements_text(v_item->'services') x), NULL));

        INSERT INTO shipments (order_id, tracking_no, weight_kg, volume_m3, declared_value, cod_amount,
                               is_urgent, status_code, zone_id, delivery_cost, sla_deadline,
                               current_location, courier_type, service_level,
                               length_cm, width_cm, height_cm)
        VALUES (v_order_id, fn_next_number('TRACK'),
                v_weight, greatest(v_volume, 0.0001), v_value, v_cod,
                v_level = 'EXPRESS', 'NEW', v_zone, v_cost.total_amount,
                now() + (v_contract.sla_hours || ' hours')::interval,
                'У отправителя', v_cost.required_transport, v_level,
                v_length, v_width, v_height)
        RETURNING shipments.shipment_id INTO v_shipment_id;

        v_total := v_total + v_cost.total_amount;

        -- Адрес забора. Если в заявке адрес не передан, берём адрес клиента.
        v_pickup_address := NULL;
        v_delivery_address := NULL;

        IF v_pickup IS NOT NULL AND coalesce(v_pickup->>'street','') <> '' THEN
            INSERT INTO addresses (client_id, zone_id, address_type, city, street, building, apartment,
                                   latitude, longitude, contact_name, contact_phone)
            VALUES (p_client_id, v_zone, 'PICKUP',
                    coalesce(nullif(v_pickup->>'city',''), 'Москва'),
                    v_pickup->>'street',
                    coalesce(v_pickup->>'building',''),
                    nullif(v_pickup->>'apartment',''),
                    nullif(v_pickup->>'lat','')::numeric,
                    nullif(v_pickup->>'lon','')::numeric,
                    nullif(v_pickup->>'contact_name',''),
                    nullif(v_pickup->>'contact_phone',''))
            RETURNING address_id INTO v_pickup_address;
        ELSE
            SELECT address_id INTO v_pickup_address
              FROM addresses WHERE client_id=p_client_id AND address_type IN ('PICKUP','BOTH')
             ORDER BY address_id LIMIT 1;
        END IF;

        -- Адрес доставки.
        IF v_delivery IS NOT NULL AND coalesce(v_delivery->>'street','') <> '' THEN
            INSERT INTO addresses (client_id, zone_id, address_type, city, street, building, apartment,
                                   latitude, longitude, contact_name, contact_phone)
            VALUES (p_client_id, v_zone, 'DELIVERY',
                    coalesce(nullif(v_delivery->>'city',''), 'Москва'),
                    v_delivery->>'street',
                    coalesce(v_delivery->>'building',''),
                    nullif(v_delivery->>'apartment',''),
                    nullif(v_delivery->>'lat','')::numeric,
                    nullif(v_delivery->>'lon','')::numeric,
                    nullif(v_delivery->>'contact_name',''),
                    nullif(v_delivery->>'contact_phone',''))
            RETURNING address_id INTO v_delivery_address;
        ELSE
            SELECT address_id INTO v_delivery_address
              FROM addresses WHERE client_id=p_client_id AND address_type IN ('DELIVERY','BOTH')
             ORDER BY address_id LIMIT 1;
        END IF;

        IF v_pickup_address IS NOT NULL THEN
            INSERT INTO shipment_addresses (shipment_id, address_id, address_role, recipient_name, recipient_phone)
            VALUES (v_shipment_id, v_pickup_address, 'PICKUP',
                    nullif(v_pickup->>'contact_name',''), nullif(v_pickup->>'contact_phone',''));
        END IF;
        IF v_delivery_address IS NOT NULL THEN
            INSERT INTO shipment_addresses (shipment_id, address_id, address_role, recipient_name, recipient_phone)
            VALUES (v_shipment_id, v_delivery_address, 'DELIVERY',
                    nullif(v_delivery->>'contact_name',''), nullif(v_delivery->>'contact_phone',''));
        END IF;

        INSERT INTO status_history (shipment_id, old_status, new_status, changed_by, comment)
        VALUES (v_shipment_id, NULL, 'NEW', p_user_id, 'Создано при оформлении заявки ' || v_order_no);
    END LOOP;

    UPDATE orders SET total_amount = v_total, updated_at = now() WHERE orders.order_id = v_order_id;

    RETURN QUERY SELECT v_order_id, v_order_no, v_total;
EXCEPTION
    WHEN OTHERS THEN
        RAISE NOTICE 'Ошибка создания заявки: %', SQLERRM;
        RAISE;
END;
$function$;
COMMENT ON FUNCTION sp_order_create IS 'Создаёт заявку, считает цену по новой тарифной сетке и сохраняет адреса А/Б';

-- --------------------------------------------------- migrate existing data
UPDATE addresses SET zone_id = fn_zone_for_point(latitude, longitude)
 WHERE latitude IS NOT NULL AND longitude IS NOT NULL;

UPDATE shipments s SET zone_id = a.zone_id
  FROM shipment_addresses sa JOIN addresses a USING (address_id)
 WHERE sa.shipment_id = s.shipment_id AND sa.address_role = 'DELIVERY';

UPDATE couriers c SET transport_mode = 'AUTO'
 WHERE c.transport_mode = 'FOOT' AND EXISTS (
   SELECT 1 FROM vehicles v JOIN vehicle_types vt USING (vehicle_type_code)
    WHERE v.courier_id = c.courier_id AND v.status = 'ACTIVE'
      AND vt.vehicle_type_code IN ('CAR','VAN','TRUCK'));
UPDATE couriers c SET transport_mode = 'BIKE'
 WHERE c.transport_mode = 'FOOT' AND EXISTS (
   SELECT 1 FROM vehicles v JOIN vehicle_types vt USING (vehicle_type_code)
    WHERE v.courier_id = c.courier_id AND v.status = 'ACTIVE'
      AND vt.vehicle_type_code IN ('BIKE','MOTO'));

-- ------------------------------------------------------------ order sources
-- Новый заказ создаёт клиент; администратор/поддержка оформляет по запросу.
-- Старые каналы (SITE, MOBILE, CALL_CENTER) остаются допустимыми для истории.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_source_check') THEN
    ALTER TABLE orders DROP CONSTRAINT orders_source_check;
  END IF;
  ALTER TABLE orders ADD CONSTRAINT orders_source_check
    CHECK (source IN ('CLIENT','MANUAL','IMPORT','SITE','MOBILE','CALL_CENTER'));
END $$;
COMMENT ON COLUMN orders.source IS 'Источник заказа: CLIENT — клиент оформил сам, MANUAL — администратор/поддержка';

-- ------------------------------------------------ courier compensation
CREATE TABLE IF NOT EXISTS courier_compensations (
  compensation_id bigserial PRIMARY KEY,
  shipment_id      bigint NOT NULL UNIQUE REFERENCES shipments(shipment_id) ON DELETE CASCADE,
  courier_id       bigint NOT NULL REFERENCES couriers(courier_id) ON DELETE CASCADE,
  amount           numeric(10,2) NOT NULL CHECK (amount >= 0),
  reason           varchar(160) NOT NULL DEFAULT 'Отмена заказа после приёма',
  status           varchar(20) NOT NULL DEFAULT 'ACCRUED' CHECK (status IN ('ACCRUED','PAID')),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS courier_compensations_courier_idx
  ON courier_compensations (courier_id, created_at DESC);
COMMENT ON TABLE courier_compensations IS
  'Компенсации курьеру при отмене принятого заказа: клиент не платит, курьер получает оплату';

GRANT SELECT, INSERT, UPDATE ON support_threads, support_messages, courier_compensations TO skh_app;

\echo '=== 21_order_economics.sql применён ==='
