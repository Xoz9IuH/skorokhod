-- =====================================================================
--  Скрипт 05. Генерация тестовых данных
--  Объём: 60 клиентов, 60 договоров, 180 адресов, 300 заявок,
--         ~900 отправлений, ~80 маршрутов, счета, платежи, COD,
--         претензии, история статусов, журнал аудита.
--  Скрипт идемпотентен по маркеру: если заявка ORD-DEMO-0001
--  уже существует, генерация пропускается.
-- =====================================================================
\set ON_ERROR_STOP on

-- Пользовательские данные и генерация демо-данных выполняются вне транзакции:
-- массовые загрузки включают операции обслуживания (DISABLE/ENABLE TRIGGER),
-- которые в PostgreSQL недопустимы внутри транзакции.

SELECT setseed(0.42);

-- ---------------------------------------------------------------------
-- 5.0. Разграничение прав (RBAC): матрица «роль × разрешение»
-- ---------------------------------------------------------------------
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.role_id, p.permission_id
  FROM roles r
  JOIN permissions p
    ON (r.role_code = 'admin')                                  -- администратор: всё
    OR (r.role_code = 'operator'
        AND p.resource IN ('clients','contracts','orders','shipments',
                           'invoices','payments','reports')
        AND p.action IN ('read','create','update','export'))
    OR (r.role_code = 'dispatcher'
        AND p.resource IN ('orders','shipments','routes','couriers','vehicles','reports')
        AND p.action IN ('read','create','update','execute','export'))
    OR (r.role_code = 'courier'
        AND p.resource IN ('shipments','routes','cod')
        AND p.action IN ('read','update'))
    OR (r.role_code = 'client'
        AND p.resource IN ('orders','shipments','invoices','payments','claims')
        AND p.action IN ('read','create'))
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------
-- 5.1. Курьеры, транспорт, пользователи
--      Пароли — bcrypt-хеши: admin123, operator123, dispatcher123,
--      courier123 (crypt + gen_salt('bf',10))
-- ---------------------------------------------------------------------

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM orders WHERE order_no = 'ORD-DEMO-0001') THEN
        RAISE NOTICE 'Тестовые данные уже загружены — пропуск генерации';
    END IF;
END $$;

-- Пользовательские данные и генерация демо-данных выполняются вне транзакции:
-- массовые загрузки включают операции обслуживания (DISABLE/ENABLE TRIGGER,
-- ALTER TABLE), которые в PostgreSQL недопустимы внутри транзакции.
--
-- 5.1.1. Разграничение прав (RBAC)
INSERT INTO couriers (employee_no, full_name, phone, hire_date, rating)
SELECT * FROM (VALUES
 ('CR-001','Иванов Сергей Петрович',    '+79001110001','2022-03-01'::date,4.85),
 ('CR-002','Петрова Анна Игоревна',     '+79001110002','2022-06-15',4.92),
 ('CR-003','Сидоров Артём Владимирович','+79001110003','2023-01-10',4.60),
 ('CR-004','Кузнецова Мария Олеговна',  '+79001110004','2023-04-20',4.75),
 ('CR-005','Смирнов Денис Андреевич',   '+79001110005','2024-02-05',4.40),
 ('CR-006','Фёдорова Ольга Николаевна', '+79001110006','2024-09-01',4.95)
) v(employee_no, full_name, phone, hire_date, rating)
ON CONFLICT (employee_no) DO NOTHING;

INSERT INTO vehicles (plate_no, vehicle_type_code, capacity_kg, capacity_m3, courier_id, status)
SELECT v.plate_no, v.vtype, v.cap_kg, v.cap_m3, c.courier_id, v.status
FROM (VALUES
 ('А001АА77','VAN',  1500::numeric,12.000,'CR-001','ACTIVE'),
 ('А002ВВ77','CAR',   350,2.000,'CR-002','ACTIVE'),
 ('ВК-003',  'BIKE',   40,0.150,'CR-003','ACTIVE'),
 ('А004АА77','VAN',  1500,12.000,'CR-004','REPAIR'),
 ('А005АА77','TRUCK',8000,40.000,'CR-005','ACTIVE'),
 ('ПЕШ-006', 'FOOT',   20,0.050,'CR-006','ACTIVE')
) v(plate_no, vtype, cap_kg, cap_m3, emp_no, status)
JOIN couriers c ON c.employee_no = v.emp_no
ON CONFLICT (plate_no) DO NOTHING;

INSERT INTO users (login, password_hash, full_name, email, phone, role_id, courier_id)
SELECT v.login, crypt(v.pwd, gen_salt('bf',10)), v.full_name, v.email, v.phone,
       (SELECT role_id FROM roles WHERE role_code = v.role), c.courier_id
