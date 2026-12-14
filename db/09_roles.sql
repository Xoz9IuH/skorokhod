-- =====================================================================
--  Скрипт 09. Роли и права доступа СУБД (задел на неделю 6)
--  На уровне PostgreSQL создаются три технологических пользователя,
--  соответствующие уровням приложения: чтение, запись, администрирование.
--  Пароли в учебном стенде задаются через psql-переменную app_password;
--  в промышленной эксплуатации — из секрет-хранилища.
-- =====================================================================
\set ON_ERROR_STOP on

-- Роль только для чтения (отчётность, BI, аналитика)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'skh_readonly') THEN
        CREATE ROLE skh_readonly LOGIN PASSWORD 'ChangeMe_ReadOnly_2026';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'skh_app') THEN
        CREATE ROLE skh_app LOGIN PASSWORD 'ChangeMe_App_2026';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'skh_admin') THEN
        CREATE ROLE skh_admin LOGIN PASSWORD 'ChangeMe_Admin_2026';
    END IF;
END $$;

GRANT USAGE ON SCHEMA public, audit, log TO skh_readonly, skh_app;
GRANT CONNECT ON DATABASE skorokhod TO skh_readonly, skh_app, skh_admin;

-- Справочники и реестры: чтение для всех
GRANT SELECT ON ALL TABLES IN SCHEMA public TO skh_readonly, skh_app;

-- Прикладная роль: чтение/запись бизнес-таблиц, без удаления финансовых
GRANT INSERT, UPDATE, DELETE ON
    clients, contact_persons, addresses, orders, shipments, shipment_items,
    shipment_addresses, shipment_services, routes, route_stops,
    delivery_confirmations, claims, status_history
TO skh_app;

GRANT INSERT, UPDATE ON invoices, payments, cod_settlements TO skh_app;

-- Пользователи и права изменяет только администратор БД
GRANT SELECT ON users, roles, permissions, role_permissions TO skh_app;
GRANT ALL ON users, roles, permissions, role_permissions TO skh_admin;

-- Вызов процедур
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO skh_app, skh_readonly;

-- Аудит: приложение пишет, администратор читает и чистит
GRANT INSERT ON audit.audit_log, audit.change_journal TO skh_app;
GRANT SELECT ON audit.audit_log, audit.change_journal TO skh_admin;

-- Запрет прямого изменения журнала аудита
REVOKE UPDATE, DELETE ON audit.audit_log FROM skh_app, skh_readonly;

COMMENT ON ROLE skh_readonly IS 'Чтение отчётов и представлений (BI, аналитика)';
COMMENT ON ROLE skh_app     IS 'Прикладной сервер: CRUD по бизнес-объектам и вызов процедур';
COMMENT ON ROLE skh_admin   IS 'Администратор БД: управление пользователями, резервное копирование';
