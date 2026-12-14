-- =====================================================================
--  22_no_warehouse.sql
--  В службе нет складов: заказ идёт строго по маршруту А (клиент) → Б
--  (получатель). Статусы «на складе» и «приостановлено» выводятся из
--  рабочего процесса и не могут быть присвоены новым заказам.
--  Скрипт идемпотентен.
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TABLE shipment_statuses ADD COLUMN IF NOT EXISTS selectable boolean NOT NULL DEFAULT true;
UPDATE shipment_statuses SET selectable = false
 WHERE status_code IN ('AT_WAREHOUSE', 'ON_HOLD');
COMMENT ON COLUMN shipment_statuses.selectable IS
  'Можно ли присвоить статус в текущем процессе А → Б (складских этапов нет)';

CREATE OR REPLACE FUNCTION fn_no_warehouse_guard()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status_code IN ('AT_WAREHOUSE', 'ON_HOLD') THEN
    RAISE EXCEPTION 'Складов нет: заказ идёт по маршруту А → Б без складских этапов'
      USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION fn_no_warehouse_guard IS 'Запрещает складские статусы (AT_WAREHOUSE, ON_HOLD)';

DROP TRIGGER IF EXISTS trg_no_warehouse ON shipments;
CREATE TRIGGER trg_no_warehouse
  BEFORE INSERT OR UPDATE OF status_code ON shipments
  FOR EACH ROW EXECUTE FUNCTION fn_no_warehouse_guard();

\echo '=== 22_no_warehouse.sql применён ==='
