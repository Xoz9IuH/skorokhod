-- Служебный запрос: сводка по объектам этапов 5–8
SELECT (SELECT count(*) FROM claims WHERE status = 'CLOSED')      AS decided_claims,
       (SELECT count(*) FROM claim_compensations)                  AS compensations,
       (SELECT count(*) FROM courier_shifts)                        AS shifts_total,
       (SELECT count(*) FROM courier_shifts WHERE status = 'OPEN')  AS shifts_open,
       (SELECT count(*) FROM gps_points)                            AS gps_points,
       (SELECT count(*) FROM import_batches)                        AS imports,
       (SELECT count(*) FROM webhook_subscriptions)                 AS webhooks,
       (SELECT count(*) FROM user_settings)                         AS settings,
       (SELECT count(*) FROM v_active_shipments)                    AS active_shipments,
       (SELECT round(avg(success_pct), 1) FROM v_courier_performance) AS avg_success,
       (SELECT round(sum(debt_amount), 2) FROM v_ar_aging)          AS ar_total,
       (SELECT count(*) FROM v_claims_quality WHERE total_claims > 0) AS claim_types_used;

SELECT m.claim_name,
       count(c.claim_id) AS total_claims,
       count(*) FILTER (WHERE c.resolution = 'APPROVED') AS approved,
       count(*) FILTER (WHERE c.resolution = 'REJECTED') AS rejected,
       coalesce(sum(cp.amount), 0) AS paid_amount
  FROM claim_types m
  LEFT JOIN claims c ON c.claim_type_id = m.claim_type_id
  LEFT JOIN claim_compensations cp ON cp.claim_id = c.claim_id
 GROUP BY m.claim_type_id, m.claim_name
 ORDER BY total_claims DESC;

SELECT b.import_type, b.file_name, b.rows_total, b.rows_loaded, b.rows_failed, b.status
  FROM import_batches b ORDER BY b.batch_id;
