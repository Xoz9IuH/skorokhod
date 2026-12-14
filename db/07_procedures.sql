-- =====================================================================
--  Скрипт 07. Пользовательские функции и хранимые процедуры (неделя 4)
--  Состав:
--    fn_next_number        — генерация номеров (трек-номер, № заказа, № счёта)
--    fn_calc_delivery_cost — калькулятор стоимости доставки по тарифу
--    fn_has_permission     — проверка прав RBAC на сервере
--    sp_order_create       — атомарное создание заявки с отправлениями
--    sp_change_shipment_status — смена статуса с проверкой жизненного цикла
--    sp_route_assign_shipment  — постановка отправления в маршрут
--    sp_invoice_register_payment — проведение платежа по счёту
--    sp_report_sla         — отчёт OTIF за период
-- =====================================================================
\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------
-- 7.1. Генерация номера документа
--      p_kind: 'ORDER' | 'TRACK' | 'INVOICE' | 'PAYMENT' | 'ROUTE'
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_next_number(p_kind varchar)
RETURNS varchar
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
    v_next bigint;
    v_prefix varchar(10);
BEGIN
    CASE upper(p_kind)
        WHEN 'ORDER' THEN
            SELECT coalesce(max(substring(order_no FROM 'ORD-(\d+)$')::bigint), 0) + 1
              INTO v_next FROM orders;
            v_prefix := 'ORD-';
            RETURN v_prefix || lpad(v_next::text, 8, '0');
        WHEN 'TRACK' THEN
            SELECT coalesce(max(substring(tracking_no FROM '^SKH(\d+)$')::bigint), 180000000) + 1
              INTO v_next FROM shipments;
            RETURN 'SKH' || lpad(v_next::text, 9, '0');
        WHEN 'INVOICE' THEN
            SELECT coalesce(max(substring(invoice_no FROM '(\d+)$')::bigint), 0) + 1
              INTO v_next FROM invoices;
            RETURN 'INV-' || to_char(current_date, 'YYYY') || '-' || lpad(v_next::text, 5, '0');
        WHEN 'PAYMENT' THEN
            SELECT coalesce(max(substring(payment_no FROM '(\d+)$')::bigint), 0) + 1
              INTO v_next FROM payments;
            RETURN 'PAY-' || to_char(current_date, 'YYYY') || '-' || lpad(v_next::text, 6, '0');
        WHEN 'ROUTE' THEN
            SELECT coalesce(max(substring(route_no FROM '(\d+)$')::bigint), 0) + 1
              INTO v_next FROM routes;
            RETURN 'MR-' || to_char(current_date, 'YYYYMMDD') || '-' || lpad(v_next::text, 3, '0');
        ELSE
            RAISE EXCEPTION 'Неизвестный тип документа: %', p_kind USING ERRCODE = '22023';
    END CASE;
END;
$$;

COMMENT ON FUNCTION fn_next_number(varchar) IS 'Генерирует следующий номер документа заданного вида';

-- ---------------------------------------------------------------------
-- 7.2. Калькулятор стоимости доставки
--      Берёт действующий на p_date тариф из договора клиента,
--      учитывает вес/объём/зону/срочность и дополнительные услуги.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_calc_delivery_cost(
    p_contract_id  bigint,
    p_zone_id      integer,
    p_weight_kg    numeric,
    p_volume_m3    numeric,
    p_is_urgent    boolean DEFAULT false,
    p_services     text[]  DEFAULT NULL,     -- коды услуг: '{PACK,LIFT}'
    p_date         date    DEFAULT current_date
) RETURNS TABLE (
    base_amount     numeric(12,2),
    weight_amount   numeric(12,2),
    zone_amount     numeric(12,2),
    urgent_amount   numeric(12,2),
    services_amount numeric(12,2),
    total_amount    numeric(12,2)
)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    t  tariffs%ROWTYPE;
    v_services numeric(12,2) := 0;
    v_zone_rank integer;
