-- =====================================================================
--  Скрипт 06. Представления (Views)
--  Представления инкапсулируют типовые выборки для слоя API:
--  реестры, карточки, контрольные запросы и отчётность.
-- =====================================================================
\set ON_ERROR_STOP on

BEGIN;

-- 6.1. Реестр отправлений (карточка для списка и трекинга)
CREATE OR REPLACE VIEW v_shipments_registry AS
SELECT s.shipment_id,
       s.tracking_no,
       o.order_no,
       o.source,
       c.client_no,
       c.name                         AS client_name,
       z.zone_code,
       z.zone_name,
       st.status_name,
       s.status_code,
       s.weight_kg,
       s.volume_m3,
       s.cod_amount,
       s.delivery_cost,
       s.declared_value,
       s.is_fragile,
       s.is_urgent,
       s.created_at,
       s.sla_deadline,
       s.delivered_at,
       CASE
           WHEN s.status_code IN ('DELIVERED','CLOSED') AND s.delivered_at > s.sla_deadline
               THEN 'ПРОСРОЧЕНО'
           WHEN s.status_code IN ('DELIVERED','CLOSED') THEN 'В СРОК'
           WHEN s.status_code IN ('NEW','PICKED_UP','AT_WAREHOUSE','IN_ROUTE') AND now() > s.sla_deadline
               THEN 'РИСК'
           ELSE '—'
       END                            AS sla_state,
       cr.full_name                   AS courier_name,
       rt.route_no,
       rs.sequence_no
FROM shipments s
JOIN orders   o  ON o.order_id = s.order_id
JOIN clients  c  ON c.client_id = o.client_id
JOIN delivery_zones z ON z.zone_id = s.zone_id
JOIN shipment_statuses st ON st.status_code = s.status_code
LEFT JOIN route_stops rs ON rs.shipment_id = s.shipment_id
LEFT JOIN routes rt      ON rt.route_id = rs.route_id
LEFT JOIN couriers cr    ON cr.courier_id = rt.courier_id;

COMMENT ON VIEW v_shipments_registry IS 'Реестр отправлений с признаком соблюдения SLA и назначенным курьером';

-- 6.2. Карточка отправления с адресами и POD
CREATE OR REPLACE VIEW v_shipment_card AS
SELECT s.shipment_id,
       s.tracking_no,
       o.order_no,
       c.name                          AS client_name,
       cs.full_name                    AS contact_name,
       ca.city || ', ул. ' || ca.street || ', д. ' || ca.building ||
           coalesce(', кв. ' || ca.apartment, '')           AS address_from,
       da.city || ', ул. ' || da.street || ', д. ' || da.building ||
           coalesce(', кв. ' || da.apartment, '')           AS address_to,
       sa_from.time_window_from, sa_from.time_window_to,
       sa_to.recipient_name, sa_to.recipient_phone,
       s.weight_kg, s.volume_m3, s.declared_value, s.cod_amount,
       s.status_code, st.status_name,
       pod.confirmation_type, pod.confirmation_code, pod.created_at AS pod_created_at,
       pod.cod_collected
FROM shipments s
JOIN orders o ON o.order_id = s.order_id
JOIN clients c ON c.client_id = o.client_id
JOIN shipment_statuses st ON st.status_code = s.status_code
LEFT JOIN contact_persons cs ON cs.client_id = c.client_id AND cs.is_primary
LEFT JOIN shipment_addresses sa_from ON sa_from.shipment_id = s.shipment_id AND sa_from.address_role = 'PICKUP'
LEFT JOIN addresses ca ON ca.address_id = sa_from.address_id
LEFT JOIN shipment_addresses sa_to ON sa_to.shipment_id = s.shipment_id AND sa_to.address_role = 'DELIVERY'
LEFT JOIN addresses da ON da.address_id = sa_to.address_id
LEFT JOIN delivery_confirmations pod ON pod.shipment_id = s.shipment_id;

COMMENT ON VIEW v_shipment_card IS 'Полная карточка отправления: клиент, адреса, окна, POD';

-- 6.3. Сводка по клиенту (счета, отправления, дебиторка)
CREATE OR REPLACE VIEW v_client_summary AS
SELECT c.client_id,
       c.client_no,
       c.name,
       c.client_type,
       c.status,
       (SELECT count(*) FROM orders o WHERE o.client_id = c.client_id)              AS orders_cnt,
       (SELECT count(*) FROM shipments s JOIN orders o ON o.order_id = s.order_id
         WHERE o.client_id = c.client_id)                                           AS shipments_cnt,
       (SELECT coalesce(sum(i.amount),0) FROM invoices i WHERE i.client_id = c.client_id)        AS invoiced_amount,
       (SELECT coalesce(sum(i.paid_amount),0) FROM invoices i WHERE i.client_id = c.client_id)   AS paid_amount,
       (SELECT coalesce(sum(i.amount - i.paid_amount),0)
          FROM invoices i WHERE i.client_id = c.client_id AND i.status IN ('ISSUED','PARTIAL','OVERDUE')) AS debt_amount,
       (SELECT count(*) FROM claims cl WHERE cl.client_id = c.client_id AND cl.status <> 'CLOSED')       AS open_claims
