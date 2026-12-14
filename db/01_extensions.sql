-- =====================================================================
--  СкороХод — курьерская служба
--  Скрипт 01. Создание базы данных и расширений
--  СУБД: PostgreSQL 18
--  Кодировка: UTF-8
-- =====================================================================
--  Запуск (из командной строки ОС):
--      psql -U postgres -v ON_ERROR_STOP=1 -f 01_extensions.sql
--  или через main.sql (см. db/README.md)
-- =====================================================================

\set ON_ERROR_STOP on

-- 1. База данных (единая для всей системы; при необходимости
--    имя меняется в переменной ниже)
SELECT 'CREATE DATABASE skorokhod ENCODING ''UTF8'''
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'skorokhod')
\gexec

\connect skorokhod

-- 2. Расширения
-- btree_gist — необходимо для EXCLUDE-ограничения, запрещающего
--            пересечение периодов действия тарифов;
-- pgcrypto   — генерация UUID и хеширование паролей (crypt/bcrypt);
-- unaccent   — нормализация поиска по названиям справочников.
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- 3. Схемы
-- public   — бизнес-данные;
-- audit    — журналы аудита (изолированы от основной модели данных);
-- log      — технические журналы серверной логики.
CREATE SCHEMA IF NOT EXISTS audit;
CREATE SCHEMA IF NOT EXISTS log;

-- 4. Справочник часового пояса: все временные метки храним как timestamptz,
--    отображение выполняется в часовом поясе сервера.
SET timezone = 'Europe/Moscow';

COMMENT ON DATABASE skorokhod IS
  'Информационная система курьерской службы «СкороХод» (учебный проект)';
