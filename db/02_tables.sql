-- =====================================================================
--  Скрипт 02. Создание таблиц (логическая модель, 3-я нормальная форма)
--  Порядок создания соответствует зависимостям внешних ключей.
-- =====================================================================
\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------
-- 2.1. Справочники (регистры нормативно-справочной информации)
-- ---------------------------------------------------------------------

-- Статусы отправлений (управляемый справочник, поддержка жизненного цикла)
CREATE TABLE shipment_statuses (
    status_code    varchar(20)  PRIMARY KEY,
    status_name    varchar(60)  NOT NULL,
    is_final       boolean      NOT NULL DEFAULT false,
    sort_order     smallint     NOT NULL DEFAULT 0,
    description    varchar(255)
);
COMMENT ON TABLE shipment_statuses IS 'Справочник статусов отправления (жизненный цикл NEW…CLOSED + ветки)';

-- Причины недоставки / возврата
CREATE TABLE failure_reasons (
    reason_id      integer      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    reason_code    varchar(20)  NOT NULL UNIQUE,
    reason_name    varchar(120) NOT NULL,
    next_action    varchar(20)  NOT NULL CHECK (next_action IN ('RETRY','RETURN','FAIL')),
    active         boolean      NOT NULL DEFAULT true
);
COMMENT ON TABLE failure_reasons IS 'Справочник причин недоставки и следующего действия (повтор / возврат / неуспех)';

-- Типы услуг (дополнительные услуги: упаковка, подъём, ожидание, возврат)
CREATE TABLE service_types (
    service_type_id integer     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    service_code    varchar(20) NOT NULL UNIQUE,
    service_name    varchar(100) NOT NULL,
    unit_code       varchar(10) NOT NULL,
    active          boolean     NOT NULL DEFAULT true
);
COMMENT ON TABLE service_types IS 'Справочник дополнительных услуг';

-- Единицы измерения
CREATE TABLE units (
    unit_code      varchar(10)  PRIMARY KEY,
    unit_name      varchar(40)  NOT NULL,
    unit_type      varchar(20)  NOT NULL CHECK (unit_type IN ('WEIGHT','VOLUME','LENGTH','COUNT'))
);
COMMENT ON TABLE units IS 'Справочник единиц измерения';

-- Зоны доставки
CREATE TABLE delivery_zones (
    zone_id        integer      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    zone_code      varchar(10)  NOT NULL UNIQUE,
    zone_name      varchar(80)  NOT NULL,
    city           varchar(60)  NOT NULL,
    postal_prefix  varchar(6),
    delivery_days  smallint     NOT NULL DEFAULT 1 CHECK (delivery_days BETWEEN 0 AND 30),
    active         boolean      NOT NULL DEFAULT true
);
COMMENT ON TABLE delivery_zones IS 'Зоны доставки (территориальное деление)';

-- Причины претензий
CREATE TABLE claim_types (
    claim_type_id  integer      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    claim_code     varchar(20)  NOT NULL UNIQUE,
    claim_name     varchar(80)  NOT NULL,
    default_term_days smallint  NOT NULL DEFAULT 10 CHECK (default_term_days > 0)
);
COMMENT ON TABLE claim_types IS 'Справочник типов претензий (утрата, повреждение, просрочка)';

-- Виды транспорта
CREATE TABLE vehicle_types (
    vehicle_type_code varchar(20) PRIMARY KEY,
    vehicle_type_name varchar(60) NOT NULL,
    capacity_kg       numeric(10,2) NOT NULL CHECK (capacity_kg > 0),
    capacity_m3       numeric(10,3) NOT NULL CHECK (capacity_m3 > 0)
);
COMMENT ON TABLE vehicle_types IS 'Справочник видов транспорта и типовой вместимости';

-- ---------------------------------------------------------------------
-- 2.2. Пользователи и разграничение доступа (RBAC)
-- ---------------------------------------------------------------------