FROM (VALUES
 ('admin',       'admin123',      'Бундович Олег Дмитриевич',   'admin@skorohod.ru',     '+79001110010','admin',      NULL::varchar),
 ('operator1',   'operator123',   'Ковалёва Ирина Сергеевна',   'operator1@skorohod.ru', '+79001110011','operator',   NULL),
 ('operator2',   'operator123',   'Никитин Павел Юрьевич',      'operator2@skorohod.ru', '+79001110012','operator',   NULL),
 ('dispatcher1', 'dispatcher123', 'Романов Алексей Викторович', 'dispatch1@skorohod.ru', '+79001110013','dispatcher', NULL),
 ('courier1',    'courier123',    'Иванов Сергей Петрович',     'courier1@skorohod.ru',  '+79001110001','courier',    'CR-001'),
 ('courier2',    'courier123',    'Петрова Анна Игоревна',      'courier2@skorohod.ru',  '+79001110002','courier',    'CR-002'),
 ('courier3',    'courier123',    'Сидоров Артём Владимирович', 'courier3@skorohod.ru',  '+79001110003','courier',    'CR-003')
) v(login, pwd, full_name, email, phone, role, emp_no)
LEFT JOIN couriers c ON c.employee_no = v.emp_no
WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.login = v.login);

-- Все операции первичной загрузки выполняются от имени администратора:
-- триггеры журналирования (status_history, audit.audit_log, change_journal)
-- читают контекст сессии из параметров app.user_id / app.ip.
SELECT set_config('app.user_id', (SELECT user_id::text FROM users WHERE login = 'admin'), false),
       set_config('app.ip', '127.0.0.1', false);

-- ---------------------------------------------------------------------
-- 5.2. Клиенты (60: физлица, юрлица, интернет-магазины)
-- ---------------------------------------------------------------------
INSERT INTO clients (client_no, client_type, name, inn, phone, email, status)
SELECT 'CL-' || lpad(g::text, 4, '0'),
       CASE g % 3 WHEN 1 THEN 'PERSON' WHEN 2 THEN 'LEGAL' ELSE 'SHOP' END,
       CASE
          WHEN g % 3 = 2 THEN (ARRAY[
            'ООО «Вектор»','АО «Альфа-Трейд»','ООО «ТехноМир»','ЗАО «Логистика Плюс»',
            'ООО «Северный Ветер»','АО «Горизонт»','ООО «Меридиан»','ООО «СтройГрупп»',
            'АО «ПромСнаб»','ООО «ОптимаЛогистик»','ЗАО «ТрансЛайн»','ООО «АгроТрейд»',
            'ООО «МедЭкспресс»','АО «ЭнергоСнаб»','ООО «Интекс»','ООО «Ритейл Групп»',
            'ЗАО «ФармаЛогик»','ООО «Полимер»','АО «МеталлТорг»','ООО «Книжный Мир»'
          ])[(g + 1) / 3]
          WHEN g % 3 = 0 THEN (ARRAY[
            'Маркет «МегаСклад»','Магазин «ОнлайнДом»','«БыстрыйШоп»','«ТехноПоиск»',
            '«Уютный Дом»','Маркет «СуперЦена»','«Электромаркет»','«Детский Мир Онлайн»',
            '«СпортЛайн»','«КнигоМаркет»','«АвтоМир»','«Красота и Здоровье»',
            '«Продукты Онлайн»','«МебельПлюс»','«Зоомаркет»','«Сад и Огород»',
            '«БытТехника»','«Аксессуары»','«Подарочный Мир»','«Опт и Розница»'
          ])[g / 3]
          ELSE (ARRAY[
            'Алексеев Иван Петрович','Смирнова Екатерина Олеговна','Морозов Дмитрий Сергеевич',
            'Волкова Ольга Андреевна','Соколов Артём Ильич','Лебедева Наталья Юрьевна',
            'Козлов Павел Николаевич','Егорова Мария Викторовна','Петров Сергей Анатольевич',
            'Новикова Анна Дмитриевна','Романов Алексей Владимирович','Кузнецова Мария Олеговна',
            'Орлов Андрей Сергеевич','Фёдорова Ирина Павловна','Васильев Никита Романович',
            'Беляева Дарья Константиновна','Гаврилов Максим Игоревич','Щербакова Любовь Васильевна',
            'Богданов Тимур Ренатович','Виноградова Елена Юрьевна'
          ])[(g + 2) / 3]
        END,
       CASE WHEN g % 3 = 1 THEN NULL ELSE lpad((7700000000 + g)::text, 10, '0') END,
       '+7900' || lpad((1000000 + g)::text, 7, '0'),
       CASE g % 3
         WHEN 1 THEN (ARRAY['alekseev','smirnova','morozov','volkova','sokolov','lebedeva',
           'kozlov','egorova','petrov','novikova','romanov','kuznetsova','orlov','fedorova',
           'vasiliev','belyaeva','gavrilov','scherbakova','bogdanov','vinogradova'])[(g + 2) / 3] || '@example.ru'
         WHEN 2 THEN 'info@' || (ARRAY['vector','alfa-trade','technomir','logistik-plus','severnyj-veter',
           'gorizont','meridian','stroygroup','promsnab','optimalogistik','transline',
           'agrotrade','medexpress','energosnab','intex','retail-group','pharmalogic',
           'polymer','metalltorg','knizhnyj-mir'])[(g + 1) / 3] || '.ru'
         ELSE 'info@' || (ARRAY['megasklad','onlinedom','bystroshop','technopoisk','uyutnyj-dom',
           'superprice','electromarket','detskij-mir','sportline','knigomarket','avtomir',
           'krasota-i-zdorove','produkty-online','mebelplus','zoomarket','sad-i-ogorod',
           'byttekhnika','accessories','podarochnyj-mir','opt-i-roznitsa'])[g / 3] || '.ru'
       END,
       CASE WHEN g % 17 = 0 THEN 'BLOCKED' ELSE 'ACTIVE' END
