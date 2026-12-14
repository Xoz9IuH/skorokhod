-- =====================================================================
--  СкороХод — скрипт 15. Демонстрационные учётные записи для веб-кабинета.
--  Добавляет клиентского пользователя (ЛК клиента) и при необходимости
--  пользователя-магазин для интеграций. Идемпотентен.
-- =====================================================================
\set ON_ERROR_STOP on

INSERT INTO users (login, password_hash, full_name, email, phone, role_id, client_id, is_active)
SELECT 'client1',
       crypt('client123', gen_salt('bf', 10)),
       'Демонстрационный клиент',
       'client1@example.ru',
       '+79009990001',
       r.role_id,
       (SELECT client_id FROM clients ORDER BY client_id LIMIT 1),
       true
  FROM roles r
 WHERE r.role_code = 'client'
   AND NOT EXISTS (SELECT 1 FROM users WHERE login = 'client1');

INSERT INTO user_settings (user_id)
SELECT u.user_id FROM users u
 WHERE u.login IN ('client1')
   AND NOT EXISTS (SELECT 1 FROM user_settings s WHERE s.user_id = u.user_id);

\echo '=== Демо-пользователи приложения ==='
SELECT u.login, r.role_code, u.client_id
  FROM users u JOIN roles r USING (role_id)
 WHERE u.login IN ('admin','operator1','dispatcher1','courier1','client1')
 ORDER BY u.user_id;