BEGIN
    IF p_weight_kg IS NULL OR p_weight_kg <= 0 THEN
        RAISE EXCEPTION 'Вес отправления должен быть больше нуля' USING ERRCODE = '22023';
    END IF;
    IF p_weight_kg > 500 THEN
        RAISE EXCEPTION 'Вес % кг превышает максимально допустимый (500 кг)', p_weight_kg USING ERRCODE = '22023';
    END IF;
    IF p_volume_m3 IS NOT NULL AND p_volume_m3 > 20 THEN
        RAISE EXCEPTION 'Объём % м³ превышает максимально допустимый (20 м³)', p_volume_m3 USING ERRCODE = '22023';
    END IF;

    SELECT t2.* INTO t
      FROM contracts ct
      JOIN tariffs t2 ON t2.tariff_id = ct.tariff_id
     WHERE ct.contract_id = p_contract_id
       AND ct.status = 'ACTIVE'
       AND p_date BETWEEN t2.valid_from AND coalesce(t2.valid_to, 'infinity'::date)
       AND ct.valid_from <= p_date AND coalesce(ct.valid_to, 'infinity'::date) >= p_date;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Для договора % нет действующего тарифа на дату %', p_contract_id, p_date
            USING ERRCODE = 'P0002';
    END IF;

    SELECT count(*) INTO v_zone_rank
      FROM delivery_zones z WHERE z.zone_id <= p_zone_id;

    base_amount := t.base_price;
    weight_amount   := CASE WHEN t.calculation_type = 'BY_VOLUME'
                            THEN round(coalesce(p_volume_m3,0) * 150, 2)
                            ELSE round(t.price_per_kg * p_weight_kg, 2) END;
    zone_amount     := round(t.price_per_zone * greatest(v_zone_rank - 1, 0), 2);
    urgent_amount   := CASE WHEN p_is_urgent THEN round(t.base_price * (t.urgent_coef - 1), 2) ELSE 0 END;

    IF p_services IS NOT NULL THEN
        SELECT coalesce(sum(st.code_price), 0) INTO v_services
          FROM (SELECT CASE st.service_code
                         WHEN 'PACK' THEN 150 WHEN 'LIFT' THEN 200
                         WHEN 'WAIT' THEN 100 WHEN 'RETURN' THEN 300
                         WHEN 'INSUR' THEN 250 WHEN 'COD' THEN 120
                         ELSE 0 END AS code_price
                  FROM service_types st
                 WHERE st.service_code = ANY (p_services)) st;
    END IF;
    services_amount := v_services;
    total_amount := base_amount + weight_amount + zone_amount + urgent_amount + services_amount;
    RETURN NEXT;
END;
$$;

COMMENT ON FUNCTION fn_calc_delivery_cost IS 'Расчёт стоимости доставки по действующему тарифу договора';

-- ---------------------------------------------------------------------
-- 7.3. Проверка права доступа (RBAC) на стороне сервера
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_has_permission(p_user_id bigint, p_resource varchar, p_action varchar)
RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1
          FROM users u
          JOIN role_permissions rp ON rp.role_id = u.role_id
          JOIN permissions p        ON p.permission_id = rp.permission_id
         WHERE u.user_id = p_user_id
           AND u.is_active
           AND p.resource = p_resource
           AND p.action   = p_action
    );
$$;

COMMENT ON FUNCTION fn_has_permission IS 'Проверяет наличие права «объект × действие» у пользователя';

-- ---------------------------------------------------------------------
-- 7.4. Создание заявки (атомарная операция)
--      Заявка + отправления + расчёт стоимости + адреса выполняются
--      в одной транзакции: при любой ошибке вызывающая транзакция
--      откатывается полностью.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sp_order_create(
    p_client_id     bigint,
    p_user_id       bigint,
    p_source        varchar,
    p_items         jsonb          -- [{"weight":1.2,"volume":0.01,"value":3000,"cod":0,"urgent":false,"zone":2,"services":["PACK"]}]
) RETURNS TABLE (order_id bigint, order_no varchar, total_amount numeric)
LANGUAGE plpgsql AS $$
DECLARE
    v_contract   contracts%ROWTYPE;
    v_order_id   bigint;
    v_order_no   varchar(24);
    v_total      numeric(12,2) := 0;
    v_item       jsonb;
    v_shipment_id bigint;
    v_cost       record;
    v_zone       integer;
    v_cnt        integer := 0;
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

        INSERT INTO status_history (shipment_id, old_status, new_status, changed_by, comment)
        VALUES (v_shipment_id, NULL, 'NEW', p_user_id, 'Создано при оформлении заявки ' || v_order_no);
    END LOOP;

    UPDATE orders SET total_amount = v_total, updated_at = now() WHERE orders.order_id = v_order_id;

    RETURN QUERY SELECT v_order_id, v_order_no, v_total;
