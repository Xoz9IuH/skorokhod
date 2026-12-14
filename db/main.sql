-- =====================================================================
--  main.sql. Точка входа: последовательное выполнение всех скриптов.
--  Запуск:
--      psql -U postgres -d skorokhod -f main.sql
-- =====================================================================
\set ON_ERROR_STOP on
\set QUIET on

\ir 01_extensions.sql
\ir 02_tables.sql
\ir 03_constraints.sql
\ir 04_seed.sql
\ir 06_views.sql
\ir 07_procedures.sql
\ir 08_triggers.sql
\ir 09_roles.sql
\ir 05_test_data.sql
\ir 12_stage2.sql
\ir 13_stage2_data.sql
\ir 15_app_users.sql
\ir 16_offers.sql
\ir 17_runtime_fixes.sql
\ir 18_order_addresses.sql
\ir 19_admin_security.sql
\ir 20_courier_pro.sql
\ir 21_order_economics.sql
\ir 22_no_warehouse.sql
\ir 10_checks.sql

\echo '=== Все скрипты выполнены успешно ==='
\ir 23_db_admin_archive.sql
\ir 24_pii_masking_demo.sql
