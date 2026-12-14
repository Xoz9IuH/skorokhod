-- =====================================================================
--  Скрипт 03. Контроль целостности данных
--  Часть 1: декларативные ограничения (CHECK, UNIQUE, инварианты дат)
--  Часть 2: серверные функции-проверки и триггерные ограничения
-- =====================================================================
\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------
-- 3.1. Уникальность критичных реквизитов
-- ---------------------------------------------------------------------
-- У клиента не может быть двух действующих договоров одновременно
CREATE UNIQUE INDEX contracts_one_active_per_client
    ON contracts (client_id)
    WHERE status = 'ACTIVE';

-- Индекс для поиска по трек-номеру с префиксом (внешний API трекинга)
CREATE INDEX shipments_tracking_search_idx ON shipments (tracking_no text_pattern_ops);

-- ---------------------------------------------------------------------
-- 3.2. Инварианты дат и сумм
-- ---------------------------------------------------------------------
ALTER TABLE shipments
    ADD CONSTRAINT shipments_sla_future_chk
    CHECK (sla_deadline IS NULL OR sla_deadline > created_at);

-- Согласованность статуса и даты доставки. Ограничение создаётся как
-- NOT VALID: загрузка исторических данных (05_test_data.sql) проставляет
-- даты потоково, после чего ограничение валидируется (VALIDATE CONSTRAINT).
ALTER TABLE shipments
    ADD CONSTRAINT shipments_delivered_chk
    CHECK (status_code <> 'DELIVERED' OR delivered_at IS NOT NULL) NOT VALID;
COMMENT ON CONSTRAINT shipments_delivered_chk ON shipments IS
  'Доставленное отправление обязано иметь дату доставки (проверка отключается на время загрузки демо-данных)';

ALTER TABLE payments
    ADD CONSTRAINT payments_refund_needs_invoice
    CHECK (payment_type = 'INCOMING' OR invoice_id IS NOT NULL);

ALTER TABLE clients
    ADD CONSTRAINT clients_phone_format
    CHECK (phone IS NULL OR phone ~ '^\+7[0-9]{10}$');

ALTER TABLE couriers
    ADD CONSTRAINT couriers_phone_format
    CHECK (phone ~ '^\+7[0-9]{10}$');

-- ---------------------------------------------------------------------
-- 3.3. Служебный журнал изменений бизнес-объектов
--      (используется триггерами и процедурами; заполняется позже,
--       в неделе 5 к нему добавляются триггеры на update/delete)
-- ---------------------------------------------------------------------
CREATE TABLE audit.change_journal (
    change_id      bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    changed_at     timestamptz  NOT NULL DEFAULT now(),
    table_name     varchar(60)  NOT NULL,
    record_id      text         NOT NULL,
    operation      varchar(1)   NOT NULL CHECK (operation IN ('I','U','D')),
    changed_by     bigint       REFERENCES users(user_id),
    old_row        jsonb,
    new_row        jsonb,
    reason         varchar(255)
);
CREATE INDEX change_journal_record_idx ON audit.change_journal (table_name, record_id);
COMMENT ON TABLE audit.change_journal IS
  'Версионность изменений ключевых объектов: строка до/после в формате JSONB';

-- ---------------------------------------------------------------------
-- 3.4. Функция проверки допустимого перехода статуса отправления
--      (жизненный цикл: NEW → PICKED_UP → AT_WAREHOUSE → IN_ROUTE →
--       DELIVERED → CLOSED; ветки ON_HOLD, RETURN, FAILED)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION shipment_transition_allowed(p_old varchar, p_new varchar)
RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN p_old = p_new THEN true
        WHEN p_old = 'NEW'          AND p_new IN ('PICKED_UP','FAILED','RETURN') THEN true
        WHEN p_old = 'PICKED_UP'    AND p_new IN ('AT_WAREHOUSE','RETURN','FAILED','ON_HOLD') THEN true
        WHEN p_old = 'AT_WAREHOUSE' AND p_new IN ('IN_ROUTE','ON_HOLD','RETURN') THEN true
        WHEN p_old = 'IN_ROUTE'     AND p_new IN ('DELIVERED','FAILED','ON_HOLD','RETURN') THEN true
        WHEN p_old = 'ON_HOLD'      AND p_new IN ('AT_WAREHOUSE','IN_ROUTE','RETURN','FAILED') THEN true
        WHEN p_old = 'DELIVERED'    AND p_new IN ('CLOSED','RETURN') THEN true
        WHEN p_old = 'FAILED'       AND p_new IN ('RETURN','AT_WAREHOUSE') THEN true
        WHEN p_old = 'RETURN'       AND p_new = 'CLOSED' THEN true
        ELSE false
    END;
$$;
COMMENT ON FUNCTION shipment_transition_allowed(varchar, varchar) IS
  'Проверяет допустимость перехода статуса отправления';

-- ---------------------------------------------------------------------
-- 3.5. Триггерная проверка статуса: запрет недопустимых переходов
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_shipments_status_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status_code IS DISTINCT FROM OLD.status_code
       AND NOT shipment_transition_allowed(OLD.status_code, NEW.status_code) THEN
        RAISE EXCEPTION 'Недопустимый переход статуса отправления %: % -> %',
            NEW.tracking_no, OLD.status_code, NEW.status_code
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END; $$;

CREATE TRIGGER shipments_status_lifecycle
    BEFORE UPDATE OF status_code ON shipments
    FOR EACH ROW EXECUTE FUNCTION trg_shipments_status_check();

-- ---------------------------------------------------------------------
-- 3.6. Триггерная проверка вместимости транспортного средства
--      при включении точки в маршрут
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_route_stops_capacity_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_cap_kg numeric(10,2);
    v_cap_m3 numeric(10,3);
    v_load_kg numeric(12,3);
    v_load_m3 numeric(12,4);
BEGIN
    SELECT v.capacity_kg, v.capacity_m3 INTO v_cap_kg, v_cap_m3
      FROM routes r JOIN vehicles v ON v.vehicle_id = r.vehicle_id
     WHERE r.route_id = NEW.route_id;

    IF v_cap_kg IS NULL THEN
        RETURN NEW;   -- маршрут пеший/без ТС — проверка не требуется
    END IF;

    SELECT coalesce(sum(s.weight_kg),0), coalesce(sum(s.volume_m3),0)
      INTO v_load_kg, v_load_m3
      FROM route_stops rs JOIN shipments s ON s.shipment_id = rs.shipment_id
     WHERE rs.route_id = NEW.route_id;

    IF v_load_kg > v_cap_kg THEN
        RAISE EXCEPTION 'Перегруз маршрута по весу: % кг при вместимости % кг',
            round(v_load_kg, 3), round(v_cap_kg, 2) USING ERRCODE = 'check_violation';
    END IF;
    IF v_load_m3 > v_cap_m3 THEN
        RAISE EXCEPTION 'Перегруз маршрута по объёму: % м3 при вместимости % м3',
            round(v_load_m3, 4), round(v_cap_m3, 3) USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END; $$;

CREATE TRIGGER route_stops_capacity
    AFTER INSERT OR UPDATE OF shipment_id ON route_stops
    FOR EACH ROW EXECUTE FUNCTION trg_route_stops_capacity_check();

COMMIT;