EXCEPTION
    WHEN OTHERS THEN
        RAISE NOTICE 'Ошибка создания заявки: %', SQLERRM;
        RAISE;             -- полный откат вызывающей транзакции
END;
$$;

COMMENT ON FUNCTION sp_order_create IS 'Атомарно создаёт заявку с отправлениями, расчётом стоимости и номерами';

-- ---------------------------------------------------------------------
-- 7.5. Смена статуса отправления
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sp_change_shipment_status(
    p_tracking_no varchar,
    p_new_status  varchar,
    p_user_id     bigint,
    p_comment     varchar DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_shipment shipments%ROWTYPE;
    v_courier bigint;
BEGIN
    SELECT * INTO v_shipment FROM shipments WHERE tracking_no = p_tracking_no FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Отправление с трек-номером % не найдено', p_tracking_no USING ERRCODE = 'P0002';
    END IF;

    -- курьер может менять статус только своих отправлений
    IF (SELECT role_code FROM roles r JOIN users u USING (role_id) WHERE u.user_id = p_user_id) = 'courier' THEN
        SELECT r.courier_id INTO v_courier
          FROM route_stops rs JOIN routes r USING (route_id)
         WHERE rs.shipment_id = v_shipment.shipment_id LIMIT 1;
        IF v_courier IS DISTINCT FROM (SELECT courier_id FROM users WHERE user_id = p_user_id) THEN
            RAISE EXCEPTION 'Курьер не может менять статус чужого отправления' USING ERRCODE = '42501';
        END IF;
    END IF;

    IF NOT shipment_transition_allowed(v_shipment.status_code, upper(p_new_status)) THEN
        RAISE EXCEPTION 'Недопустимый переход статуса %: % -> %',
            p_tracking_no, v_shipment.status_code, upper(p_new_status) USING ERRCODE = '22023';
    END IF;

    UPDATE shipments
       SET status_code = upper(p_new_status),
           delivered_at = CASE WHEN upper(p_new_status) = 'DELIVERED' THEN now() ELSE delivered_at END,
           updated_at = now()
     WHERE shipments.shipment_id = v_shipment.shipment_id;

    INSERT INTO status_history (shipment_id, old_status, new_status, changed_by, comment)
    VALUES (v_shipment.shipment_id, v_shipment.status_code, upper(p_new_status), p_user_id, p_comment);
END;
$$;

COMMENT ON FUNCTION sp_change_shipment_status IS 'Меняет статус с проверкой жизненного цикла и прав';

-- ---------------------------------------------------------------------
-- 7.6. Постановка отправления в маршрут
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sp_route_assign_shipment(
    p_route_id    bigint,
    p_tracking_no varchar,
    p_user_id     bigint
) RETURNS smallint
LANGUAGE plpgsql AS $$
DECLARE
    v_shipment_id bigint;
    v_status      varchar(20);
    v_seq         smallint;
    v_zone        integer;
BEGIN
    IF NOT fn_has_permission(p_user_id, 'routes', 'update') THEN
        RAISE EXCEPTION 'Недостаточно прав для изменения маршрута' USING ERRCODE = '42501';
    END IF;

    SELECT shipment_id, status_code, zone_id INTO v_shipment_id, v_status, v_zone
      FROM shipments WHERE tracking_no = p_tracking_no FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Отправление % не найдено', p_tracking_no USING ERRCODE = 'P0002';
    END IF;
    IF v_status NOT IN ('AT_WAREHOUSE','NEW') THEN
        RAISE EXCEPTION 'В маршрут можно включить только отправление на складе (текущий статус: %)', v_status
            USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM route_stops WHERE shipment_id = v_shipment_id) THEN
        RAISE EXCEPTION 'Отправление % уже включено в маршрут', p_tracking_no USING ERRCODE = '23505';
    END IF;

    SELECT coalesce(max(sequence_no),0) + 1 INTO v_seq FROM route_stops WHERE route_id = p_route_id;

    INSERT INTO route_stops (route_id, shipment_id, sequence_no, stop_status)
    VALUES (p_route_id, v_shipment_id, v_seq, 'PLANNED');

    RETURN v_seq;
