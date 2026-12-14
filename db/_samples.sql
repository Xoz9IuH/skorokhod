-- Служебный запрос: выборки для приложения Ж (входные и выходные данные)
WITH s1 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT tracking_no, client_name, status_name, sla_state, courier_name,
               created_at::date AS created
          FROM v_shipments_registry
         ORDER BY created_at DESC LIMIT 5) x
), s2 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT tracking_no, client_name, address_from, address_to, recipient_name,
               confirmation_type, cod_amount
          FROM v_shipment_card
         WHERE confirmation_type IS NOT NULL
         ORDER BY tracking_no LIMIT 3) x
), s3 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT tracking_no, status_name, changed_at, comment
          FROM v_tracking
         WHERE tracking_no = (SELECT tracking_no FROM shipments ORDER BY shipment_id LIMIT 1)
         ORDER BY changed_at LIMIT 8) x
), s4 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT route_no, courier_name, plate_no, route_date, stops_cnt,
               load_kg, capacity_kg, load_pct_kg, overloaded
          FROM v_route_load
         WHERE stops_cnt > 0
         ORDER BY route_date DESC LIMIT 5) x
), s5 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT * FROM v_cod_summary LIMIT 5) x
), s6 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT * FROM v_courier_unsettled_cod LIMIT 5) x
), s7 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT client_name, delivered_cnt, on_time_cnt, otif_pct, avg_hours, overdue_cnt
          FROM sp_report_sla(current_date - 30, current_date)
         ORDER BY otif_pct ASC NULLS LAST LIMIT 5) x
), s8 AS (
    SELECT json_agg(x) AS v FROM (
        SELECT * FROM v_client_summary ORDER BY invoiced_amount DESC LIMIT 4) x
)
SELECT json_build_object('registry', s1.v, 'card', s2.v, 'tracking', s3.v,
                         'route_load', s4.v, 'cod', s5.v, 'unsettled', s6.v,
                         'sla', s7.v, 'clients', s8.v)
FROM s1, s2, s3, s4, s5, s6, s7, s8;
