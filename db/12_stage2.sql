-- =====================================================================
--  СкороХод — курьерская служба
--  Скрипт 12. Расширение модели для этапов 5–8:
--      доски/смены курьеров, GPS-трекинг, компенсации по претензиям,
--      массовый импорт, веб-хуки, пользовательские настройки и
--      ограничение видимости данных (изоляция клиентов).
--  СУБД: PostgreSQL 18
-- =====================================================================

\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------
-- 12.1. Смены и операционные события курьера (бизнес-правило COD)
--      Закрыть смену невозможно при несверенной сумме наложенных платежей.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS courier_shifts (
    shift_id       bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    courier_id     bigint       NOT NULL REFERENCES couriers(courier_id),
    vehicle_id     bigint       REFERENCES vehicles(vehicle_id),
    started_at     timestamptz  NOT NULL,
    closed_at      timestamptz,
    status         varchar(20)  NOT NULL DEFAULT 'OPEN'
                   CHECK (status IN ('OPEN','CLOSED','CANCELLED')),
    cash_declared  numeric(12,2) NOT NULL DEFAULT 0 CHECK (cash_declared >= 0),
    cash_handed    numeric(12,2) NOT NULL DEFAULT 0 CHECK (cash_handed >= 0),
    closed_by      bigint       REFERENCES users(user_id),
    comment        varchar(255),
    CONSTRAINT courier_shifts_period_chk CHECK (closed_at IS NULL OR closed_at >= started_at),
    CONSTRAINT courier_shifts_status_chk CHECK (status <> 'CLOSED' OR closed_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS courier_shifts_courier_idx ON courier_shifts (courier_id, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS courier_shifts_one_open_idx
    ON courier_shifts (courier_id) WHERE status = 'OPEN';

COMMENT ON TABLE courier_shifts IS 'Смены курьеров: открытие, сдача наличных, сверка COD и закрытие';

-- ---------------------------------------------------------------------
-- 12.2. GPS-трекинг и контроль событий доставки
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gps_points (
    point_id       bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    courier_id     bigint       NOT NULL REFERENCES couriers(courier_id),
    route_id       bigint       REFERENCES routes(route_id),
    recorded_at    timestamptz  NOT NULL,
    lat            numeric(9,6) NOT NULL CHECK (lat BETWEEN -90 AND 90),
    lon            numeric(9,6) NOT NULL CHECK (lon BETWEEN -180 AND 180),
    accuracy_m     numeric(7,1)  CHECK (accuracy_m >= 0),
    source         varchar(20)  NOT NULL DEFAULT 'MOBILE'
                   CHECK (source IN ('MOBILE','IMEI','IMPORT')),
    CONSTRAINT gps_points_unique_moment UNIQUE (courier_id, recorded_at)
);
CREATE INDEX IF NOT EXISTS gps_points_route_idx ON gps_points (route_id, recorded_at);

COMMENT ON TABLE gps_points IS 'Точки GPS-трека курьера (мобильное приложение и импорт)';

-- ---------------------------------------------------------------------
-- 12.3. Компенсации по претензиям (решения и выплаты)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS claim_compensations (
    compensation_id bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    claim_id        bigint       NOT NULL REFERENCES claims(claim_id),
    decision        varchar(30)  NOT NULL
                    CHECK (decision IN ('FULL','PARTIAL','REJECTED')),
    amount          numeric(12,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
    decided_by      bigint       NOT NULL REFERENCES users(user_id),
    decided_at      timestamptz  NOT NULL DEFAULT now(),
    payment_id      bigint       REFERENCES payments(payment_id),
    comment         varchar(255),
    CONSTRAINT claim_comp_amount_chk CHECK (decision <> 'REJECTED' OR amount = 0)
);
CREATE INDEX IF NOT EXISTS claim_comp_claim_idx ON claim_compensations (claim_id);

COMMENT ON TABLE claim_compensations IS 'Решения и компенсации по претензиям';

-- ---------------------------------------------------------------------
-- 12.4. Массовый импорт (заявки, GPS, выписки) и веб-хуки
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS import_batches (
    batch_id       bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    import_type    varchar(20)  NOT NULL
                   CHECK (import_type IN ('ORDERS','GPS','BANK','OTHER')),
    file_name      varchar(255) NOT NULL,
    rows_total     integer      NOT NULL DEFAULT 0 CHECK (rows_total >= 0),
    rows_loaded    integer      NOT NULL DEFAULT 0 CHECK (rows_loaded >= 0),
    rows_failed    integer      NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
    status         varchar(20)  NOT NULL DEFAULT 'RUNNING'
                   CHECK (status IN ('RUNNING','DONE','FAILED','ROLLED_BACK')),
    error_report   jsonb,
    started_by     bigint       REFERENCES users(user_id),
    started_at     timestamptz  NOT NULL DEFAULT now(),
    finished_at    timestamptz,
    CONSTRAINT import_batches_totals_chk CHECK (rows_loaded + rows_failed <= rows_total)
);
CREATE INDEX IF NOT EXISTS import_batches_type_idx ON import_batches (import_type, started_at DESC);

CREATE TABLE IF NOT EXISTS webhook_subscriptions (
    subscription_id bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    client_id      bigint       NOT NULL REFERENCES clients(client_id),
    event_code     varchar(30)  NOT NULL
                   CHECK (event_code IN ('PICKED_UP','DELIVERED','RETURN','FAILED','CLOSED')),
    url            varchar(500) NOT NULL,
    active         boolean      NOT NULL DEFAULT true,
    created_at     timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT webhook_subscriptions_unique UNIQUE (client_id, event_code, url)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    delivery_id    bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    subscription_id bigint      NOT NULL REFERENCES webhook_subscriptions(subscription_id),
    shipment_id    bigint       NOT NULL REFERENCES shipments(shipment_id),
    payload        jsonb        NOT NULL,
    http_status    smallint,
    attempts       smallint     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    delivered_at   timestamptz,
    created_at     timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_pending_idx
    ON webhook_deliveries (created_at) WHERE delivered_at IS NULL;

-- ---------------------------------------------------------------------
-- 12.5. Пользовательские настройки (тема, язык, формат, фильтры)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_settings (
    user_id        bigint       PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    theme          varchar(10)  NOT NULL DEFAULT 'LIGHT' CHECK (theme IN ('LIGHT','DARK')),
    language       varchar(5)   NOT NULL DEFAULT 'RU' CHECK (language IN ('RU','EN')),
    date_format    varchar(20)  NOT NULL DEFAULT 'DD.MM.YYYY',
    currency       varchar(3)   NOT NULL DEFAULT 'RUB',
    page_size      smallint     NOT NULL DEFAULT 50 CHECK (page_size BETWEEN 10 AND 200),
    default_filters jsonb       NOT NULL DEFAULT '{}'::jsonb,
    updated_at     timestamptz  NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- 12.6. Журнал изменений объекта для карточек (до/после, автор)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS object_changelog (
    entry_id       bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    object_type    varchar(30)  NOT NULL,
    object_id      bigint       NOT NULL,
    changed_by     bigint       REFERENCES users(user_id),
    changed_at     timestamptz  NOT NULL DEFAULT now(),
    changes        jsonb        NOT NULL,
    comment        varchar(255)
);
CREATE INDEX IF NOT EXISTS object_changelog_obj_idx ON object_changelog (object_type, object_id, changed_at DESC);

-- ---------------------------------------------------------------------
-- 12.7. Функции серверной логики этапов 5–8
-- ---------------------------------------------------------------------

-- Сверка COD по смене: сумма собранных и ещё не перечисленных платежей
CREATE OR REPLACE FUNCTION fn_shift_unsettled_cod(p_courier_id bigint, p_from timestamptz, p_to timestamptz)
RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT coalesce(sum(c.collected_amount), 0)
      FROM cod_settlements c
      JOIN shipments s ON s.shipment_id = c.shipment_id
     WHERE c.courier_id = p_courier_id
       AND c.collected_at BETWEEN p_from AND p_to
       AND c.status = 'COLLECTED';
$$;

-- Открытие смены курьера
CREATE OR REPLACE FUNCTION sp_shift_open(p_courier_id bigint, p_vehicle_id bigint DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
    v_id bigint;
BEGIN
    IF EXISTS (SELECT 1 FROM courier_shifts WHERE courier_id = p_courier_id AND status = 'OPEN') THEN
        RAISE EXCEPTION 'У курьера уже открыта смена' USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO courier_shifts (courier_id, vehicle_id, started_at)
    VALUES (p_courier_id, p_vehicle_id, now())
    RETURNING shift_id INTO v_id;
    RETURN v_id;
END; $$;

-- Закрытие смены: запрещено при несверенных наложенных платежах
CREATE OR REPLACE FUNCTION sp_shift_close(p_shift_id bigint, p_cash numeric, p_user_id bigint DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_shift courier_shifts%rowtype;
    v_unsettled numeric;
BEGIN
    SELECT * INTO v_shift FROM courier_shifts WHERE shift_id = p_shift_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Смена % не найдена', p_shift_id;
    END IF;
    IF v_shift.status <> 'OPEN' THEN
        RAISE EXCEPTION 'Смена % уже закрыта', p_shift_id USING ERRCODE = 'check_violation';
    END IF;

    v_unsettled := fn_shift_unsettled_cod(v_shift.courier_id, v_shift.started_at, now());
    IF v_unsettled > 0 THEN
        RAISE EXCEPTION 'Нельзя закрыть смену: несверенная сумма COD % руб.', round(v_unsettled, 2)
            USING ERRCODE = 'check_violation';
    END IF;

    UPDATE courier_shifts
       SET status = 'CLOSED', closed_at = now(), cash_declared = p_cash,
           cash_handed = p_cash, closed_by = p_user_id
     WHERE shift_id = p_shift_id;
END; $$;

-- Назначение курьера на маршрут с фиксацией времени старта (SLA)
CREATE OR REPLACE FUNCTION sp_route_start(p_route_id bigint, p_user_id bigint DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_status varchar(20);
BEGIN
    SELECT status INTO v_status FROM routes WHERE route_id = p_route_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Маршрут % не найден', p_route_id;
    END IF;
    IF v_status <> 'PLANNED' THEN
        RAISE EXCEPTION 'Запустить можно только запланированный маршрут (текущий статус %)', v_status
            USING ERRCODE = 'check_violation';
    END IF;

    UPDATE routes
       SET status = 'IN_PROGRESS', actual_start = now()
     WHERE route_id = p_route_id;

    -- отправления маршрута получают статус «в пути»
    UPDATE shipments s
       SET status_code = 'IN_ROUTE', current_location = 'Маршрут'
      FROM route_stops rs
     WHERE rs.route_id = p_route_id
       AND s.shipment_id = rs.shipment_id
       AND s.status_code = 'AT_WAREHOUSE';
END; $$;

-- Регистрация GPS-точки с проверкой принадлежности курьера маршруту
CREATE OR REPLACE FUNCTION sp_gps_point(p_courier_id bigint, p_route_id bigint,
                                        p_lat numeric, p_lon numeric, p_accuracy numeric DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
    v_id bigint;
BEGIN
    IF p_route_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM routes WHERE route_id = p_route_id AND courier_id = p_courier_id) THEN
        RAISE EXCEPTION 'Маршрут % не принадлежит курьеру %', p_route_id, p_courier_id;
    END IF;
    INSERT INTO gps_points (courier_id, route_id, recorded_at, lat, lon, accuracy_m)
    VALUES (p_courier_id, p_route_id, now(), p_lat, p_lon, p_accuracy)
    RETURNING point_id INTO v_id;
    RETURN v_id;
END; $$;

-- Решение по претензии: сумма компенсации не может превышать заявленную,
-- компенсация фиксируется отдельной записью с решением и автором.
CREATE OR REPLACE FUNCTION sp_claim_decide(p_claim_id bigint, p_decision varchar, p_amount numeric,
                                           p_user_id bigint DEFAULT NULL, p_comment varchar DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
    v_claim claims%rowtype;
    v_id bigint;
    v_amount numeric(12,2) := coalesce(p_amount, 0);
BEGIN
    SELECT * INTO v_claim FROM claims WHERE claim_id = p_claim_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Претензия % не найдена', p_claim_id;
    END IF;
    IF v_claim.status IN ('DECIDED','CLOSED') THEN
        RAISE EXCEPTION 'Претензия % уже рассмотрена (статус %)', p_claim_id, v_claim.status
            USING ERRCODE = 'check_violation';
    END IF;
    IF p_decision NOT IN ('FULL','PARTIAL','REJECTED') THEN
        RAISE EXCEPTION 'Недопустимое решение %', p_decision USING ERRCODE = 'check_violation';
    END IF;
    IF p_decision = 'FULL' THEN
        v_amount := v_claim.amount_claimed;
    ELSIF p_decision = 'REJECTED' THEN
        v_amount := 0;
    END IF;
    IF v_amount > v_claim.amount_claimed THEN
        RAISE EXCEPTION 'Компенсация % руб. превышает заявленную сумму % руб.',
            round(v_amount, 2), round(v_claim.amount_claimed, 2) USING ERRCODE = 'check_violation';
    END IF;

    INSERT INTO claim_compensations (claim_id, decision, amount, decided_by, comment)
    VALUES (p_claim_id, p_decision, v_amount, p_user_id, p_comment)
    RETURNING compensation_id INTO v_id;

    UPDATE claims
       SET resolution = CASE WHEN p_decision = 'REJECTED' THEN 'REJECTED' ELSE 'APPROVED' END,
           compensation_amount = v_amount,
           status = 'DECIDED',
           decided_at = now()
     WHERE claim_id = p_claim_id;

    RETURN v_id;
END; $$;

-- Регистрация пакетного импорта (итоговая статистика)
CREATE OR REPLACE FUNCTION sp_import_finish(p_batch_id bigint, p_loaded integer, p_failed integer,
                                            p_errors jsonb DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE import_batches
       SET rows_loaded = p_loaded,
           rows_failed = p_failed,
           error_report = p_errors,
           status = CASE WHEN p_failed > 0 THEN 'DONE' ELSE 'DONE' END,
           finished_at = now()
     WHERE batch_id = p_batch_id;
END; $$;

-- Постановка веб-хука в очередь при смене статуса отправления
CREATE OR REPLACE FUNCTION trg_webhook_enqueue() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO webhook_deliveries (subscription_id, shipment_id, payload)
    SELECT w.subscription_id, NEW.shipment_id,
           jsonb_build_object('tracking_no', NEW.tracking_no,
                              'status', NEW.status_code,
                              'event_time', now())
      FROM webhook_subscriptions w
      JOIN orders o ON o.order_id = NEW.order_id
     WHERE w.client_id = o.client_id
       AND w.event_code = NEW.status_code
       AND w.active;
    RETURN NEW;
END; $$;

DROP TRIGGER IF EXISTS shipments_webhook ON shipments;
CREATE TRIGGER shipments_webhook
    AFTER UPDATE OF status_code ON shipments
    FOR EACH ROW
    WHEN (OLD.status_code IS DISTINCT FROM NEW.status_code)
    EXECUTE FUNCTION trg_webhook_enqueue();

-- Журнал изменений карточки объекта
CREATE OR REPLACE FUNCTION trg_object_changelog() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO object_changelog (object_type, object_id, changed_by, changes)
    VALUES (TG_TABLE_NAME, NEW.shipment_id,
            nullif(current_setting('app.user_id', true), '')::bigint,
            jsonb_build_object('before', to_jsonb(OLD), 'after', to_jsonb(NEW)));
    RETURN NEW;
END; $$;

-- ---------------------------------------------------------------------
-- 12.8. Представления этапов 5–8
-- ---------------------------------------------------------------------
CREATE OR REPLACE VIEW v_active_shipments AS
SELECT s.shipment_id,
       s.tracking_no,
       o.order_no,
       c.client_no,
       c.name          AS client_name,
       s.status_code,
       st.status_name,
       dz.zone_code,
       s.current_location,
       r.route_no,
       cu.full_name    AS courier_name,
       CASE
           WHEN s.sla_deadline < now() AND s.status_code NOT IN ('DELIVERED','CLOSED','RETURN')
               THEN 'OVERDUE'
           WHEN s.sla_deadline < now() + interval '6 hours' AND s.status_code NOT IN ('DELIVERED','CLOSED','RETURN')
               THEN 'AT_RISK'
           ELSE 'OK'
       END AS sla_state
  FROM shipments s
  JOIN orders o         ON o.order_id = s.order_id
  JOIN clients c        ON c.client_id = o.client_id
  JOIN shipment_statuses st ON st.status_code = s.status_code
  JOIN delivery_zones dz ON dz.zone_id = s.zone_id
  LEFT JOIN route_stops rs ON rs.shipment_id = s.shipment_id
  LEFT JOIN routes r    ON r.route_id = rs.route_id
  LEFT JOIN couriers cu ON cu.courier_id = r.courier_id
 WHERE s.status_code NOT IN ('DELIVERED','CLOSED');

CREATE OR REPLACE VIEW v_courier_performance AS
WITH route_stats AS (
    SELECT r.route_id, count(*) AS stops FROM route_stops r GROUP BY r.route_id
)
SELECT cu.courier_id,
       cu.full_name                                AS courier_name,
       count(s.shipment_id)                        AS total_stops,
       count(*) FILTER (WHERE s.status_code = 'DELIVERED') AS delivered,
       round(100.0 * count(*) FILTER (WHERE s.status_code = 'DELIVERED')
             / nullif(count(s.shipment_id), 0), 1) AS success_pct,
       round(avg(extract(epoch FROM (s.delivered_at - r.actual_start)) / 3600.0), 1) AS avg_hours,
       coalesce(sum(rl.load_kg), 0)                AS load_kg
  FROM couriers cu
  LEFT JOIN routes r ON r.courier_id = cu.courier_id
  LEFT JOIN v_route_load rl ON rl.route_id = r.route_id
  LEFT JOIN route_stops rs ON rs.route_id = r.route_id
  LEFT JOIN shipments s ON s.shipment_id = rs.shipment_id
 GROUP BY cu.courier_id, cu.full_name;

CREATE OR REPLACE VIEW v_ar_aging AS
SELECT c.client_id,
       c.client_no,
       c.name                                              AS client_name,
       coalesce(sum(i.amount - i.paid_amount), 0)    AS debt_amount,
       coalesce(sum(i.amount - i.paid_amount) FILTER (WHERE i.due_date < current_date - 7), 0)  AS debt_8_30,
       coalesce(sum(i.amount - i.paid_amount) FILTER (WHERE i.due_date < current_date - 30), 0) AS debt_30_plus,
       count(*) FILTER (WHERE i.status IN ('UNPAID','PARTIALLY_PAID') AND i.due_date < current_date) AS overdue_invoices
  FROM clients c
  LEFT JOIN invoices i ON i.client_id = c.client_id
 WHERE c.status = 'ACTIVE'
 GROUP BY c.client_id, c.client_no, c.name;

CREATE OR REPLACE VIEW v_claims_quality AS
SELECT m.claim_type_id,
       m.claim_name,
       count(c.claim_id)                                   AS total_claims,
       count(*) FILTER (WHERE c.status = 'DECIDED' AND c.resolution = 'APPROVED') AS approved,
       count(*) FILTER (WHERE c.resolution = 'REJECTED')   AS rejected,
       coalesce(sum(cp.amount), 0)                         AS paid_amount
  FROM claim_types m
  LEFT JOIN claims c ON c.claim_type_id = m.claim_type_id
  LEFT JOIN claim_compensations cp ON cp.claim_id = c.claim_id
 GROUP BY m.claim_type_id, m.claim_name;

COMMENT ON VIEW v_active_shipments IS 'Отправления в работе с признаком риска SLA';
COMMENT ON VIEW v_courier_performance IS 'Эффективность курьеров: доставки, успешность, среднее время';
COMMENT ON VIEW v_ar_aging IS 'Дебиторская задолженность по клиентам с разбивкой по срокам';
COMMENT ON VIEW v_claims_quality IS 'Качество доставки: претензии по типам и выплаченные компенсации';

-- ---------------------------------------------------------------------
-- 12.9. Изоляция данных (RLS): клиент видит только свои отправления
-- ---------------------------------------------------------------------
ALTER TABLE shipments ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders    ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS shipments_client_isolation ON shipments;
CREATE POLICY shipments_client_isolation ON shipments
    USING (
        current_setting('app.role', true) = 'admin'
        OR current_setting('app.role', true) = 'operator'
        OR order_id IN (SELECT order_id FROM orders
                         WHERE client_id = nullif(current_setting('app.client_id', true), '')::bigint)
    );

DROP POLICY IF EXISTS orders_client_isolation ON orders;
CREATE POLICY orders_client_isolation ON orders
    USING (
        current_setting('app.role', true) IN ('admin','operator','dispatcher','courier')
        OR client_id = nullif(current_setting('app.client_id', true), '')::bigint
    );

DROP POLICY IF EXISTS invoices_client_isolation ON invoices;
CREATE POLICY invoices_client_isolation ON invoices
    USING (
        current_setting('app.role', true) IN ('admin','operator')
        OR client_id = nullif(current_setting('app.client_id', true), '')::bigint
    );

-- ---------------------------------------------------------------------
-- 12.10. Гранты на новые объекты
-- ---------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'skh_app') THEN
        GRANT SELECT, INSERT, UPDATE ON courier_shifts, gps_points, claim_compensations,
              import_batches, webhook_subscriptions, webhook_deliveries, user_settings,
              object_changelog TO skh_app;
        GRANT SELECT ON v_active_shipments, v_courier_performance, v_ar_aging, v_claims_quality TO skh_app;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'skh_readonly') THEN
        GRANT SELECT ON v_active_shipments, v_courier_performance, v_ar_aging, v_claims_quality TO skh_readonly;
    END IF;
END $$;

-- ---------------------------------------------------------------------
-- 12.11. Аудит новых таблиц (универсальный триггер из 08_triggers.sql)
-- ---------------------------------------------------------------------
DO $$
DECLARE
    t text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'trg_audit_any') THEN
        FOREACH t IN ARRAY ARRAY['courier_shifts','claim_compensations','import_batches','user_settings'] LOOP
            EXECUTE format('DROP TRIGGER IF EXISTS audit_%1$s ON %1$I', t);
            EXECUTE format('CREATE TRIGGER audit_%1$s AFTER INSERT OR UPDATE OR DELETE ON %1$I '
                           'FOR EACH ROW EXECUTE FUNCTION trg_audit_any()', t);
        END LOOP;
    END IF;
END $$;