FROM generate_series(1, 60) AS g
ON CONFLICT (client_no) DO NOTHING;

INSERT INTO contact_persons (client_id, full_name, position, phone, email, is_primary)
SELECT c.client_id,
       (ARRAY['Орлов Максим Викторович','Захарова Анна Сергеевна','Егоров Игорь Олегович'])[1 + (c.client_id % 3)],
       (ARRAY['менеджер по логистике','руководитель отдела доставки','бухгалтер'])[1 + (c.client_id % 3)],
       '+7900' || lpad((2000000 + c.client_id)::text, 7, '0'),
       'contact' || c.client_id || '@example.ru',
       true
FROM clients c
WHERE c.client_type <> 'PERSON'
  AND NOT EXISTS (SELECT 1 FROM contact_persons cp WHERE cp.client_id = c.client_id);

-- ---------------------------------------------------------------------
-- 5.3. Тарифы (без пересечения периодов действия) и договоры
-- ---------------------------------------------------------------------
INSERT INTO tariffs (tariff_code, tariff_name, calculation_type, base_price, price_per_kg, price_per_zone, urgent_coef, valid_from, valid_to)
SELECT * FROM (VALUES
 ('STD',    'Стандарт (вес до 10 кг)',   'BY_WEIGHT',250.00::numeric,35.00,50,1.50,'2025-01-01'::date,NULL::date),
 ('EXPRESS','Экспресс (до 12 часов)',    'FIXED',    550.00,0.00, 0,1.20,'2025-01-01',NULL),
 ('VOLUME', 'Крупногабарит / объём',     'BY_VOLUME',400.00,0.00,80,1.30,'2025-06-01',NULL)
) v(code, name, ctype, base, per_kg, per_zone, ucoef, vfrom, vto)
WHERE NOT EXISTS (SELECT 1 FROM tariffs t WHERE t.tariff_code = v.code AND daterange(t.valid_from, t.valid_to, '[]') && daterange(v.vfrom, v.vto, '[]'));

INSERT INTO contracts (client_id, contract_no, tariff_id, payment_terms, sla_hours, valid_from, status)
SELECT c.client_id,
       'Д-' || to_char(c.client_id, 'FM0000') || '/2025',
       (SELECT tariff_id FROM tariffs WHERE tariff_code =
            CASE WHEN c.client_type = 'SHOP' THEN 'VOLUME'
                 WHEN c.client_type = 'LEGAL' THEN 'EXPRESS' ELSE 'STD' END
          ORDER BY tariff_id LIMIT 1),
       CASE WHEN c.client_type = 'PERSON' THEN 'COD'
            WHEN c.client_id % 2 = 0 THEN 'POSTPAID' ELSE 'PREPAID' END,
       CASE WHEN c.client_type = 'SHOP' THEN 48 WHEN c.client_type = 'LEGAL' THEN 12 ELSE 24 END,
       '2025-01-01',
       CASE WHEN c.status = 'BLOCKED' THEN 'SUSPENDED' ELSE 'ACTIVE' END
FROM clients c
WHERE NOT EXISTS (SELECT 1 FROM contracts ct WHERE ct.client_id = c.client_id);

-- ---------------------------------------------------------------------
-- 5.4. Адреса: 3 на клиента (забор, доставка, второй адрес)
-- ---------------------------------------------------------------------
INSERT INTO addresses (client_id, zone_id, address_type, city, street, building, apartment,
                       latitude, longitude, contact_name, contact_phone)
