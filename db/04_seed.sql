-- =====================================================================
--  Скрипт 04. Начальные данные справочников (seed)
--  Все INSERT идемпотентны: повторный запуск безопасен.
-- =====================================================================
\set ON_ERROR_STOP on

BEGIN;

-- Статусы отправлений
INSERT INTO shipment_statuses (status_code, status_name, is_final, sort_order, description) VALUES
 ('NEW',          'Новое',               false, 1,  'Заявка принята, отправление ещё не передано службе'),
 ('PICKED_UP',    'Забран у отправителя', false, 2,  'Курьер отметил забор отправления'),
 ('AT_WAREHOUSE', 'На складе',           false, 3,  'Отправление отсортировано на сортировочном центре'),
 ('IN_ROUTE',     'В пути',              false, 4,  'Находится в маршрутном листе курьера'),
 ('DELIVERED',    'Доставлено',          false, 5,  'Есть POD, получатель принял отправление'),
 ('CLOSED',       'Закрыто',             true,  6,  'Начисления и COD сведены, отправление закрыто'),
 ('ON_HOLD',      'Приостановлено',      false, 7,  'Временная приостановка по инициативе клиента'),
 ('RETURN',       'Возврат отправителю', false, 8,  'Оформлен возврат отправителю'),
 ('FAILED',       'Недоставка',          false, 9,  'Доставка не состоялась, требуется решение')
ON CONFLICT (status_code) DO NOTHING;

-- Причины недоставки
INSERT INTO failure_reasons (reason_code, reason_name, next_action) VALUES
 ('NO_ANSWER',    'Получатель не открыл дверь / не отвечает', 'RETRY'),
 ('WRONG_ADDR',   'Неверный адрес',                           'RETURN'),
 ('REFUSED',      'Получатель отказался от отправления',      'RETURN'),
 ('NO_MONEY',     'Недостаточно средств для оплаты COD',      'RETRY'),
 ('ACCESS_DENIED','Нет доступа в здание / на территорию',     'RETRY'),
 ('DAMAGED',      'Повреждение при транспортировке',          'RETURN')
ON CONFLICT (reason_code) DO NOTHING;

-- Единицы измерения
INSERT INTO units (unit_code, unit_name, unit_type) VALUES
 ('KG','килограмм','WEIGHT'), ('M3','кубический метр','VOLUME'),
 ('CM','сантиметр','LENGTH'), ('PCS','штука','COUNT')
ON CONFLICT (unit_code) DO NOTHING;

-- Дополнительные услуги
INSERT INTO service_types (service_code, service_name, unit_code) VALUES
 ('PACK','Упаковка','PCS'),
 ('LIFT','Подъём на этаж','PCS'),
 ('WAIT','Ожидание получателя','PCS'),
 ('RETURN','Возврат отправителю','PCS'),
 ('INSUR','Объявленная ценность','PCS'),
 ('COD','Наложенный платёж','PCS')
ON CONFLICT (service_code) DO NOTHING;

-- Зоны доставки
INSERT INTO delivery_zones (zone_code, zone_name, city, postal_prefix, delivery_days) VALUES
 ('MSK-C','Москва — центр',        'Москва',           '101', 1),
 ('MSK-N','Москва — север',        'Москва',           '125', 1),
 ('MSK-S','Москва — юг',           'Москва',           '115', 1),
 ('MO',   'Московская область',    'Подольск',         '142', 2),
 ('REG',  'Регионы РФ',            'Казань',           '420', 4)
ON CONFLICT (zone_code) DO NOTHING;

-- Типы претензий
INSERT INTO claim_types (claim_code, claim_name, default_term_days) VALUES
 ('LOSS','Утрата отправления', 10),
 ('DAMAGE','Повреждение отправления', 10),
 ('LATE','Просрочка доставки', 5),
 ('BAD_SERVICE','Ненадлежащее качество услуги', 10)
ON CONFLICT (claim_code) DO NOTHING;

-- Виды транспорта
INSERT INTO vehicle_types (vehicle_type_code, vehicle_type_name, capacity_kg, capacity_m3) VALUES
 ('FOOT','Пеший курьер', 20, 0.05),
 ('BIKE','Велокурьер',   40, 0.15),
 ('CAR','Легковой автомобиль', 350, 2.0),
 ('VAN','Фургон', 1500, 12.0),
 ('TRUCK','Грузовик', 8000, 40.0)
ON CONFLICT (vehicle_type_code) DO NOTHING;

-- Роли
INSERT INTO roles (role_code, role_name, is_internal) VALUES
 ('admin',      'Администратор БД',  true),
 ('operator',   'Оператор',          true),
 ('dispatcher', 'Диспетчер-логист',  true),
 ('courier',    'Курьер',            true),
 ('client',     'Клиент',            false)
ON CONFLICT (role_code) DO NOTHING;

-- Разрешения «объект × действие» (используются на неделе 6, задел уже сейчас)
INSERT INTO permissions (resource, action) VALUES
 ('clients','read'),('clients','create'),('clients','update'),('clients','delete'),
 ('contracts','read'),('contracts','create'),('contracts','update'),
 ('tariffs','read'),('tariffs','create'),('tariffs','update'),
 ('orders','read'),('orders','create'),('orders','update'),('orders','delete'),
 ('shipments','read'),('shipments','create'),('shipments','update'),('shipments','delete'),
 ('shipments','export'),
 ('routes','read'),('routes','create'),('routes','update'),('routes','execute'),
 ('couriers','read'),('couriers','create'),('couriers','update'),
 ('vehicles','read'),('vehicles','create'),('vehicles','update'),
 ('invoices','read'),('invoices','create'),('invoices','update'),('invoices','export'),
 ('payments','read'),('payments','create'),('payments','update'),
 ('cod','read'),('cod','create'),('cod','update'),
 ('claims','read'),('claims','create'),('claims','update'),
 ('reports','read'),('reports','export'),
 ('users','read'),('users','create'),('users','update'),('users','delete'),
 ('audit','read'),('backup','execute')
ON CONFLICT (resource, action) DO NOTHING;

COMMIT;