FROM clients c;

COMMENT ON VIEW v_client_summary IS 'Агрегированная карточка клиента для списка клиентов и отчёта по дебиторке';

-- 6.4. Загрузка маршрутов (контроль вместимости ТС)
CREATE OR REPLACE VIEW v_route_load AS
SELECT r.route_id,
       r.route_no,
       r.route_date,
       cr.full_name                     AS courier_name,
       v.plate_no,
       v.capacity_kg,
       v.capacity_m3,
       count(rs.stop_id)                AS stops_cnt,
       coalesce(sum(s.weight_kg),0)     AS load_kg,
       coalesce(sum(s.volume_m3),0)     AS load_m3,
       CASE WHEN v.capacity_kg IS NULL THEN NULL
            ELSE round(coalesce(sum(s.weight_kg),0) / v.capacity_kg * 100, 1) END AS load_pct_kg,
       CASE WHEN v.capacity_kg IS NULL THEN false
            ELSE coalesce(sum(s.weight_kg),0) > v.capacity_kg
                 OR coalesce(sum(s.volume_m3),0) > v.capacity_m3 END AS overloaded
FROM routes r
JOIN couriers cr ON cr.courier_id = r.courier_id
LEFT JOIN vehicles v ON v.vehicle_id = r.vehicle_id
LEFT JOIN route_stops rs ON rs.route_id = r.route_id
LEFT JOIN shipments s ON s.shipment_id = rs.shipment_id
GROUP BY r.route_id, r.route_no, r.route_date, cr.full_name, v.plate_no, v.capacity_kg, v.capacity_m3, v.status;

COMMENT ON VIEW v_route_load IS 'Контроль загрузки маршрута по весу и объёму относительно вместимости ТС';

-- 6.5. Трекинг по трек-номеру (для клиентского API)
CREATE OR REPLACE VIEW v_tracking AS
SELECT sh.shipment_id,
       sh.history_id AS history_seq,
       s.tracking_no,
       sh.changed_at,
       sh.old_status,
       sh.new_status,
       st.status_name,
       sh.comment
FROM status_history sh
JOIN shipments s ON s.shipment_id = sh.shipment_id
JOIN shipment_statuses st ON st.status_code = sh.new_status;

COMMENT ON VIEW v_tracking IS 'История событий по трек-номеру для клиентского трекинга';

-- 6.6. Взаиморасчёты по COD
CREATE OR REPLACE VIEW v_cod_summary AS
SELECT cs.client_id,
       c.name                                    AS client_name,
       cs.courier_id,
       coalesce(cr.full_name, '—')               AS courier_name,
       count(*)                                  AS settlements_cnt,
       sum(cs.collected_amount)                  AS collected_amount,
       sum(cs.commission_amount)                 AS commission_amount,
       sum(cs.settled_amount)                    AS settled_amount,
       sum(CASE WHEN cs.status <> 'SETTLED' THEN cs.settled_amount ELSE 0 END) AS to_settle_amount
FROM cod_settlements cs
JOIN clients c ON c.client_id = cs.client_id
LEFT JOIN couriers cr ON cr.courier_id = cs.courier_id
GROUP BY cs.client_id, c.name, cs.courier_id, cr.full_name;

COMMENT ON VIEW v_cod_summary IS 'Сводка наложенных платежей по клиентам и курьерам';

-- 6.7. Отчёт SLA (OTIF) — базовая версия, расширяется на неделе 8
CREATE OR REPLACE VIEW v_sla_report AS
SELECT o.client_id,
       c.name AS client_name,
       count(*) FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED'))            AS delivered_cnt,
       count(*) FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED')
                          AND s.delivered_at <= s.sla_deadline)                   AS on_time_cnt,
       count(*) FILTER (WHERE s.status_code IN ('FAILED','RETURN'))               AS failed_cnt,
       round(avg(extract(epoch FROM s.delivered_at - s.accepted_at)) / 3600, 2)  AS avg_delivery_hours
FROM shipments s
JOIN orders o ON o.order_id = s.order_id
JOIN clients c ON c.client_id = o.client_id
GROUP BY o.client_id, c.name;

COMMENT ON VIEW v_sla_report IS 'Базовая сводка соблюдения SLA по клиентам (расширенная аналитика — неделя 8)';

-- 6.8. Представление с проверкой правила «нельзя закрыть смену курьера
--      при несведённом COD» (используется процедурой закрытия маршрута)
CREATE OR REPLACE VIEW v_courier_unsettled_cod AS
SELECT r.route_id,
       r.route_no,
       r.courier_id,
       count(*)                                   AS unsettled_cnt,
       sum(cs.settled_amount)                     AS unsettled_amount
FROM routes r
JOIN route_stops rs ON rs.route_id = r.route_id
JOIN cod_settlements cs ON cs.shipment_id = rs.shipment_id
WHERE cs.status <> 'SETTLED'
GROUP BY r.route_id, r.route_no, r.courier_id;

COMMENT ON VIEW v_courier_unsettled_cod IS 'Маршруты с несведёнными наложенными платежами';

COMMIT;