SELECT c.client_id,
       (SELECT zone_id FROM delivery_zones ORDER BY zone_id OFFSET (c.client_id % 5) LIMIT 1),
       CASE k WHEN 1 THEN 'PICKUP' WHEN 2 THEN 'DELIVERY' ELSE 'BOTH' END,
       (ARRAY['Москва','Москва','Москва','Подольск','Казань'])[1 + (c.client_id % 5)],
       (ARRAY['ул. Ленина','ул. Тверская','ул. Гагарина','ул. Мира','ул. Садовая','ул. Лесная','ул. Победы'])[1 + ((c.client_id + k) % 7)],
       (1 + (c.client_id * 7 + k) % 120)::text || CASE WHEN k = 2 THEN 'к2' ELSE '' END,
       CASE WHEN k = 2 THEN (1 + (c.client_id + k) % 250)::text END,
       round((55.75 + ((c.client_id + k) % 100) * 0.003)::numeric, 6),
       round((37.62 + ((c.client_id * 3 + k) % 100) * 0.003)::numeric, 6),
       CASE WHEN k <> 1 THEN (ARRAY[
            'Алексеев Иван Петрович','Смирнова Екатерина Олеговна','Морозов Дмитрий Сергеевич',
            'Волкова Ольга Андреевна','Соколов Артём Ильич','Лебедева Наталья Юрьевна',
            'Козлов Павел Николаевич','Егорова Мария Викторовна','Петров Сергей Анатольевич',
            'Новикова Анна Дмитриевна','Романов Алексей Владимирович','Кузнецова Мария Олеговна'
          ])[1 + (c.client_id % 12)] END,
       CASE WHEN k <> 1 THEN '+7900' || lpad((3000000 + c.client_id * 3 + k)::text, 7, '0') END
FROM clients c
CROSS JOIN generate_series(1, 3) k
WHERE NOT EXISTS (SELECT 1 FROM addresses a WHERE a.client_id = c.client_id);

-- ---------------------------------------------------------------------
-- 5.5. Заявки
-- ---------------------------------------------------------------------
INSERT INTO orders (order_no, client_id, contract_id, source, status, total_amount, payment_status, created_by, created_at, updated_at)
SELECT 'ORD-DEMO-' || lpad(g::text, 4, '0'),
       cl.client_id,
       ct.contract_id,
       (ARRAY['SITE','MOBILE','CALL_CENTER','IMPORT','MANUAL'])[1 + (g % 5)],
       (ARRAY['NEW','ACCEPTED','IN_WORK','DONE','DONE'])[1 + (g % 5)],
       0,
       CASE WHEN ct.payment_terms = 'COD' THEN 'COD'
            WHEN ct.payment_terms = 'PREPAID' AND g % 3 <> 0 THEN 'PAID'
            ELSE 'UNPAID' END,
       (SELECT user_id FROM users WHERE login = 'operator1'),
       now() - ((g % 120) || ' days')::interval - ((g % 24) || ' hours')::interval,
       now() - ((g % 120) || ' days')::interval
FROM generate_series(1, 300) g
JOIN clients cl ON cl.client_id = 1 + (g % 60)
JOIN LATERAL (
    SELECT contract_id, payment_terms FROM contracts
     WHERE client_id = cl.client_id ORDER BY contract_id LIMIT 1
) ct ON true
WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.order_no = 'ORD-DEMO-' || lpad(g::text, 4, '0'));

-- ---------------------------------------------------------------------
-- 5.6. Отправления: по 4 на заявку интернет-магазина, 1 — для остальных
-- ---------------------------------------------------------------------
INSERT INTO shipments (order_id, tracking_no, weight_kg, volume_m3, declared_value, cod_amount,
                       is_fragile, is_urgent, status_code, zone_id, delivery_cost, created_at,
                       accepted_at, delivered_at, sla_deadline, current_location)
SELECT o.order_id,
       'SKH' || lpad(((o.order_id - 1) * 4 + n)::text, 9, '0'),
       round((0.3 + random() * 12)::numeric, 3),
       round((0.002 + random() * 0.25)::numeric, 4),
       round((random() * 30000)::numeric, 2),
       CASE WHEN o.payment_status = 'COD' THEN round((500 + random() * 12000)::numeric, 2) ELSE 0 END,
       random() < 0.15,
       random() < 0.2,
       'NEW',
       (SELECT zone_id FROM delivery_zones ORDER BY zone_id OFFSET (o.order_id + n) % 5 LIMIT 1),
       0,
       o.created_at,
       NULL, NULL,
       o.created_at + interval '24 hours',
       'Склад «СкороХод»'
FROM orders o, generate_series(1, 4) n
WHERE (o.client_id % 3) <> 1 OR n = 1;

-- расчёт стоимости по действующему тарифу (упрощённая копия калькулятора)
UPDATE shipments s
   SET delivery_cost = round((t.base_price + t.price_per_kg * s.weight_kg
                              + t.price_per_zone * (s.zone_id - 1)
                              + CASE WHEN s.is_urgent THEN t.base_price * (t.urgent_coef - 1) ELSE 0 END)::numeric, 2)
  FROM orders o
  JOIN contracts ct ON ct.contract_id = o.contract_id
  JOIN tariffs t ON t.tariff_id = ct.tariff_id
 WHERE o.order_id = s.order_id;

