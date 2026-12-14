-- =====================================================================
--  Скрипт 11. Очистка бизнес-данных (для повторной генерации)
--  Справочники и структура БД сохраняются.
-- =====================================================================
\set ON_ERROR_STOP on
BEGIN;
TRUNCATE audit.audit_log, audit.change_journal RESTART IDENTITY;
TRUNCATE claims, payments, invoices, cod_settlements, delivery_confirmations,
         route_stops, routes, status_history, shipment_services, shipment_addresses,
         shipment_items, shipments, orders, contact_persons, addresses, contracts,
         clients RESTART IDENTITY CASCADE;
DELETE FROM users;
ALTER TABLE users ALTER COLUMN user_id RESTART WITH 1;
DELETE FROM vehicles;
DELETE FROM couriers;
COMMIT;
\echo 'Бизнес-данные очищены.'