END;
$$;

COMMENT ON FUNCTION sp_route_assign_shipment IS 'Добавляет отправление в маршрут с контролем вместимости (триггер)';

-- ---------------------------------------------------------------------
-- 7.7. Проведение платежа по счёту
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sp_invoice_register_payment(
    p_invoice_no varchar,
    p_amount     numeric,
    p_method     varchar,
    p_user_id    bigint
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_inv invoices%ROWTYPE;
    v_paid numeric(14,2);
BEGIN
    SELECT * INTO v_inv FROM invoices WHERE invoice_no = p_invoice_no FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Счёт % не найден', p_invoice_no USING ERRCODE = 'P0002';
    END IF;
    IF p_amount <= 0 THEN
        RAISE EXCEPTION 'Сумма платежа должна быть положительной' USING ERRCODE = '22023';
    END IF;
    IF v_inv.status IN ('PAID','CANCELLED') THEN
        RAISE EXCEPTION 'Счёт % имеет статус % и не может принимать платежи', p_invoice_no, v_inv.status
            USING ERRCODE = '22023';
    END IF;

    INSERT INTO payments (payment_no, invoice_id, client_id, payment_type, method, amount, paid_at, status)
    VALUES (fn_next_number('PAYMENT'), v_inv.invoice_id, v_inv.client_id, 'INCOMING',
            upper(p_method), p_amount, now(), 'COMPLETED');

    v_paid := v_inv.paid_amount + p_amount;

    UPDATE invoices
       SET paid_amount = least(v_paid, amount),
           status = CASE WHEN v_paid >= amount THEN 'PAID'
                         WHEN v_paid > 0 THEN 'PARTIAL'
                         ELSE status END
     WHERE invoice_id = v_inv.invoice_id;

    INSERT INTO audit.audit_log (user_id, action, object_schema, object_name, object_pk, old_values, new_values, comment)
    VALUES (p_user_id, 'INSERT', 'public', 'payments', v_inv.invoice_id::text,
            jsonb_build_object('paid_amount', v_inv.paid_amount),
            jsonb_build_object('paid_amount', least(v_paid, v_inv.amount), 'payment', p_amount),
            'Проведение платежа по счёту ' || p_invoice_no);
END;
$$;

COMMENT ON FUNCTION sp_invoice_register_payment IS 'Проведение оплаты счёта с пересчётом статуса и записью в аудит';

-- ---------------------------------------------------------------------
-- 7.8. Отчёт OTIF (соблюдение SLA) за период
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sp_report_sla(p_from date, p_to date, p_client_id bigint DEFAULT NULL)
RETURNS TABLE (
    client_name      varchar,
    delivered_cnt    bigint,
    on_time_cnt      bigint,
    otif_pct         numeric,
    avg_hours        numeric,
    overdue_cnt      bigint
)
LANGUAGE sql STABLE AS $$
    SELECT c.name,
           count(*) FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED')),
           count(*) FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED') AND s.delivered_at <= s.sla_deadline),
           round(100.0 * count(*) FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED') AND s.delivered_at <= s.sla_deadline)
                 / nullif(count(*) FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED')), 0), 2),
           round(avg(extract(epoch FROM s.delivered_at - s.accepted_at)) FILTER
                 (WHERE s.status_code IN ('DELIVERED','CLOSED')) / 3600, 2),
           count(*) FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED') AND s.delivered_at > s.sla_deadline)
      FROM shipments s
      JOIN orders o ON o.order_id = s.order_id
      JOIN clients c ON c.client_id = o.client_id
     WHERE s.created_at::date BETWEEN p_from AND p_to
       AND (p_client_id IS NULL OR o.client_id = p_client_id)
     GROUP BY c.name
     ORDER BY 4 NULLS LAST;
$$;

COMMENT ON FUNCTION sp_report_sla IS 'Отчёт OTIF: доля доставок в срок, среднее время, просрочки';

COMMIT;