CREATE TABLE roles (
    role_id        smallint     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    role_code      varchar(20)  NOT NULL UNIQUE,
    role_name      varchar(60)  NOT NULL,
    is_internal    boolean      NOT NULL DEFAULT true
);
COMMENT ON TABLE roles IS 'Роли системы: admin, operator, dispatcher, courier, client';

CREATE TABLE permissions (
    permission_id  integer      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    resource       varchar(40)  NOT NULL,          -- объект: shipment, invoice, route…
    action         varchar(20)  NOT NULL           -- действие: read, create, update, delete, execute
                   CHECK (action IN ('read','create','update','delete','execute','export')),
    UNIQUE (resource, action)
);
COMMENT ON TABLE permissions IS 'Разрешения вида «объект × действие»';

CREATE TABLE role_permissions (
    role_id        smallint     NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
    permission_id  integer      NOT NULL REFERENCES permissions(permission_id) ON DELETE CASCADE,
    PRIMARY KEY (role_id, permission_id)
);
COMMENT ON TABLE role_permissions IS 'Матрица «роль × разрешение» (связь M:M)';

-- Пользователи: сотрудники службы и представители клиентов
CREATE TABLE users (
    user_id        bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    login          varchar(50)  NOT NULL,
    password_hash  varchar(100) NOT NULL,
    full_name      varchar(120) NOT NULL,
    email          varchar(120),
    phone          varchar(20),
    role_id        smallint     NOT NULL REFERENCES roles(role_id),
    courier_id     bigint,                         -- FK добавляется после создания couriers
    client_id      bigint,                         -- FK добавляется после создания clients
    is_active      boolean      NOT NULL DEFAULT true,
    failed_attempts smallint    NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    locked_until   timestamptz,
    created_at     timestamptz  NOT NULL DEFAULT now(),
    updated_at     timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT users_login_format CHECK (login ~ '^[a-zA-Z0-9._-]{4,50}$'),
    CONSTRAINT users_email_format CHECK (email IS NULL OR email ~* '^[^@[:space:]]+@[^@[:space:]]+\.[a-z]{2,}$'),
    CONSTRAINT users_phone_format CHECK (phone IS NULL OR phone ~ '^\+7[0-9]{10}$')
);
CREATE UNIQUE INDEX users_login_uq ON users (lower(login));
COMMENT ON TABLE users IS 'Учётные записи. Пароли хранятся только в виде bcrypt-хеша (crypt, gen_salt(''bf''))';

-- Журнал аудита действий пользователей
CREATE TABLE audit.audit_log (
    audit_id       bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at    timestamptz  NOT NULL DEFAULT now(),
    user_id        bigint       REFERENCES users(user_id),
    session_user_name varchar(100) NOT NULL DEFAULT session_user,
    action         varchar(20)  NOT NULL,          -- INSERT / UPDATE / DELETE / LOGIN / IMPORT…
    object_schema  varchar(40)  NOT NULL,
    object_name    varchar(80)  NOT NULL,
    object_pk      text,
    old_values     jsonb,
    new_values     jsonb,
    ip_address     inet,
    user_agent     varchar(200),
    comment        varchar(255)
);
CREATE INDEX audit_log_object_idx ON audit.audit_log (object_name, object_pk);
CREATE INDEX audit_log_occurred_idx ON audit.audit_log (occurred_at DESC);
COMMENT ON TABLE audit.audit_log IS 'Журнал аудита: кто, когда, что и на каком объекте изменил (до/после)';

-- ---------------------------------------------------------------------
-- 2.3. Клиенты, договоры, адреса
-- ---------------------------------------------------------------------

CREATE TABLE clients (
    client_id      bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    client_no      varchar(20)  NOT NULL UNIQUE,   -- внутренний номер клиента
    client_type    varchar(20)  NOT NULL CHECK (client_type IN ('PERSON','LEGAL','SHOP')),
    name           varchar(150) NOT NULL,
    inn            varchar(12),
    phone          varchar(20),
    email          varchar(120),
    status         varchar(20)  NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','BLOCKED','ARCHIVED')),
    created_at     timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT clients_inn_legal CHECK (client_type = 'PERSON' OR inn ~ '^[0-9]{10}([0-9]{2})?$')
);
CREATE INDEX clients_name_idx ON clients (lower(name));
COMMENT ON TABLE clients IS 'Клиенты: физлица, юрлица, интернет-магазины';