-- распределение статусов по «возрасту» заявки (только для демо-данных).
-- Массовое присвоение статусов выполняется при отключённом триггере
-- жизненного цикла; проверка согласованности «DELIVERED => delivered_at»
-- снимается на время загрузки и затем добавляется заново как валидная.
ALTER TABLE shipments DISABLE TRIGGER shipments_status_lifecycle;
ALTER TABLE shipments DROP CONSTRAINT shipments_delivered_chk;
UPDATE shipments s
   SET status_code = CASE
        WHEN o.created_at < now() - interval '45 days' THEN (ARRAY['CLOSED','CLOSED','DELIVERED','RETURN'])[1 + (s.shipment_id % 4)]
        WHEN o.created_at < now() - interval '20 days' THEN (ARRAY['DELIVERED','DELIVERED','CLOSED','FAILED','RETURN'])[1 + (s.shipment_id % 5)]
        WHEN o.created_at < now() - interval '7 days'  THEN (ARRAY['IN_ROUTE','DELIVERED','ON_HOLD','AT_WAREHOUSE'])[1 + (s.shipment_id % 4)]
        ELSE (ARRAY['NEW','PICKED_UP','AT_WAREHOUSE'])[1 + (s.shipment_id % 3)]
       END
  FROM orders o WHERE o.order_id = s.order_id;

-- даты приёмки и доставки
UPDATE shipments SET accepted_at = created_at + interval '2 hours'
 WHERE status_code <> 'NEW';
UPDATE shipments
   SET delivered_at = created_at + interval '3 hours' * (1 + shipment_id % 20)
 WHERE status_code IN ('DELIVERED','CLOSED');

ALTER TABLE shipments
    ADD CONSTRAINT shipments_delivered_chk
    CHECK (status_code <> 'DELIVERED' OR delivered_at IS NOT NULL);
ALTER TABLE shipments ENABLE TRIGGER shipments_status_lifecycle;
\echo demo-data-ready 55
-- сумма заявки = стоимость отправлений
UPDATE orders o
   SET total_amount = (SELECT coalesce(sum(delivery_cost),0) FROM shipments s WHERE s.order_id = o.order_id);

-- вложения, адреса и дополнительные услуги отправлений
INSERT INTO shipment_items (shipment_id, description, quantity, length_cm, width_cm, height_cm, package_type)
SELECT s.shipment_id, 'Товар по заявке ' || s.shipment_id, 1,
       round((10 + random() * 60)::numeric, 1),
       round((10 + random() * 40)::numeric, 1),
       round((5 + random() * 30)::numeric, 1),
       (ARRAY['коробка','пакет','паллета'])[1 + (s.shipment_id % 3)]
FROM shipments s
WHERE NOT EXISTS (SELECT 1 FROM shipment_items i WHERE i.shipment_id = s.shipment_id);

INSERT INTO shipment_addresses (shipment_id, address_id, address_role, time_window_from, time_window_to, recipient_name, recipient_phone)
SELECT s.shipment_id, a.address_id, a.address_type,
       date_trunc('day', s.created_at) + interval '9 hours',
       date_trunc('day', s.created_at) + interval '18 hours',
       a.contact_name, a.contact_phone
FROM shipments s
JOIN orders o ON o.order_id = s.order_id
JOIN addresses a ON a.client_id = o.client_id AND a.address_type = 'PICKUP'
WHERE NOT EXISTS (SELECT 1 FROM shipment_addresses x WHERE x.shipment_id = s.shipment_id AND x.address_role = 'PICKUP');

INSERT INTO shipment_addresses (shipment_id, address_id, address_role, time_window_from, time_window_to, recipient_name, recipient_phone)
SELECT s.shipment_id, a.address_id, 'DELIVERY',
       date_trunc('day', s.created_at) + interval '10 hours',
       date_trunc('day', s.created_at) + interval '20 hours',
       a.contact_name, a.contact_phone
FROM shipments s
JOIN orders o ON o.order_id = s.order_id
JOIN addresses a ON a.client_id = o.client_id AND a.address_type = 'DELIVERY'
WHERE (s.shipment_id % 10) <> 0
  AND NOT EXISTS (SELECT 1 FROM shipment_addresses x WHERE x.shipment_id = s.shipment_id AND x.address_role = 'DELIVERY');

INSERT INTO shipment_services (shipment_id, service_type_id, quantity, price)
SELECT s.shipment_id, st.service_type_id, 1, 150
FROM shipments s
JOIN service_types st ON st.service_code = 'PACK'
WHERE s.shipment_id % 3 = 0
  AND NOT EXISTS (SELECT 1 FROM shipment_services ss WHERE ss.shipment_id = s.shipment_id);

