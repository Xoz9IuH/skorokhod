-- Служебный запрос: выборки этапов 5–8 для приложения Ж
WITH s1 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT tracking_no, client_name, status_name, courier_name, sla_state
          FROM v_active_shipments
         WHERE sla_state <> 'OK'
         ORDER BY sla_state
         LIMIT 5) x
), s2 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT courier_name, total_stops, delivered, success_pct, avg_hours, load_kg
          FROM v_courier_performance
         ORDER BY total_stops DESC
         LIMIT 5) x
), s3 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT client_no, client_name, debt_amount, debt_8_30, debt_30_plus, overdue_invoices
          FROM v_ar_aging
         ORDER BY debt_amount DESC
         LIMIT 5) x
), s4 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT claim_name, total_claims, approved, rejected, paid_amount
          FROM v_claims_quality
         ORDER BY total_claims DESC) x
), s5 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT import_type, file_name, rows_total, rows_loaded, rows_failed, status
          FROM import_batches
         ORDER BY batch_id) x
), s6 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT cu.full_name AS courier_name, s.started_at, s.closed_at, s.status
          FROM courier_shifts s
          JOIN couriers cu ON cu.courier_id = s.courier_id
         ORDER BY s.started_at DESC
         LIMIT 5) x
)
SELECT json_build_object('active', s1.v, 'couriers', s2.v, 'ar', s3.v,
                         'claims', s4.v, 'imports', s5.v, 'shifts', s6.v)
FROM s1, s2, s3, s4, s5, s6;