CREATE TABLE contact_persons (
    contact_id     integer      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    client_id      bigint       NOT NULL REFERENCES clients(client_id) ON DELETE CASCADE,
    full_name      varchar(120) NOT NULL,
    position       varchar(80),
    phone          varchar(20)  NOT NULL,
    email          varchar(120),
    is_primary     boolean      NOT NULL DEFAULT false
);
CREATE INDEX contact_persons_client_idx ON contact_persons (client_id);
COMMENT ON TABLE contact_persons IS 'Контактные лица клиента';

-- Тарифные планы (версионность: периоды действия не пересекаются)
CREATE TABLE tariffs (
    tariff_id      integer      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tariff_code    varchar(20)  NOT NULL,
    tariff_name    varchar(100) NOT NULL,
    calculation_type varchar(20) NOT NULL CHECK (calculation_type IN ('BY_WEIGHT','BY_VOLUME','FIXED')),
    base_price     numeric(12,2) NOT NULL CHECK (base_price >= 0),
    price_per_kg   numeric(10,2) NOT NULL DEFAULT 0 CHECK (price_per_kg >= 0),
    price_per_zone integer      NOT NULL DEFAULT 0 CHECK (price_per_zone >= 0),
    urgent_coef    numeric(4,2)  NOT NULL DEFAULT 1.00 CHECK (urgent_coef >= 1),
    valid_from     date         NOT NULL,
    valid_to       date,
    status         varchar(20)  NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
    CONSTRAINT tariffs_period_chk CHECK (valid_to IS NULL OR valid_to >= valid_from),
    CONSTRAINT tariffs_no_overlap EXCLUDE USING gist (
        tariff_code WITH =,
        daterange(valid_from, valid_to, '[]') WITH &&
    )
);
COMMENT ON TABLE tariffs IS 'Тарифные планы с версионностью по датам начала действия; пересечение периодов запрещено';