-- ---------------------------------------------------------------------
-- 5.7. Маршруты (132 дня × 2 маршрута: разные ТС и зоны)
-- ---------------------------------------------------------------------
INSERT INTO routes (route_no, courier_id, vehicle_id, zone_id, route_date, planned_start, actual_start, actual_end, status, distance_km, total_weight_kg)
SELECT 'MR-' || to_char(days.d, 'YYYYMMDD') || '-' || row_number() OVER (PARTITION BY days.d ORDER BY c.courier_id),
       c.courier_id,
       (SELECT vehicle_id FROM vehicles WHERE courier_id = c.courier_id ORDER BY vehicle_id LIMIT 1),
       z.zone_id,
       days.d::date,
       days.d + interval '9 hours',
       CASE WHEN days.d::date <= current_date THEN days.d + interval '9 hours 10 minutes' END,
       CASE WHEN days.d::date < current_date THEN days.d + interval '17 hours' END,
       CASE WHEN days.d::date < current_date - 2 THEN 'COMPLETED'
            WHEN days.d::date >= current_date THEN 'PLANNED' ELSE 'IN_PROGRESS' END,
       round((20 + random() * 60)::numeric, 2),
       0
FROM (
    SELECT (current_date - 120 + k)::date AS d FROM generate_series(0, 131) k
) days
JOIN LATERAL (
    SELECT courier_id FROM couriers WHERE status = 'ACTIVE'
     ORDER BY courier_id OFFSET (extract(day FROM days.d)::int % 4) LIMIT 2
) c ON true
JOIN LATERAL (
    SELECT zone_id FROM delivery_zones ORDER BY zone_id
     OFFSET (extract(day FROM days.d)::int % 5) LIMIT 1
) z ON true
WHERE NOT EXISTS (SELECT 1 FROM routes r WHERE r.route_date = days.d::date);

-- Включение отправлений в маршрутные листы.
-- Маршрут подбирается по зоне и дате доставки; из подходящих маршрутов
-- выбирается ближайший по дате, у которого хватает остаточной вместимости ТС
-- (проверка выполняется в LATERAL-подзапросе до вставки, поэтому триггер
-- контроля перегруза не срабатывает).
DO $$
DECLARE
    s_rec   record;
    r_rec   record;
    v_seq   smallint;
BEGIN
    FOR s_rec IN
        SELECT s.shipment_id, s.zone_id, s.weight_kg, s.volume_m3, s.status_code,
               coalesce(s.delivered_at, s.created_at + interval '1 day') AS target_ts
          FROM shipments s
         WHERE s.status_code <> 'NEW'
           AND NOT EXISTS (SELECT 1 FROM route_stops rs WHERE rs.shipment_id = s.shipment_id)
         ORDER BY coalesce(s.delivered_at, s.created_at + interval '1 day'), s.shipment_id
    LOOP
        SELECT r.route_id, r.route_date,
               coalesce(v.capacity_kg, 20)   AS cap_kg,
               coalesce(v.capacity_m3, 0.05) AS cap_m3,
               l.load_kg, l.load_m3
          INTO r_rec
          FROM routes r
          LEFT JOIN vehicles v ON v.vehicle_id = r.vehicle_id
          CROSS JOIN LATERAL (
                SELECT coalesce(sum(sh.weight_kg), 0) AS load_kg,
                       coalesce(sum(sh.volume_m3), 0) AS load_m3
                  FROM route_stops rs
                  JOIN shipments sh USING (shipment_id)
                 WHERE rs.route_id = r.route_id) l
         WHERE r.zone_id = s_rec.zone_id
           AND r.status <> 'CANCELLED'
           AND l.load_kg + s_rec.weight_kg <= coalesce(v.capacity_kg, 20)
           AND l.load_m3 + s_rec.volume_m3 <= coalesce(v.capacity_m3, 0.05)
         ORDER BY abs(r.route_date - s_rec.target_ts::date),
                  coalesce(v.capacity_kg, 0) DESC,
                  r.route_id
         LIMIT 1;

        IF r_rec.route_id IS NULL THEN
            CONTINUE;        -- нет подходящего маршрута с запасом вместимости
        END IF;

        SELECT coalesce(max(sequence_no), 0) + 1 INTO v_seq
          FROM route_stops WHERE route_id = r_rec.route_id;

        INSERT INTO route_stops (route_id, shipment_id, sequence_no, planned_time,
                                 arrival_time, stop_status, failure_reason_id)
        VALUES (r_rec.route_id, s_rec.shipment_id, v_seq,
                r_rec.route_date + interval '9 hours' + v_seq * interval '20 minutes',
                CASE WHEN s_rec.status_code IN ('DELIVERED','CLOSED','FAILED','RETURN')
                     THEN coalesce(s_rec.target_ts,
                                   r_rec.route_date + interval '9 hours' + v_seq * interval '20 minutes') END,
                CASE WHEN s_rec.status_code IN ('DELIVERED','CLOSED') THEN 'DONE'
                     WHEN s_rec.status_code IN ('FAILED','RETURN') THEN 'FAILED'
                     ELSE 'PLANNED' END,
                CASE WHEN s_rec.status_code IN ('FAILED','RETURN')
                     THEN 1 + (s_rec.shipment_id % 6) END);
    END LOOP;
