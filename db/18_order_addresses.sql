-- =====================================================================
--  18_order_addresses.sql
--  Заявка сохраняет адреса забора и доставки, чтобы курьер сразу
--  получал точки маршрута и мог построить навигацию.
-- =====================================================================
\set ON_ERROR_STOP on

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
    v_cnt             integer := 0;
    v_pickup          jsonb;
    v_delivery        jsonb;
    v_pickup_address  bigint;
    v_delivery_address bigint;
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
        v_cnt := v_cnt + 1;
        v_zone := coalesce((v_item->>'zone')::integer, 1);

        SELECT * INTO v_cost
          FROM fn_calc_delivery_cost(
                v_contract.contract_id, v_zone,
                (v_item->>'weight')::numeric,
                coalesce((v_item->>'volume')::numeric, 0),
                coalesce((v_item->>'urgent')::boolean, false),
                coalesce((SELECT array_agg(x) FROM jsonb_array_elements_text(v_item->'services') x), NULL));

        INSERT INTO shipments (order_id, tracking_no, weight_kg, volume_m3, declared_value, cod_amount,
                               is_urgent, status_code, zone_id, delivery_cost, sla_deadline, current_location)
        VALUES (v_order_id, fn_next_number('TRACK'),
                (v_item->>'weight')::numeric,
                coalesce((v_item->>'volume')::numeric, 0),
                coalesce((v_item->>'value')::numeric, 0),
                coalesce((v_item->>'cod')::numeric, 0),
                coalesce((v_item->>'urgent')::boolean, false),
                'NEW', v_zone, v_cost.total_amount,
                now() + (v_contract.sla_hours || ' hours')::interval,
                'Склад «СкороХод»')
        RETURNING shipments.shipment_id INTO v_shipment_id;

        v_total := v_total + v_cost.total_amount;

        -- Адрес забора. Если в заявке адрес не передан, берём адрес клиента.
        v_pickup := v_item->'pickup';
        v_delivery := v_item->'delivery';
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

-- Заполняем адреса у ранее созданных отправлений без точек маршрута.
INSERT INTO shipment_addresses (shipment_id, address_id, address_role)
SELECT s.shipment_id, a.address_id, 'PICKUP'
  FROM shipments s
  JOIN orders o USING (order_id)
  JOIN LATERAL (SELECT address_id FROM addresses
                 WHERE client_id = o.client_id AND address_type IN ('PICKUP','BOTH')
                 ORDER BY address_id LIMIT 1) a ON true
 WHERE NOT EXISTS (SELECT 1 FROM shipment_addresses sa
                    WHERE sa.shipment_id = s.shipment_id AND sa.address_role = 'PICKUP')
ON CONFLICT (shipment_id, address_role) DO NOTHING;

INSERT INTO shipment_addresses (shipment_id, address_id, address_role)
SELECT s.shipment_id, a.address_id, 'DELIVERY'
  FROM shipments s
  JOIN orders o USING (order_id)
  JOIN LATERAL (SELECT address_id FROM addresses
                 WHERE client_id = o.client_id AND address_type IN ('DELIVERY','BOTH')
                 ORDER BY address_id LIMIT 1) a ON true
 WHERE NOT EXISTS (SELECT 1 FROM shipment_addresses sa
                    WHERE sa.shipment_id = s.shipment_id AND sa.address_role = 'DELIVERY')
ON CONFLICT (shipment_id, address_role) DO NOTHING;

\echo '=== 18_order_addresses.sql применён ==='