CREATE TABLE contracts (
    contract_id    bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    client_id      bigint       NOT NULL REFERENCES clients(client_id),
    contract_no    varchar(30)  NOT NULL UNIQUE,
    tariff_id      integer      NOT NULL REFERENCES tariffs(tariff_id),
    payment_terms  varchar(20)  NOT NULL CHECK (payment_terms IN ('PREPAID','POSTPAID','COD')),
    sla_hours      smallint     NOT NULL DEFAULT 24 CHECK (sla_hours BETWEEN 1 AND 240),
    valid_from     date         NOT NULL,
    valid_to       date,
    status         varchar(20)  NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','TERMINATED')),
    signed_at      timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT contracts_period_chk CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX contracts_client_idx ON contracts (client_id);
COMMENT ON TABLE contracts IS 'Договоры клиентов: тариф, условия оплаты, SLA';

-- Адреса (принадлежат клиенту: склад отправителя, адреса получателей интернет-магазина)
CREATE TABLE addresses (
    address_id     bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    client_id      bigint       NOT NULL REFERENCES clients(client_id) ON DELETE CASCADE,
    zone_id        integer      NOT NULL REFERENCES delivery_zones(zone_id),
    address_type   varchar(20)  NOT NULL CHECK (address_type IN ('PICKUP','DELIVERY','BOTH')),
    city           varchar(60)  NOT NULL,
    street         varchar(120) NOT NULL,
    building       varchar(20)  NOT NULL,
    apartment      varchar(20),
    latitude       numeric(9,6) CHECK (latitude BETWEEN -90 AND 90),
    longitude      numeric(9,6) CHECK (longitude BETWEEN -180 AND 180),
    contact_name   varchar(120),
    contact_phone  varchar(20),
    comment        varchar(255)
);
CREATE INDEX addresses_client_idx ON addresses (client_id);
CREATE INDEX addresses_zone_idx ON addresses (zone_id);
COMMENT ON TABLE addresses IS 'Адреса забора и доставки клиента; территориально отнесены к зоне';

-- ---------------------------------------------------------------------
-- 2.4. Курьеры и транспорт
-- ---------------------------------------------------------------------

CREATE TABLE couriers (
    courier_id     bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    employee_no    varchar(20)  NOT NULL UNIQUE,
    full_name      varchar(120) NOT NULL,
    phone          varchar(20)  NOT NULL,
    status         varchar(20)  NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ON_LEAVE','DISMISSED','BLOCKED')),
    hire_date      date         NOT NULL DEFAULT current_date,
    rating         numeric(3,2) NOT NULL DEFAULT 5.00 CHECK (rating BETWEEN 0 AND 5)
);
COMMENT ON TABLE couriers IS 'Курьеры службы доставки';

CREATE TABLE vehicles (
    vehicle_id     bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    plate_no       varchar(12)  NOT NULL UNIQUE,
    vehicle_type_code varchar(20) NOT NULL REFERENCES vehicle_types(vehicle_type_code),
    capacity_kg    numeric(10,2) NOT NULL CHECK (capacity_kg > 0),
    capacity_m3    numeric(10,3) NOT NULL CHECK (capacity_m3 > 0),
    status         varchar(20)  NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REPAIR','DECOMMISSIONED')),
    courier_id     bigint       REFERENCES couriers(courier_id)   -- закрепление ТС за курьером
);
COMMENT ON TABLE vehicles IS 'Транспортные средства и их закрепление за курьерами';

ALTER TABLE users
    ADD CONSTRAINT users_courier_fk FOREIGN KEY (courier_id) REFERENCES couriers(courier_id),
    ADD CONSTRAINT users_client_fk  FOREIGN KEY (client_id)  REFERENCES clients(client_id),
    ADD CONSTRAINT users_internal_has_no_client CHECK (courier_id IS NULL OR client_id IS NULL);
COMMENT ON COLUMN users.password_hash IS 'bcrypt-хеш: crypt(pwd, gen_salt(''bf'', 10))';

-- ---------------------------------------------------------------------
-- 2.5. Заявки и отправления
-- ---------------------------------------------------------------------

CREATE TABLE orders (
    order_id       bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_no       varchar(24)  NOT NULL UNIQUE,
    client_id      bigint       NOT NULL REFERENCES clients(client_id),
    contract_id    bigint       NOT NULL REFERENCES contracts(contract_id),
    source         varchar(20)  NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('SITE','MOBILE','CALL_CENTER','IMPORT','MANUAL')),
    status         varchar(20)  NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','ACCEPTED','IN_WORK','DONE','CANCELLED')),
    total_amount   numeric(12,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
    payment_status varchar(20)  NOT NULL DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID','PARTIAL','PAID','COD')),
    comment        varchar(255),
    created_by     bigint       REFERENCES users(user_id),
    created_at     timestamptz  NOT NULL DEFAULT now(),
    updated_at     timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX orders_client_date_idx ON orders (client_id, created_at DESC);
COMMENT ON TABLE orders IS 'Заявки клиентов на доставку (заголовочная сущность)';

CREATE TABLE shipments (
    shipment_id    bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id       bigint       NOT NULL REFERENCES orders(order_id) ON DELETE CASCADE,
    tracking_no    varchar(20)  NOT NULL UNIQUE,
    item_count     smallint     NOT NULL DEFAULT 1 CHECK (item_count > 0),
    weight_kg      numeric(8,3) NOT NULL CHECK (weight_kg > 0 AND weight_kg <= 500),
    volume_m3      numeric(8,4) NOT NULL CHECK (volume_m3 > 0 AND volume_m3 <= 20),
    declared_value numeric(12,2) NOT NULL DEFAULT 0 CHECK (declared_value >= 0),
    cod_amount     numeric(12,2) NOT NULL DEFAULT 0 CHECK (cod_amount >= 0),
    is_fragile     boolean      NOT NULL DEFAULT false,
    is_urgent      boolean      NOT NULL DEFAULT false,
    status_code    varchar(20)  NOT NULL DEFAULT 'NEW' REFERENCES shipment_statuses(status_code),
    current_location varchar(120),
    zone_id        integer      NOT NULL REFERENCES delivery_zones(zone_id),
    delivery_cost  numeric(12,2) NOT NULL DEFAULT 0 CHECK (delivery_cost >= 0),
    accepted_at    timestamptz,
    delivered_at   timestamptz,
    sla_deadline   timestamptz,
    created_at     timestamptz  NOT NULL DEFAULT now(),
    updated_at     timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT shipments_cod_req CHECK (cod_amount = 0 OR declared_value >= 0)
);
CREATE INDEX shipments_order_idx ON shipments (order_id);
CREATE INDEX shipments_status_idx ON shipments (status_code) INCLUDE (zone_id, created_at);
CREATE INDEX shipments_sla_idx ON shipments (sla_deadline) WHERE status_code NOT IN ('DELIVERED','CLOSED','RETURN');
COMMENT ON TABLE shipments IS 'Отправления: трек-номер, весогабариты, COD, текущий статус';

CREATE TABLE shipment_items (
    item_id        bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shipment_id    bigint       NOT NULL REFERENCES shipments(shipment_id) ON DELETE CASCADE,
    description    varchar(200) NOT NULL,
    quantity       integer      NOT NULL DEFAULT 1 CHECK (quantity > 0),
    length_cm      numeric(6,1) CHECK (length_cm > 0),
    width_cm       numeric(6,1) CHECK (width_cm > 0),
    height_cm      numeric(6,1) CHECK (height_cm > 0),
    package_type   varchar(40),
    CONSTRAINT shipment_items_dims_chk CHECK (
        num_nonnulls(length_cm, width_cm, height_cm) IN (0, 3))
);
CREATE INDEX shipment_items_shipment_idx ON shipment_items (shipment_id);
COMMENT ON TABLE shipment_items IS 'Вложения отправления (габариты, упаковка)';

CREATE TABLE shipment_addresses (
    shipment_address_id bigint  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shipment_id    bigint       NOT NULL REFERENCES shipments(shipment_id) ON DELETE CASCADE,
    address_id     bigint       NOT NULL REFERENCES addresses(address_id),
    address_role   varchar(10)  NOT NULL CHECK (address_role IN ('PICKUP','DELIVERY')),
    time_window_from timestamptz,
    time_window_to   timestamptz,
    recipient_name varchar(120),
    recipient_phone varchar(20),
    CONSTRAINT shipment_addresses_window_chk CHECK (
        time_window_from IS NULL OR time_window_to IS NULL OR time_window_to > time_window_from),
    CONSTRAINT shipment_addresses_unique_role UNIQUE (shipment_id, address_role)
);
COMMENT ON TABLE shipment_addresses IS 'Адреса забора/доставки отправления и временные окна (1:1 по роли)';

CREATE TABLE shipment_services (
    shipment_service_id bigint  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shipment_id    bigint       NOT NULL REFERENCES shipments(shipment_id) ON DELETE CASCADE,
    service_type_id integer     NOT NULL REFERENCES service_types(service_type_id),
    quantity       numeric(8,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
    price          numeric(10,2) NOT NULL CHECK (price >= 0),
    amount         numeric(10,2) GENERATED ALWAYS AS (round(quantity * price, 2)) STORED,
    CONSTRAINT shipment_services_unique UNIQUE (shipment_id, service_type_id)
);
COMMENT ON TABLE shipment_services IS 'Дополнительные услуги в отправлении (связь M:M через ассоциативную таблицу)';

-- ---------------------------------------------------------------------
-- 2.6. Логистика: маршруты, точки маршрута, POD
-- ---------------------------------------------------------------------

CREATE TABLE routes (
    route_id       bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    route_no       varchar(20)  NOT NULL UNIQUE,
    courier_id     bigint       NOT NULL REFERENCES couriers(courier_id),
    vehicle_id     bigint       REFERENCES vehicles(vehicle_id),
    zone_id        integer      NOT NULL REFERENCES delivery_zones(zone_id),
    route_date     date         NOT NULL,
    planned_start  timestamptz  NOT NULL,
    actual_start   timestamptz,
    actual_end     timestamptz,
    status         varchar(20)  NOT NULL DEFAULT 'PLANNED'
                   CHECK (status IN ('PLANNED','IN_PROGRESS','COMPLETED','CANCELLED')),
    distance_km    numeric(8,2) CHECK (distance_km >= 0),
    total_weight_kg numeric(10,3) NOT NULL DEFAULT 0 CHECK (total_weight_kg >= 0),
    CONSTRAINT routes_end_chk CHECK (actual_end IS NULL OR actual_start IS NULL OR actual_end >= actual_start)
);
CREATE INDEX routes_courier_date_idx ON routes (courier_id, route_date);
COMMENT ON TABLE routes IS 'Маршрутные листы курьеров';

CREATE TABLE route_stops (
    stop_id        bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    route_id       bigint       NOT NULL REFERENCES routes(route_id) ON DELETE CASCADE,
    shipment_id    bigint       NOT NULL REFERENCES shipments(shipment_id),
    sequence_no    smallint     NOT NULL CHECK (sequence_no > 0),
    planned_time   timestamptz,
    arrival_time   timestamptz,
    stop_status    varchar(20)  NOT NULL DEFAULT 'PLANNED'
                   CHECK (stop_status IN ('PLANNED','ARRIVED','DONE','FAILED','SKIPPED')),
    failure_reason_id integer   REFERENCES failure_reasons(reason_id),
    CONSTRAINT route_stops_unique_seq UNIQUE (route_id, sequence_no),
    CONSTRAINT route_stops_failure_chk CHECK (stop_status <> 'FAILED' OR failure_reason_id IS NOT NULL)
);
CREATE INDEX route_stops_shipment_idx ON route_stops (shipment_id);
COMMENT ON TABLE route_stops IS 'Точки маршрута (stop-list), порядок и статус';

-- Подтверждение доставки (POD)
CREATE TABLE delivery_confirmations (
    pod_id         bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shipment_id    bigint       NOT NULL REFERENCES shipments(shipment_id),
    stop_id        bigint       NOT NULL REFERENCES route_stops(stop_id),
    confirmation_type varchar(20) NOT NULL CHECK (confirmation_type IN ('PHOTO','SIGNATURE','CODE')),
    photo_url      varchar(300),
    recipient_name varchar(120),
    confirmation_code varchar(12),
    cod_collected  numeric(12,2) NOT NULL DEFAULT 0 CHECK (cod_collected >= 0),
    created_at     timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT delivery_confirmations_unique UNIQUE (shipment_id, stop_id)
);
COMMENT ON TABLE delivery_confirmations IS 'Подтверждение доставки (POD): фото/подпись/код, принятый наложенный платёж';

-- ---------------------------------------------------------------------
-- 2.7. Финансы
-- ---------------------------------------------------------------------

CREATE TABLE invoices (
    invoice_id     bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    invoice_no     varchar(24)  NOT NULL UNIQUE,
    client_id      bigint       NOT NULL REFERENCES clients(client_id),
    contract_id    bigint       NOT NULL REFERENCES contracts(contract_id),
    period_from    date         NOT NULL,
    period_to      date         NOT NULL,
    amount         numeric(14,2) NOT NULL CHECK (amount >= 0),
    paid_amount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
    due_date       date         NOT NULL,
    status         varchar(20)  NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('DRAFT','ISSUED','PARTIAL','PAID','OVERDUE','CANCELLED')),
    created_at     timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT invoices_period_chk CHECK (period_to >= period_from),
    CONSTRAINT invoices_paid_chk CHECK (paid_amount <= amount)
);
CREATE INDEX invoices_client_idx ON invoices (client_id, due_date);
COMMENT ON TABLE invoices IS 'Счета клиентам за период';

CREATE TABLE payments (
    payment_id     bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    payment_no     varchar(24)  NOT NULL UNIQUE,
    invoice_id     bigint       REFERENCES invoices(invoice_id),
    client_id      bigint       NOT NULL REFERENCES clients(client_id),
    payment_type   varchar(20)  NOT NULL CHECK (payment_type IN ('INCOMING','REFUND')),
    method         varchar(20)  NOT NULL CHECK (method IN ('CARD','BANK_TRANSFER','CASH','ONLINE')),
    amount         numeric(14,2) NOT NULL CHECK (amount > 0),
    paid_at        timestamptz  NOT NULL DEFAULT now(),
    status         varchar(20)  NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('PENDING','COMPLETED','REVERSED')),
    external_ref   varchar(60)
);
CREATE INDEX payments_invoice_idx ON payments (invoice_id);
COMMENT ON TABLE payments IS 'Платежи и возвраты по счетам';

CREATE TABLE cod_settlements (
    settlement_id  bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shipment_id    bigint       NOT NULL REFERENCES shipments(shipment_id),
    client_id      bigint       NOT NULL REFERENCES clients(client_id),
    courier_id     bigint       REFERENCES couriers(courier_id),
    collected_amount numeric(12,2) NOT NULL CHECK (collected_amount >= 0),
    commission_amount numeric(12,2) NOT NULL CHECK (commission_amount >= 0),
    settled_amount numeric(12,2) GENERATED ALWAYS AS (collected_amount - commission_amount) STORED,
    collected_at   timestamptz  NOT NULL DEFAULT now(),
    settled_at     timestamptz,
    status         varchar(20)  NOT NULL DEFAULT 'COLLECTED' CHECK (status IN ('COLLECTED','HANDED_OVER','SETTLED','REVERSED')),
    CONSTRAINT cod_settlements_shipment_uq UNIQUE (shipment_id)   -- связь 1:1
);
COMMENT ON TABLE cod_settlements IS 'Наложенные платежи (COD) и их сдача: отправление — платёж (1:1)';

-- ---------------------------------------------------------------------
-- 2.8. Претензии
-- ---------------------------------------------------------------------

CREATE TABLE claims (
    claim_id       bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    claim_no       varchar(24)  NOT NULL UNIQUE,
    shipment_id    bigint       NOT NULL REFERENCES shipments(shipment_id),
    client_id      bigint       NOT NULL REFERENCES clients(client_id),
    claim_type_id  integer      NOT NULL REFERENCES claim_types(claim_type_id),
    description    text         NOT NULL,
    amount_claimed numeric(12,2) NOT NULL DEFAULT 0 CHECK (amount_claimed >= 0),
    compensation_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (compensation_amount >= 0),
    resolution     varchar(30)  NOT NULL DEFAULT 'OPEN' CHECK (resolution IN ('OPEN','APPROVED','REJECTED')),
    status         varchar(20)  NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','INVESTIGATION','DECIDED','CLOSED')),
    created_at     timestamptz  NOT NULL DEFAULT now(),
    decided_at     timestamptz,
    CONSTRAINT claims_decision_chk CHECK (resolution = 'OPEN' OR decided_at IS NOT NULL)
);
CREATE INDEX claims_shipment_idx ON claims (shipment_id);
COMMENT ON TABLE claims IS 'Претензии по отправлениям и решения с компенсацией';

-- ---------------------------------------------------------------------
-- 2.9. Журнал истории статусов отправлений
-- ---------------------------------------------------------------------

CREATE TABLE status_history (
    history_id     bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    shipment_id    bigint       NOT NULL REFERENCES shipments(shipment_id) ON DELETE CASCADE,
    old_status     varchar(20)  REFERENCES shipment_statuses(status_code),
    new_status     varchar(20)  NOT NULL REFERENCES shipment_statuses(status_code),
    changed_by     bigint       REFERENCES users(user_id),
    changed_at     timestamptz  NOT NULL DEFAULT now(),
    comment        varchar(255)
);
CREATE INDEX status_history_shipment_idx ON status_history (shipment_id, changed_at);
COMMENT ON TABLE status_history IS 'История изменения статусов отправлений (жизненный цикл)';

COMMIT;
