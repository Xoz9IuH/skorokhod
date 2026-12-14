-- =====================================================================
--  Скрипт 08. Триггеры: история статусов, журнал изменений, аудит
--  (неделя 4 — загрузка истории статусов; неделя 5 — полный аудит,
--   версионность «до/после» для ключевых объектов)
-- =====================================================================
\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------
-- 8.1. Неявная фиксация истории статусов при прямом UPDATE shipments
--      (если обновление выполнено не через sp_change_shipment_status)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_shipments_history() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status_code IS DISTINCT FROM OLD.status_code THEN
        INSERT INTO status_history (shipment_id, old_status, new_status, changed_by, comment)
        VALUES (NEW.shipment_id, OLD.status_code, NEW.status_code,
                nullif(current_setting('app.user_id', true), '')::bigint,
                'Изменено напрямую (UPDATE)');
    END IF;
    RETURN NEW;
END; $$;

CREATE TRIGGER shipments_history_log
    AFTER UPDATE OF status_code ON shipments
    FOR EACH ROW EXECUTE FUNCTION trg_shipments_history();

-- ---------------------------------------------------------------------
-- 8.2. Универсальная функция аудита изменений
--      Пишет запись в audit.audit_log (кто/что/до/после)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_audit_any() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_pk      text;
    v_user_id bigint;
    v_old     jsonb;
    v_new     jsonb;
BEGIN
    v_user_id := nullif(current_setting('app.user_id', true), '')::bigint;

    IF TG_OP = 'DELETE' THEN v_old := to_jsonb(OLD); ELSE v_new := to_jsonb(NEW); END IF;
    IF TG_OP = 'UPDATE' THEN v_old := to_jsonb(OLD); END IF;

    v_pk := coalesce(v_new->'shipment_id', v_new->'order_id', v_new->'invoice_id',
                     v_new->'claim_id', v_new->'route_id', v_new->'client_id',
                     v_old->'shipment_id', v_old->'order_id', v_old->'invoice_id',
                     v_old->'claim_id', v_old->'route_id', v_old->'client_id')::text;

    INSERT INTO audit.audit_log (user_id, action, object_schema, object_name, object_pk, old_values, new_values, ip_address)
    VALUES (v_user_id, TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME, v_pk,
            v_old, v_new,
            nullif(current_setting('app.ip', true), '')::inet);

    RETURN coalesce(NEW, OLD);
END; $$;

COMMENT ON FUNCTION trg_audit_any IS 'Универсальный аудит INSERT/UPDATE/DELETE для подключения к любой таблице';

-- Подключаем аудит к ключевым объектам
CREATE TRIGGER audit_clients      AFTER INSERT OR UPDATE OR DELETE ON clients      FOR EACH ROW EXECUTE FUNCTION trg_audit_any();
CREATE TRIGGER audit_contracts    AFTER INSERT OR UPDATE OR DELETE ON contracts    FOR EACH ROW EXECUTE FUNCTION trg_audit_any();
CREATE TRIGGER audit_orders       AFTER INSERT OR UPDATE OR DELETE ON orders       FOR EACH ROW EXECUTE FUNCTION trg_audit_any();
CREATE TRIGGER audit_shipments    AFTER INSERT OR UPDATE OR DELETE ON shipments    FOR EACH ROW EXECUTE FUNCTION trg_audit_any();
CREATE TRIGGER audit_invoices     AFTER INSERT OR UPDATE OR DELETE ON invoices     FOR EACH ROW EXECUTE FUNCTION trg_audit_any();
CREATE TRIGGER audit_payments     AFTER INSERT OR UPDATE OR DELETE ON payments     FOR EACH ROW EXECUTE FUNCTION trg_audit_any();
CREATE TRIGGER audit_claims       AFTER INSERT OR UPDATE OR DELETE ON claims       FOR EACH ROW EXECUTE FUNCTION trg_audit_any();
CREATE TRIGGER audit_cod          AFTER INSERT OR UPDATE OR DELETE ON cod_settlements FOR EACH ROW EXECUTE FUNCTION trg_audit_any();
CREATE TRIGGER audit_routes       AFTER INSERT OR UPDATE OR DELETE ON routes       FOR EACH ROW EXECUTE FUNCTION trg_audit_any();

-- ---------------------------------------------------------------------
-- 8.3. Версионность ключевых объектов (таблица audit.change_journal)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_version_any() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_pk text;
BEGIN
    IF TG_OP = 'DELETE' THEN
        v_pk := to_jsonb(OLD)->'shipment_id';
        INSERT INTO audit.change_journal (table_name, record_id, operation, old_row, reason)
        VALUES (TG_TABLE_NAME, v_pk, 'D', to_jsonb(OLD), coalesce(nullif(current_setting('app.reason', true), ''), 'DELETE'));
        RETURN OLD;
    END IF;
    v_pk := to_jsonb(NEW)->'shipment_id';
    INSERT INTO audit.change_journal (table_name, record_id, operation, old_row, new_row, reason)
    VALUES (TG_TABLE_NAME, v_pk, left(TG_OP, 1),
            CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END, to_jsonb(NEW),
            coalesce(nullif(current_setting('app.reason', true), ''), TG_OP));
    RETURN NEW;
END; $$;

CREATE TRIGGER version_shipments AFTER INSERT OR UPDATE OR DELETE ON shipments FOR EACH ROW EXECUTE FUNCTION trg_version_any();

-- ---------------------------------------------------------------------
-- 8.4. Автоматическое обновление updated_at
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END; $$;

CREATE TRIGGER touch_shipments BEFORE UPDATE ON shipments FOR EACH ROW EXECUTE FUNCTION trg_touch_updated_at();
CREATE TRIGGER touch_orders    BEFORE UPDATE ON orders    FOR EACH ROW EXECUTE FUNCTION trg_touch_updated_at();
CREATE TRIGGER touch_users     BEFORE UPDATE ON users     FOR EACH ROW EXECUTE FUNCTION trg_touch_updated_at();

-- ---------------------------------------------------------------------
-- 8.5. Запрет физического удаления финансовых документов
--      (допускается только отмена статусом — регламент)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_forbid_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Физическое удаление из % запрещено. Используйте поле статуса.', TG_TABLE_NAME
        USING ERRCODE = '42501';
END; $$;

CREATE TRIGGER no_delete_invoices BEFORE DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION trg_forbid_delete();
CREATE TRIGGER no_delete_payments BEFORE DELETE ON payments FOR EACH ROW EXECUTE FUNCTION trg_forbid_delete();
CREATE TRIGGER no_delete_cod      BEFORE DELETE ON cod_settlements FOR EACH ROW EXECUTE FUNCTION trg_forbid_delete();

COMMIT;