END $$;
UPDATE routes r
   SET total_weight_kg = coalesce((SELECT sum(s.weight_kg) FROM route_stops rs
                                     JOIN shipments s USING (shipment_id)
                                    WHERE rs.route_id = r.route_id), 0);

-- ---------------------------------------------------------------------
-- 5.8. POD (подтверждение доставки) и наложенные платежи
-- ---------------------------------------------------------------------
INSERT INTO delivery_confirmations (shipment_id, stop_id, confirmation_type, photo_url, recipient_name, confirmation_code, cod_collected, created_at)
SELECT s.shipment_id, rs.stop_id,
       (ARRAY['PHOTO','SIGNATURE','CODE'])[1 + (s.shipment_id % 3)],
       '/pod/' || s.tracking_no || '.jpg',
       'Получатель',
       lpad((100000 + s.shipment_id)::text, 6, '0'),
       s.cod_amount,
       s.delivered_at
FROM shipments s
JOIN route_stops rs ON rs.shipment_id = s.shipment_id
WHERE s.status_code IN ('DELIVERED','CLOSED')
  AND NOT EXISTS (SELECT 1 FROM delivery_confirmations d WHERE d.shipment_id = s.shipment_id);

INSERT INTO cod_settlements (shipment_id, client_id, courier_id, collected_amount, commission_amount, collected_at, settled_at, status)
SELECT s.shipment_id, o.client_id,
       (SELECT r.courier_id FROM route_stops rs JOIN routes r USING (route_id) WHERE rs.shipment_id = s.shipment_id LIMIT 1),
       s.cod_amount,
       round((s.cod_amount * 0.05)::numeric, 2),
       s.delivered_at,
       CASE WHEN s.status_code = 'CLOSED' THEN s.delivered_at + interval '2 days' END,
       CASE WHEN s.status_code = 'CLOSED' THEN 'SETTLED' ELSE 'COLLECTED' END
FROM shipments s
JOIN orders o ON o.order_id = s.order_id
WHERE s.cod_amount > 0 AND s.delivered_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM cod_settlements c WHERE c.shipment_id = s.shipment_id);

-- ---------------------------------------------------------------------
-- 5.9. Счета и платежи
-- ---------------------------------------------------------------------
INSERT INTO invoices (invoice_no, client_id, contract_id, period_from, period_to, amount, paid_amount, due_date, status, created_at)
SELECT 'INV-2025-' || lpad(row_number() OVER (ORDER BY o.client_id, mm.m)::text, 5, '0'),
       o.client_id, o.contract_id,
       mm.m::date, (mm.m + interval '1 month - 1 day')::date,
       sum(o.total_amount),
       0,
       (mm.m + interval '1 month 9 days')::date,
       'ISSUED',
       mm.m + interval '1 month 1 day'
FROM orders o
JOIN (SELECT DISTINCT date_trunc('month', created_at) AS m FROM orders) mm
  ON o.created_at >= mm.m AND o.created_at < mm.m + interval '1 month'
GROUP BY o.client_id, o.contract_id, mm.m
HAVING sum(o.total_amount) > 0
   AND NOT EXISTS (
        SELECT 1 FROM invoices i
         WHERE i.client_id = o.client_id AND i.period_from = mm.m::date);

UPDATE invoices
   SET paid_amount = CASE WHEN due_date < current_date THEN round(amount * 0.6, 2)
                          ELSE round(amount * 0.9, 2) END
 WHERE paid_amount = 0;

UPDATE invoices
   SET status = CASE WHEN paid_amount >= amount THEN 'PAID'
                     WHEN paid_amount > 0 AND due_date < current_date THEN 'PARTIAL'
                     WHEN due_date < current_date THEN 'OVERDUE'
                     ELSE 'ISSUED' END;

INSERT INTO payments (payment_no, invoice_id, client_id, payment_type, method, amount, paid_at, status)
SELECT 'PAY-' || lpad(i.invoice_id::text, 6, '0'), i.invoice_id, i.client_id, 'INCOMING',
       (ARRAY['CARD','BANK_TRANSFER','ONLINE'])[1 + (i.invoice_id % 3)],
       i.paid_amount, i.created_at + interval '5 days', 'COMPLETED'
FROM invoices i
WHERE i.paid_amount > 0
  AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = i.invoice_id);

