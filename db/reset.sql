-- Пересоздание базы данных (использовать только на учебном стенде!)
\connect postgres
DROP DATABASE IF EXISTS skorokhod;
\ir main.sql