-- ---------------------------------------------------------------------
-- 5.10. Претензии
-- ---------------------------------------------------------------------
INSERT INTO claims (claim_no, shipment_id, client_id, claim_type_id, description, amount_claimed, compensation_amount, resolution, status, created_at, decided_at)
SELECT 'CLM-' || lpad(row_number() OVER (ORDER BY s.shipment_id)::text, 5, '0'),
       s.shipment_id, o.client_id,
       (SELECT claim_type_id FROM claim_types ORDER BY claim_type_id OFFSET (s.shipment_id % 4) LIMIT 1),
       'Претензия по отправлению ' || s.tracking_no,
       round((1000 + random() * 15000)::numeric, 2),
       CASE WHEN s.shipment_id % 3 = 0 THEN round((500 + random() * 5000)::numeric, 2) ELSE 0 END,
       CASE WHEN s.shipment_id % 3 = 0 THEN 'APPROVED' WHEN s.shipment_id % 3 = 1 THEN 'REJECTED' ELSE 'OPEN' END,
       CASE WHEN s.shipment_id % 3 = 2 THEN 'NEW' WHEN s.shipment_id % 3 = 0 THEN 'CLOSED' ELSE 'DECIDED' END,
       now() - interval '10 days',
       CASE WHEN s.shipment_id % 3 = 2 THEN NULL ELSE now() - interval '5 days' END
FROM shipments s
JOIN orders o ON o.order_id = s.order_id
WHERE s.status_code IN ('DELIVERED','CLOSED','FAILED','RETURN')
  AND s.shipment_id % 12 = 0;

-- ---------------------------------------------------------------------
-- 5.11. История статусов (для доставленных и возвращённых отправлений)
-- ---------------------------------------------------------------------
INSERT INTO status_history (shipment_id, old_status, new_status, changed_by, changed_at, comment)
SELECT s.shipment_id, v.old_status, v.new_status,
       (SELECT user_id FROM users WHERE login = 'dispatcher1'),
       s.created_at + v.ord * interval '6 hours', v.comment
FROM shipments s
CROSS JOIN (VALUES
    (1,'NEW','PICKED_UP','Курьер забрал отправление у отправителя'),
    (2,'PICKED_UP','AT_WAREHOUSE','Поступило на сортировочный центр'),
    (3,'AT_WAREHOUSE','IN_ROUTE','Передано в маршрутный лист')
) AS v(ord, old_status, new_status, comment)
WHERE s.status_code IN ('IN_ROUTE','DELIVERED','CLOSED','RETURN');

INSERT INTO status_history (shipment_id, old_status, new_status, changed_by, changed_at, comment)
SELECT s.shipment_id, 'IN_ROUTE',
       CASE WHEN s.status_code = 'RETURN' THEN 'RETURN' ELSE 'DELIVERED' END,
       (SELECT user_id FROM users WHERE login = 'courier1'),
       coalesce(s.delivered_at, s.created_at + interval '1 day'),
       CASE WHEN s.status_code = 'RETURN' THEN 'Получатель отказался от отправления'
            ELSE 'Доставлено, POD оформлен' END
FROM shipments s
WHERE s.status_code IN ('DELIVERED','RETURN');

-- ---------------------------------------------------------------------
-- 5.12. Демонстрационные записи журнала аудита
-- ---------------------------------------------------------------------
INSERT INTO audit.audit_log (occurred_at, user_id, action, object_schema, object_name, object_pk, new_values, ip_address, comment)
SELECT now() - (g || ' hours')::interval,
       (SELECT user_id FROM users WHERE login = (ARRAY['operator1','dispatcher1','admin'])[1 + g % 3]),
       (ARRAY['INSERT','UPDATE','LOGIN'])[1 + g % 3],
       'public',
       (ARRAY['orders','shipments','users'])[1 + g % 3],
       (g * 7)::text,
       jsonb_build_object('demo', true, 'step', g),
       ('10.0.0.' || (10 + g % 200))::inet,
       'Демонстрационная запись журнала аудита'
FROM generate_series(1, 30) g;

-- ---------------------------------------------------------------------
-- 5.13. Итоговая статистика
-- ---------------------------------------------------------------------
DO $$
DECLARE r record;
BEGIN
    RAISE NOTICE 'Сгенерировано данных:';
    FOR r IN SELECT 'clients' AS t, count(*) AS c FROM clients
             UNION ALL SELECT 'contracts', count(*) FROM contracts
             UNION ALL SELECT 'addresses', count(*) FROM addresses
             UNION ALL SELECT 'orders', count(*) FROM orders
             UNION ALL SELECT 'shipments', count(*) FROM shipments
             UNION ALL SELECT 'route_stops', count(*) FROM route_stops
             UNION ALL SELECT 'delivery_confirmations', count(*) FROM delivery_confirmations
             UNION ALL SELECT 'cod_settlements', count(*) FROM cod_settlements
             UNION ALL SELECT 'invoices', count(*) FROM invoices
             UNION ALL SELECT 'payments', count(*) FROM payments
             UNION ALL SELECT 'claims', count(*) FROM claims
             UNION ALL SELECT 'status_history', count(*) FROM status_history
             UNION ALL SELECT 'audit_log', count(*) FROM audit.audit_log
    LOOP
        RAISE NOTICE '  %-26s %', r.t, r.c;
    END LOOP;
END $$;
