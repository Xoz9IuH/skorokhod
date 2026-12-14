'use strict';

const express = require('express');
const pg = require('pg');
const crypto = require('crypto');
const path = require('path');
const registerCourierPro = require('./courier_pro');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

const pool = new pg.Pool({
  host: process.env.PGHOST || 'localhost',
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || 'skorokhod',
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'postgres',
  max: 10,
});

const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.JWT_SECRET || 'skorokhod-dev-secret-2026';
// Время жизни входящего оффера курьеру (секунды). По умолчанию 20 с — как у
// сервисов доставки; для отладки можно поднять через OFFER_TTL_SECONDS.
const OFFER_TTL_SECONDS = Math.max(5, Math.min(600, Number(process.env.OFFER_TTL_SECONDS || 20)));
const ALL_ROLES = ['admin', 'operator', 'dispatcher', 'courier', 'client'];
// Администратор БД следит только за базой: бизнес-реестры заказов и
// отправлений ему недоступны — это работа оператора и диспетчера.
const SHIPMENT_ROLES = ['operator', 'dispatcher', 'courier', 'client'];

// ---------------------------------------------------------------- auth ----
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signToken(user) {
  const payload = b64url(JSON.stringify({
    uid: Number(user.user_id),
    login: user.login,
    role: user.role_code,
    client_id: user.client_id == null ? null : Number(user.client_id),
    courier_id: user.courier_id == null ? null : Number(user.courier_id),
    exp: Date.now() + 12 * 60 * 60 * 1000,
  }));
  const sig = b64url(crypto.createHmac('sha256', SECRET).update(payload).digest());
  return payload + '.' + sig;
}
function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = b64url(crypto.createHmac('sha256', SECRET).update(payload).digest());
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const u = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    if (!u.exp || u.exp < Date.now()) return null;
    return u;
  } catch { return null; }
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const user = verifyToken(token);
  if (!user) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Токен отсутствует или истёк' });
  const finish = () => { req.user = user; req.tokenHash = tokenHash(token); next(); };
  // Отозванная сессия или заблокированный пользователь не должны работать даже с валидным токеном.
  pool.query(`SELECT 1 FROM user_sessions s JOIN users u ON u.user_id = s.user_id
               WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
                 AND u.is_active AND (u.locked_until IS NULL OR u.locked_until < now())`,
    [tokenHash(token)])
    .then((r) => {
      if (r.rows[0]) return finish();
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Сессия завершена или учётная запись заблокирована' });
    })
    .catch((e) => {
      console.error('session check:', e.message);
      return res.status(503).json({ error: 'UNAVAILABLE', message: 'Проверка сессии временно недоступна' });
    });
}
function allow(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      audit(req, 'FORBIDDEN', req.route?.path || req.path, null, null, { reason: 'Недостаточно прав' }).catch(() => {});
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Недостаточно прав для операции' });
    }
    next();
  };
}

// ------------------------------------------------------ security helpers ---
// Мягкая блокировка после серии неудачных входов (защита от подбора пароля).
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

function maskLogin(login) {
  const s = String(login || '');
  if (s.length <= 2) return s;
  return s[0] + '*'.repeat(Math.max(1, s.length - 2)) + s[s.length - 1];
}

function validatePassword(pwd) {
  const p = String(pwd || '');
  if (p.length < 8) return 'Пароль должен содержать не менее 8 символов';
  if (!/[A-Za-zА-Яа-я]/.test(p) || !/\d/.test(p)) return 'Пароль должен содержать буквы и цифры';
  return null;
}

async function ensureSecuritySchema() {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS public.user_sessions (
      session_id     bigserial PRIMARY KEY,
      user_id        bigint NOT NULL REFERENCES public.users(user_id) ON DELETE CASCADE,
      token_hash     char(64) NOT NULL,
      ip_address     inet,
      user_agent     varchar(300),
      created_at     timestamptz NOT NULL DEFAULT now(),
      expires_at     timestamptz NOT NULL,
      revoked_at     timestamptz,
      revoke_reason  varchar(120)
    )`);
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS user_sessions_token_idx ON public.user_sessions (token_hash)');
    await pool.query('CREATE INDEX IF NOT EXISTS user_sessions_user_idx ON public.user_sessions (user_id, created_at DESC)');
    await pool.query('ALTER TABLE public.users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false');
    await pool.query('ALTER TABLE public.users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz');
    await pool.query('ALTER TABLE public.users ADD COLUMN IF NOT EXISTS last_login_at timestamptz');
    await pool.query(`CREATE TABLE IF NOT EXISTS public.backup_log (
      backup_id      bigserial PRIMARY KEY,
      file_name      varchar(200) NOT NULL,
      file_size      bigint,
      created_by     bigint REFERENCES public.users(user_id),
      created_at     timestamptz NOT NULL DEFAULT now(),
      status         varchar(20) NOT NULL DEFAULT 'CREATED',
      note           varchar(300)
    )`);
  } catch (e) {
    console.error('security schema init:', e.message);
  }
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// ------------------------------------------------------------- database ---
async function tx(req, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.user_id', $1, true),
              set_config('app.role', $2, true),
              set_config('app.client_id', $3, true),
              set_config('app.courier_id', $6, true),
              set_config('app.ip', $4, true),
              set_config('app.ua', $5, true)`,
      [
        String(req.user?.uid || ''),
        req.user?.role || 'anonymous',
        req.user?.client_id == null ? '' : String(req.user.client_id),
        req.ip || '',
        String(req.headers['user-agent'] || '').slice(0, 300),
        req.user?.courier_id == null ? '' : String(req.user.courier_id),
      ],
    );
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function audit(req, action, object, pk, values, extra = {}) {
  await pool.query(
    `INSERT INTO audit.audit_log (user_id, session_user_name, action, object_schema, object_name,
                                  object_pk, new_values, ip_address, user_agent, comment)
     VALUES ($1,$2,$3,'api',$4,$5,$6,$7,$8,$9)`,
    [
      req.user?.uid || null,
      req.user?.login || 'anonymous',
      action,
      String(object).replace(/^\//, ''),
      pk == null ? null : String(pk),
      JSON.stringify({ ...values, ...extra }),
      req.ip || null,
      String(req.headers['user-agent'] || '').slice(0, 300),
      extra.reason || null,
    ],
  );
}

// -------------------------------------------------------------- helpers ---
function sqlError(err) {
  const code = err && err.code;
  const msg = err && err.message ? err.message : 'Внутренняя ошибка';
  if (code === '23505') return [409, 'CONFLICT', 'Нарушение уникальности: ' + msg];
  if (code === '23503' || code === '23514' || code === '23502') return [422, 'UNPROCESSABLE', msg];
  if (code === '42501') return [403, 'FORBIDDEN', msg];
  if (code === 'P0002') return [404, 'NOT_FOUND', msg];
  if (code === '22023' || code === 'check_violation' || /check_violation/.test(err?.cause?.code || '')) return [409, 'CONFLICT', msg];
  return [500, 'INTERNAL', msg];
}
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  const [status, error, message] = sqlError(err);
  if (status >= 500) console.error(err);
  res.status(status).json({ error, message });
});

const num = (v, d = null) => (v === undefined || v === '' || v == null ? d : Number(v));

const TRANSPORT_RANK = { FOOT: 1, BIKE: 2, AUTO: 3 };
const TRANSPORT_RADIUS_KM = { FOOT: 2, BIKE: 7, AUTO: 50 };

function haversineKm(a, b) {
  if (!a || !b || a.lat == null || a.lon == null || b.lat == null || b.lon == null) return null;
  const toRad = (v) => v * Math.PI / 180;
  const dLat = toRad(Number(b.lat) - Number(a.lat));
  const dLon = toRad(Number(b.lon) - Number(a.lon));
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(Number(a.lat))) * Math.cos(toRad(Number(b.lat))) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

// ------------------------------------------------------------- registries -
// Каждый реестр: SQL + поля поиска + whitelist сортировки + роль видимости.
const REG = {
  clients: {
    sql: `SELECT client_id, client_no, client_type, name, inn, phone, email, status, created_at
            FROM clients`,
    search: ['name', 'client_no', 'inn', 'phone'], filters: { status: 'status', client_type: 'client_type' },
    sort: ['client_id', 'client_no', 'name', 'status', 'created_at'], roles: ['admin', 'operator'],
  },
  contracts: {
    sql: `SELECT ct.contract_id, ct.contract_no, ct.client_id, cl.name AS client_name,
                 ct.tariff_id, t.tariff_name, ct.payment_terms, ct.sla_hours,
                 ct.valid_from, ct.valid_to, ct.status
            FROM contracts ct JOIN clients cl USING (client_id) LEFT JOIN tariffs t USING (tariff_id)`,
    search: ['ct.contract_no', 'cl.name'], filters: { status: 'ct.status', client_id: 'ct.client_id' },
    sort: ['ct.contract_id', 'ct.contract_no', 'cl.name', 'ct.valid_from', 'ct.status'], roles: ['admin', 'operator'],
  },
  orders: {
    sql: `SELECT o.order_id, o.order_no, o.client_id, cl.name AS client_name, o.source,
                 o.status, o.total_amount, o.payment_status, o.created_at
            FROM orders o JOIN clients cl USING (client_id)`,
    search: ['o.order_no', 'cl.name'], filters: { status: 'o.status', client_id: 'o.client_id' },
    sort: ['o.order_id', 'o.order_no', 'cl.name', 'o.created_at', 'o.total_amount'],
    roles: ['operator', 'dispatcher', 'client'],
    scope: (u) => (u.role === 'client' ? ` AND o.client_id = ${u.client_id}` : ''),
  },
  shipments: {
    sql: `SELECT s.shipment_id, s.tracking_no, s.order_id, o.order_no, o.client_id,
                 cl.name AS client_name, s.status_code, st.status_name, s.weight_kg,
                 s.cod_amount, s.delivery_cost, s.zone_id, z.zone_name, s.sla_deadline,
                 s.current_location, s.delivered_at, s.service_level,
                 (SELECT ap.street FROM shipment_addresses sa JOIN addresses ap ON ap.address_id=sa.address_id
                   WHERE sa.shipment_id=s.shipment_id AND sa.address_role='PICKUP' LIMIT 1) AS from_street,
                 (SELECT ap.building FROM shipment_addresses sa JOIN addresses ap ON ap.address_id=sa.address_id
                   WHERE sa.shipment_id=s.shipment_id AND sa.address_role='PICKUP' LIMIT 1) AS from_building,
                 (SELECT dp.street FROM shipment_addresses sd JOIN addresses dp ON dp.address_id=sd.address_id
                   WHERE sd.shipment_id=s.shipment_id AND sd.address_role='DELIVERY' LIMIT 1) AS to_street,
                 (SELECT dp.building FROM shipment_addresses sd JOIN addresses dp ON dp.address_id=sd.address_id
                   WHERE sd.shipment_id=s.shipment_id AND sd.address_role='DELIVERY' LIMIT 1) AS to_building,
                 (SELECT cu.full_name
                    FROM route_stops rs2 JOIN routes r2 USING (route_id)
                    JOIN couriers cu USING (courier_id)
                   WHERE rs2.shipment_id = s.shipment_id
                   ORDER BY rs2.stop_id DESC LIMIT 1) AS courier_name,
                 CASE WHEN s.sla_deadline < now() AND s.delivered_at IS NULL
                      THEN 'OVERDUE' ELSE 'OK' END AS sla_state
            FROM shipments s
            JOIN orders o USING (order_id) JOIN clients cl USING (client_id)
            LEFT JOIN shipment_statuses st USING (status_code)
            LEFT JOIN delivery_zones z USING (zone_id)`,
    search: ['s.tracking_no', 'o.order_no', 'cl.name'],
    filters: { status_code: 's.status_code', zone_id: 's.zone_id', client_id: 'o.client_id' },
    sort: ['s.shipment_id', 's.tracking_no', 'cl.name', 's.status_code', 's.sla_deadline', 's.created_at'],
    roles: SHIPMENT_ROLES,
    scope: (u) => {
      if (u.role === 'client') return ` AND o.client_id = ${u.client_id}`;
      if (u.role === 'courier') return ` AND EXISTS (SELECT 1 FROM route_stops rs JOIN routes r USING (route_id)
             WHERE rs.shipment_id = s.shipment_id AND r.courier_id = ${u.courier_id})`;
      return '';
    },
  },
  tariffs: {
    sql: `SELECT t.*, t.valid_from, t.valid_to FROM tariffs t`,
    search: ['t.tariff_code', 't.tariff_name'], filters: { status: 't.status' },
    sort: ['t.tariff_id', 't.tariff_code', 't.tariff_name', 't.valid_from'], roles: ['admin', 'operator'],
  },
  zones: {
    sql: `SELECT * FROM delivery_zones`, search: ['zone_code', 'zone_name', 'city'],
    filters: { active: 'active' }, sort: ['zone_id', 'zone_code', 'zone_name', 'city'], roles: ALL_ROLES,
  },
  routes: {
    sql: `SELECT r.route_id, r.route_no, r.courier_id, c.full_name AS courier_name,
                 r.vehicle_id, v.plate_no, r.zone_id, z.zone_name, r.route_date,
                 r.status, r.actual_start, r.actual_end, r.total_weight_kg,
                 (SELECT count(*)::int FROM route_stops rs WHERE rs.route_id = r.route_id) AS stops_total,
                 (SELECT count(*)::int FROM route_stops rs WHERE rs.route_id = r.route_id
                    AND rs.stop_status IN ('PLANNED','ARRIVED')) AS open_stops
            FROM routes r LEFT JOIN couriers c USING (courier_id)
            LEFT JOIN vehicles v USING (vehicle_id) LEFT JOIN delivery_zones z USING (zone_id)`,
    search: ['r.route_no', 'c.full_name'], filters: { status: 'r.status', courier_id: 'r.courier_id' },
    sort: ['r.route_id', 'r.route_no', 'r.route_date', 'r.status'], roles: ['admin', 'dispatcher', 'courier'],
    scope: (u) => (u.role === 'courier' ? ` AND r.courier_id = ${u.courier_id}` : ''),
  },
  couriers: {
    sql: `SELECT c.* FROM couriers c`, search: ['c.full_name', 'c.employee_no', 'c.phone'],
    filters: { status: 'c.status' }, sort: ['c.courier_id', 'c.full_name', 'c.status', 'c.rating'],
    roles: ['admin', 'dispatcher'],
  },
  vehicles: {
    sql: `SELECT v.*, t.vehicle_type_name AS type_name FROM vehicles v LEFT JOIN vehicle_types t USING (vehicle_type_code)`,
    search: ['v.plate_no'], filters: { status: 'v.status' }, sort: ['v.vehicle_id', 'v.plate_no', 'v.capacity_kg'],
    roles: ['admin', 'dispatcher'],
  },
  invoices: {
    sql: `SELECT i.*, cl.name AS client_name FROM invoices i JOIN clients cl USING (client_id)`,
    search: ['i.invoice_no', 'cl.name'], filters: { status: 'i.status', client_id: 'i.client_id' },
    sort: ['i.invoice_id', 'i.invoice_no', 'cl.name', 'i.due_date', 'i.amount'],
    roles: ['admin', 'operator', 'client'],
    scope: (u) => (u.role === 'client' ? ` AND i.client_id = ${u.client_id}` : ''),
  },
  payments: {
    sql: `SELECT p.*, i.invoice_no FROM payments p LEFT JOIN invoices i USING (invoice_id)`,
    search: ['p.payment_no', 'i.invoice_no'], filters: { status: 'p.status' },
    sort: ['p.payment_id', 'p.payment_no', 'p.paid_at', 'p.amount'], roles: ['admin', 'operator'],
  },
  cod: {
    sql: `SELECT c.*, s.tracking_no, cl.name AS client_name FROM cod_settlements c
            JOIN shipments s USING (shipment_id)
            JOIN orders o ON o.order_id = s.order_id
            JOIN clients cl ON cl.client_id = o.client_id`,
    search: ['s.tracking_no', 'cl.name'], filters: { status: 'c.status', courier_id: 'c.courier_id' },
    sort: ['c.settlement_id', 'c.collected_at', 'c.collected_amount'], roles: ['admin', 'operator', 'courier'],
    scope: (u) => (u.role === 'courier' ? ` AND c.courier_id = ${u.courier_id}` : ''),
  },
  claims: {
    sql: `SELECT c.*, s.tracking_no, ct.claim_name FROM claims c
            LEFT JOIN shipments s USING (shipment_id) LEFT JOIN claim_types ct USING (claim_type_id)`,
    search: ['c.claim_no', 's.tracking_no'], filters: { status: 'c.status', claim_type_id: 'c.claim_type_id' },
    sort: ['c.claim_id', 'c.claim_no', 'c.created_at', 'c.amount_claimed', 'c.status'],
    roles: ['admin', 'operator', 'client'],
    scope: (u) => (u.role === 'client' ? ` AND c.client_id = ${u.client_id}` : ''),
  },
  users: {
    sql: `SELECT u.user_id, u.login, u.full_name, u.email, u.phone, u.role_id, r.role_code,
                 r.role_name, u.courier_id, u.client_id, u.is_active, u.failed_attempts,
                 u.locked_until, u.created_at, u.updated_at
            FROM users u JOIN roles r USING (role_id)`,
    search: ['u.login', 'u.full_name', 'u.email'], filters: { role_code: 'r.role_code', is_active: 'u.is_active' },
    sort: ['u.user_id', 'u.login', 'u.full_name', 'u.created_at'], roles: ['admin'],
  },
  addresses: {
    sql: `SELECT a.address_id, a.client_id, cl.name AS client_name, a.address_type, a.city,
                 a.street, a.building, a.apartment, a.contact_name, a.contact_phone,
                 a.latitude::float8 AS lat, a.longitude::float8 AS lon
            FROM addresses a JOIN clients cl USING (client_id)`,
    search: ['a.street', 'a.city', 'a.contact_name'],
    filters: { address_type: 'a.address_type', client_id: 'a.client_id' },
    sort: ['a.address_id', 'a.city', 'a.street'], roles: ['admin', 'operator', 'dispatcher', 'client'],
    scope: (u) => (u.role === 'client' ? ` AND a.client_id = ${u.client_id}` : ''),
  },
  audit: {
    sql: `SELECT a.audit_id, a.occurred_at, a.session_user_name, a.action, a.object_name,
                 a.object_pk, a.ip_address, a.comment, a.is_masked FROM vw_audit_log_masked a`,
    search: ['a.session_user_name', 'a.action', 'a.object_name'],
    filters: { action: 'a.action', object_name: 'a.object_name' },
    sort: ['a.audit_id', 'a.occurred_at', 'a.action'], roles: ['admin'],
  },
  'status-history': {
    sql: `SELECT h.*, u.full_name AS user_name FROM status_history h LEFT JOIN users u ON u.user_id = h.changed_by`,
    search: ['h.tracking_no'], filters: {}, sort: ['h.history_id', 'h.changed_at'], roles: ALL_ROLES,
    scope: (u) => {
      if (u.role === 'client') return ` AND EXISTS (SELECT 1 FROM shipments s JOIN orders o USING (order_id)
        WHERE s.shipment_id = h.shipment_id AND o.client_id = ${u.client_id})`;
      if (u.role === 'courier') return ` AND EXISTS (SELECT 1 FROM route_stops rs JOIN routes r USING (route_id)
        WHERE rs.shipment_id = h.shipment_id AND r.courier_id = ${u.courier_id})`;
      return '';
    },
  },
};

// --------------------------------------------------- offer nearest courier -
// Транспортные ограничения: пешком 2 км, велосипед 7 км, авто 50 км.
// Курьер с более «мощным» транспортом может брать более лёгкие заказы.
function transportRank(mode) {
  return TRANSPORT_RANK[String(mode || 'FOOT').toUpperCase()] || 1;
}
function transportRadius(mode) {
  const r = TRANSPORT_RADIUS_KM[String(mode || 'FOOT').toUpperCase()];
  return r == null ? 2 : r;
}
function requiredTransportRank(required) {
  return TRANSPORT_RANK[String(required || 'FOOT').toUpperCase()] || 1;
}

async function waitingShipments(c) {
  const r = await c.query(`SELECT s.shipment_id, s.courier_type, s.service_level, s.created_at,
          pa.latitude::float8 AS lat, pa.longitude::float8 AS lon
      FROM shipments s
      LEFT JOIN shipment_addresses sa ON sa.shipment_id=s.shipment_id AND sa.address_role='PICKUP'
      LEFT JOIN addresses pa ON pa.address_id=sa.address_id
     WHERE s.status_code='NEW'
       AND NOT EXISTS (SELECT 1 FROM route_stops rs WHERE rs.shipment_id=s.shipment_id)
       AND NOT EXISTS (SELECT 1 FROM courier_offers co
                        WHERE co.shipment_id=s.shipment_id
                          AND co.status='OFFERED' AND co.expires_at > now())
     ORDER BY (s.service_level='EXPRESS') DESC, s.created_at`);
  return r.rows;
}

async function insertOffer(c, shipmentId, courierId, distanceKm) {
  const inserted = await c.query(`INSERT INTO courier_offers (shipment_id,courier_id,distance_km,expires_at)
    VALUES ($1,$2,$3,now()+interval '${OFFER_TTL_SECONDS} seconds') ON CONFLICT DO NOTHING RETURNING offer_id`,
    [shipmentId, courierId, distanceKm == null ? null : Math.round(distanceKm * 100) / 100]);
  return inserted.rows[0] ? { offer_id: Number(inserted.rows[0].offer_id), courier_id: Number(courierId) } : null;
}

async function offerWaitingToCourier(c, courierId) {
  const cur = await c.query(`SELECT c.courier_id, c.transport_mode, c.is_online,
        EXISTS (SELECT 1 FROM courier_shifts s WHERE s.courier_id=c.courier_id AND s.status='OPEN') AS on_shift,
        g.lat::float8 AS lat, g.lon::float8 AS lon
      FROM couriers c
      LEFT JOIN LATERAL (SELECT lat, lon FROM gps_points
        WHERE courier_id=c.courier_id ORDER BY recorded_at DESC LIMIT 1) g ON true
     WHERE c.courier_id=$1`, [courierId]);
  const me = cur.rows[0];
  if (!me || !me.is_online || !me.on_shift) return null;
  const active = await c.query(`SELECT 1 FROM courier_offers
     WHERE courier_id=$1 AND status='OFFERED' AND expires_at > now() LIMIT 1`, [courierId]);
  if (active.rows[0]) return null;
  const ships = await waitingShipments(c);
  const rank = transportRank(me.transport_mode);
  const radius = transportRadius(me.transport_mode);
  const candidates = ships
    .filter((s) => requiredTransportRank(s.courier_type) <= rank)
    .map((s) => ({ ...s, dist: haversineKm(me, s) }))
    .filter((s) => s.dist == null || s.dist <= radius)
    .sort((a, b) => (b.service_level === 'EXPRESS' ? 1 : 0) - (a.service_level === 'EXPRESS' ? 1 : 0)
      || (a.dist == null ? 9999 : a.dist) - (b.dist == null ? 9999 : b.dist));
  if (!candidates.length) return null;
  const best = candidates[0];
  return insertOffer(c, best.shipment_id, courierId, best.dist);
}

async function offerNearestCourier(c, orderId, exclude = null) {
  const ships = await c.query(`SELECT s.shipment_id, s.courier_type, s.service_level,
          pa.latitude::float8 AS lat, pa.longitude::float8 AS lon
      FROM shipments s
      LEFT JOIN shipment_addresses sa ON sa.shipment_id=s.shipment_id AND sa.address_role='PICKUP'
      LEFT JOIN addresses pa ON pa.address_id=sa.address_id
     WHERE s.order_id=$1 AND s.status_code NOT IN ('DELIVERED','CLOSED','RETURN')
     ORDER BY s.shipment_id`, [orderId]);
  const out = [];
  for (const sh of ships.rows) {
    // на одно отправление — одно активное предложение
    const existing = await c.query("SELECT 1 FROM courier_offers WHERE shipment_id=$1 AND status='OFFERED' AND expires_at > now() LIMIT 1", [sh.shipment_id]);
    if (existing.rows[0]) continue;
    const pickup = { lat: sh.lat, lon: sh.lon };
    const couriers = await c.query(`SELECT c.courier_id, c.transport_mode, g.lat::float8 AS lat, g.lon::float8 AS lon,
        (SELECT count(*)::int FROM routes r JOIN route_stops rs USING (route_id)
          WHERE r.courier_id = c.courier_id
            AND r.status IN ('PLANNED','IN_PROGRESS')
            AND rs.stop_status IN ('PLANNED','ARRIVED')) AS open_stops,
        EXISTS (SELECT 1 FROM courier_shifts s
          WHERE s.courier_id = c.courier_id AND s.status='OPEN') AS on_shift
      FROM couriers c
      JOIN users u ON u.courier_id = c.courier_id AND u.is_active
      LEFT JOIN LATERAL (SELECT lat, lon FROM gps_points
        WHERE courier_id=c.courier_id ORDER BY recorded_at DESC LIMIT 1) g ON true
      WHERE c.status='ACTIVE' AND c.is_online
        AND c.courier_id <> coalesce($1::bigint,0)`, [exclude]);
    const need = requiredTransportRank(sh.courier_type);
    const eligible = couriers.rows
      .filter((x) => x.on_shift && transportRank(x.transport_mode) >= need)
      .map((x) => ({ ...x, d: haversineKm(x, pickup) }))
      .filter((x) => x.d == null || x.d <= transportRadius(x.transport_mode));
    if (!eligible.length) continue;
    // сначала свободные курьеры, затем — наименее загруженный и ближайший
    const best = eligible
      .sort((a, b) =>
        (a.open_stops === 0 ? 0 : 1) - (b.open_stops === 0 ? 0 : 1) ||
        a.open_stops - b.open_stops || (a.d == null ? 9999 : a.d) - (b.d == null ? 9999 : b.d))[0];
    const offer = await insertOffer(c, sh.shipment_id, best.courier_id, best.d);
    if (offer) out.push(offer);
  }
  return out;
}

async function closeRouteIfDone(c, routeId) {
  if (!routeId) return;
  await c.query(`UPDATE routes r
       SET status='COMPLETED', actual_end=coalesce(actual_end, now())
     WHERE r.route_id=$1 AND r.status='IN_PROGRESS'
       AND NOT EXISTS (SELECT 1 FROM route_stops rs
                        WHERE rs.route_id=r.route_id AND rs.stop_status IN ('PLANNED','ARRIVED'))`, [routeId]);
}

async function courierOwnsShipment(c, courierId, shipmentId) {
  const r = await c.query(`SELECT 1 FROM route_stops rs JOIN routes r USING (route_id)
     WHERE rs.shipment_id=$1 AND r.courier_id=$2 LIMIT 1`, [shipmentId, courierId]);
  return Boolean(r.rows[0]);
}

async function courierOwnsRoute(c, courierId, routeId) {
  const r = await c.query('SELECT 1 FROM routes WHERE route_id=$1 AND courier_id=$2', [routeId, courierId]);
  return Boolean(r.rows[0]);
}

function forbidden(message = 'Недостаточно прав для операции') {
  return Object.assign(new Error(message), { code: '42501' });
}

// ------------------------------------------------------------- auth api ---
app.post('/api/v1/auth/login', wrap(async (req, res) => {
  const { login, password } = req.body || {};
  const { rows } = await pool.query(
    `SELECT u.user_id, u.login, u.password_hash, u.full_name, u.is_active,
            u.client_id, u.courier_id, u.failed_attempts, u.locked_until,
            u.must_change_password, r.role_code, r.role_name
       FROM users u JOIN roles r USING (role_id) WHERE u.login = $1`, [login],
  );
  const user = rows[0];
  if (!user || !user.is_active) {
    await audit(req, 'LOGIN_FAIL', 'auth', maskLogin(login), null, { reason: 'Неверный логин или пароль' }).catch(() => {});
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Неверный логин или пароль' });
  }
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    const mins = Math.max(1, Math.ceil((new Date(user.locked_until) - Date.now()) / 60000));
    await audit(req, 'LOGIN_BLOCKED', 'auth', user.login, null, { reason: 'Учётная запись заблокирована' }).catch(() => {});
    return res.status(423).json({ error: 'LOCKED', message: `Учётная запись временно заблокирована. Повторите через ${mins} мин.` });
  }
  const ok = await pool.query('SELECT crypt($1, $2) = $2 AS ok', [password || '', user.password_hash]);
  if (!ok.rows[0]?.ok) {
    const attempts = Number(user.failed_attempts || 0) + 1;
    const lock = attempts >= MAX_FAILED;
    await pool.query(`UPDATE users SET failed_attempts = $2,
        locked_until = CASE WHEN $3 THEN now() + ($4 || ' minutes')::interval ELSE locked_until END,
        updated_at = now()
      WHERE user_id = $1`, [user.user_id, attempts, lock, LOCK_MINUTES]);
    await audit(req, 'LOGIN_FAIL', 'auth', user.login, null, { reason: `Неудачных попыток: ${attempts}` }).catch(() => {});
    const message = lock
      ? `Превышено число попыток. Вход заблокирован на ${LOCK_MINUTES} мин.`
      : `Неверный логин или пароль. Осталось попыток: ${Math.max(0, MAX_FAILED - attempts)}`;
    return res.status(lock ? 423 : 401).json({ error: lock ? 'LOCKED' : 'UNAUTHORIZED', message });
  }
  await pool.query(`UPDATE users SET failed_attempts = 0, locked_until = NULL,
      last_login_at = now(), updated_at = now() WHERE user_id = $1`, [user.user_id]);
  const token = signToken(user);
  const exp = new Date(Date.now() + 12 * 60 * 60 * 1000);
  await pool.query(`INSERT INTO user_sessions (user_id, token_hash, ip_address, user_agent, expires_at)
      VALUES ($1,$2,$3,$4,$5)`,
    [user.user_id, tokenHash(token), req.ip || null, String(req.headers['user-agent'] || '').slice(0, 300), exp]);
  await audit(req, 'LOGIN', 'auth', user.login, null, { reason: 'Успешный вход' }).catch(() => {});
  res.json({ token, user: {
    user_id: Number(user.user_id), login: user.login, full_name: user.full_name,
    role: user.role_code, role_name: user.role_name,
    client_id: user.client_id == null ? null : Number(user.client_id),
    courier_id: user.courier_id == null ? null : Number(user.courier_id),
    must_change_password: Boolean(user.must_change_password),
  } });
}));
app.post('/api/v1/auth/logout', auth, wrap(async (req, res) => {
  await pool.query(`UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'logout'
      WHERE token_hash = $1 AND revoked_at IS NULL`, [req.tokenHash]);
  await audit(req, 'LOGOUT', 'auth', req.user.login).catch(() => {});
  res.json({ ok: true });
}));
app.post('/api/v1/auth/password', auth, wrap(async (req, res) => {
  const { current_password, new_password } = req.body || {};
  const err = validatePassword(new_password);
  if (err) return res.status(400).json({ error: 'BAD_REQUEST', message: err });
  const { rows } = await pool.query('SELECT crypt($1, password_hash) = password_hash AS ok FROM users WHERE user_id = $2',
    [current_password || '', req.user.uid]);
  if (!rows[0]?.ok) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Текущий пароль указан неверно' });
  await pool.query(`UPDATE users SET password_hash = crypt($1, gen_salt('bf', 10)),
      must_change_password = false, password_changed_at = now(), updated_at = now()
    WHERE user_id = $2`, [new_password, req.user.uid]);
  await pool.query(`UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'password change'
      WHERE user_id = $1 AND token_hash <> $2 AND revoked_at IS NULL`, [req.user.uid, req.tokenHash]);
  await audit(req, 'PASSWORD_CHANGE', 'users', req.user.uid).catch(() => {});
  res.json({ ok: true });
}));
app.get('/api/v1/auth/me', auth, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.user_id, u.login, u.full_name, u.client_id, u.courier_id,
            r.role_code, r.role_name
       FROM users u JOIN roles r USING (role_id)
      WHERE u.user_id = $1 AND u.is_active`, [req.user.uid]);
  const user = rows[0];
  if (!user) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Пользователь не найден' });
  const must = await pool.query('SELECT must_change_password FROM users WHERE user_id=$1', [req.user.uid])
    .then((r) => Boolean(r.rows[0]?.must_change_password)).catch(() => false);
  res.json({ user: {
    user_id: Number(user.user_id), login: user.login, full_name: user.full_name,
    role: user.role_code, role_name: user.role_name,
    client_id: user.client_id == null ? null : Number(user.client_id),
    courier_id: user.courier_id == null ? null : Number(user.courier_id),
    must_change_password: must,
  } });
}));

// ---------------------------------------------------------- admin: users ---
function adminOnly(req, res, next) {
  if (req.user.role === 'admin') return next();
  audit(req, 'FORBIDDEN', req.route?.path || req.path, null, null, { reason: 'Только администратор БД' }).catch(() => {});
  return res.status(403).json({ error: 'FORBIDDEN', message: 'Операция доступна только администратору БД' });
}

app.get('/api/v1/admin/roles', auth, adminOnly, wrap(async (req, res) => {
  const roles = await tx(req, (c) => c.query(
    `SELECT r.role_id, r.role_code, r.role_name,
            (SELECT count(*)::int FROM users u WHERE u.role_id = r.role_id AND u.is_active) AS users_count,
            (SELECT count(*)::int FROM role_permissions rp WHERE rp.role_id = r.role_id) AS permissions_count
       FROM roles r ORDER BY r.role_id`).then((r) => r.rows));
  res.json({ data: roles });
}));

app.get('/api/v1/admin/permissions', auth, adminOnly, wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query(
    `SELECT p.permission_id, p.resource, p.action,
            array_remove(array_agg(r.role_code ORDER BY r.role_code), NULL) AS roles
       FROM permissions p
       LEFT JOIN role_permissions rp USING (permission_id)
       LEFT JOIN roles r USING (role_id)
      GROUP BY p.permission_id, p.resource, p.action
      ORDER BY p.resource, p.action`).then((r) => r.rows));
  res.json({ data: rows });
}));

app.put('/api/v1/admin/roles/:roleId/permissions', auth, adminOnly, wrap(async (req, res) => {
  const roleId = Number(req.params.roleId);
  const ids = Array.isArray(req.body?.permission_ids) ? req.body.permission_ids.map(Number).filter(Number.isFinite) : null;
  if (!ids) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите permission_ids' });
  const result = await tx(req, async (c) => {
    const role = await c.query('SELECT role_code, role_name FROM roles WHERE role_id=$1', [roleId]);
    if (!role.rows[0]) throw Object.assign(new Error('Роль не найдена'), { code: 'P0002' });
    if (role.rows[0].role_code === 'admin') {
      const must = await c.query(`SELECT p.permission_id FROM permissions p
          WHERE p.resource='users' AND p.action='read'`);
      if (must.rows[0] && !ids.includes(Number(must.rows[0].permission_id))) {
        throw Object.assign(new Error('Нельзя лишить администратора права users:read'), { code: '22023' });
      }
    }
    await c.query('DELETE FROM role_permissions WHERE role_id=$1', [roleId]);
    if (ids.length) {
      await c.query(`INSERT INTO role_permissions (role_id, permission_id)
          SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING`, [roleId, ids]);
    }
    const perms = await c.query(
      `SELECT p.permission_id, p.resource, p.action FROM role_permissions rp
         JOIN permissions p USING (permission_id) WHERE rp.role_id=$1 ORDER BY p.resource, p.action`, [roleId]);
    return { role: role.rows[0], permissions: perms.rows };
  });
  await audit(req, 'UPDATE', 'role_permissions', roleId, result).catch(() => {});
  res.json({ ok: true, ...result });
}));

app.get('/api/v1/admin/users', auth, adminOnly, wrap(async (req, res) => {
  const r = await tx(req, (c) => c.query(
    `SELECT u.user_id, u.login, u.full_name, u.email, u.phone, u.role_id, r.role_code, r.role_name,
            u.courier_id, u.client_id, u.is_active, u.failed_attempts, u.locked_until,
            u.must_change_password, u.last_login_at, u.created_at,
            (SELECT count(*)::int FROM user_sessions s WHERE s.user_id=u.user_id
               AND s.revoked_at IS NULL AND s.expires_at > now()) AS active_sessions
       FROM users u JOIN roles r USING (role_id) ORDER BY u.user_id`).then((x) => x.rows));
  res.json({ data: r });
}));

app.post('/api/v1/admin/users', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body || {};
  const login = String(b.login || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(login)) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Логин: 3–32 символа, латиница, цифры, точка, дефис' });
  }
  const pwdErr = validatePassword(b.password);
  if (pwdErr) return res.status(400).json({ error: 'BAD_REQUEST', message: pwdErr });
  const fullName = String(b.full_name || '').trim();
  if (fullName.length < 3) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите ФИО' });
  const user = await tx(req, async (c) => {
    const role = await c.query('SELECT role_id, role_code FROM roles WHERE role_code=$1', [b.role_code]);
    if (!role.rows[0]) throw Object.assign(new Error('Неизвестная роль'), { code: '22023' });
    if (role.rows[0].role_code === 'courier' && !num(b.courier_id)) {
      throw Object.assign(new Error('Для курьера укажите courier_id'), { code: '22023' });
    }
    if (role.rows[0].role_code === 'client' && !num(b.client_id)) {
      throw Object.assign(new Error('Для клиента укажите client_id'), { code: '22023' });
    }
    const r = await c.query(
      `INSERT INTO users (login, password_hash, full_name, email, phone, role_id, courier_id, client_id,
                          is_active, must_change_password, password_changed_at)
       VALUES ($1, crypt($2, gen_salt('bf', 10)), $3, $4, $5, $6, $7, $8, $9, $10, now())
       RETURNING user_id, login, full_name, email, phone, role_id, courier_id, client_id, is_active`,
      [login, b.password, fullName, b.email || null, b.phone || null, role.rows[0].role_id,
        role.rows[0].role_code === 'courier' ? num(b.courier_id) : null,
        role.rows[0].role_code === 'client' ? num(b.client_id) : null,
        b.is_active === false ? false : true, b.must_change_password !== false]);
    return r.rows[0];
  });
  await audit(req, 'CREATE', 'users', user.user_id, { login, role_code: b.role_code }).catch(() => {});
  res.status(201).json(user);
}));

app.put('/api/v1/admin/users/:id', auth, adminOnly, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const user = await tx(req, async (c) => {
    const cur = await c.query('SELECT u.*, r.role_code FROM users u JOIN roles r USING (role_id) WHERE u.user_id=$1', [id]);
    if (!cur.rows[0]) throw Object.assign(new Error('Пользователь не найден'), { code: 'P0002' });
    if (id === req.user.uid && b.is_active === false) {
      throw Object.assign(new Error('Нельзя заблокировать собственную учётную запись'), { code: '22023' });
    }
    let roleId = cur.rows[0].role_id;
    let roleCode = cur.rows[0].role_code;
    if (b.role_code) {
      const role = await c.query('SELECT role_id, role_code FROM roles WHERE role_code=$1', [b.role_code]);
      if (!role.rows[0]) throw Object.assign(new Error('Неизвестная роль'), { code: '22023' });
      roleId = role.rows[0].role_id; roleCode = role.rows[0].role_code;
    }
    const courierId = roleCode === 'courier' ? num(b.courier_id, cur.rows[0].courier_id) : null;
    const clientId = roleCode === 'client' ? num(b.client_id, cur.rows[0].client_id) : null;
    if (roleCode === 'courier' && !courierId) throw Object.assign(new Error('Для курьера укажите courier_id'), { code: '22023' });
    if (roleCode === 'client' && !clientId) throw Object.assign(new Error('Для клиента укажите client_id'), { code: '22023' });
    const r = await c.query(
      `UPDATE users SET full_name=coalesce($2, full_name), email=$3, phone=$4, role_id=$5,
              courier_id=$6, client_id=$7, is_active=coalesce($8, is_active), updated_at=now()
        WHERE user_id=$1
        RETURNING user_id, login, full_name, email, phone, role_id, courier_id, client_id, is_active`,
      [id, b.full_name ? String(b.full_name).trim() : null, b.email ?? cur.rows[0].email,
        b.phone ?? cur.rows[0].phone, roleId, courierId, clientId,
        typeof b.is_active === 'boolean' ? b.is_active : null]);
    if (b.is_active === false) {
      await c.query(`UPDATE user_sessions SET revoked_at=now(), revoke_reason='blocked'
          WHERE user_id=$1 AND revoked_at IS NULL`, [id]);
    }
    return r.rows[0];
  });
  await audit(req, 'UPDATE', 'users', id, b).catch(() => {});
  res.json(user);
}));

app.post('/api/v1/admin/users/:id/reset-password', auth, adminOnly, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const pwdErr = validatePassword(req.body?.new_password);
  if (pwdErr) return res.status(400).json({ error: 'BAD_REQUEST', message: pwdErr });
  const r = await tx(req, async (c) => {
    const u = await c.query(`UPDATE users SET password_hash = crypt($2, gen_salt('bf', 10)),
          must_change_password = true, password_changed_at = now(), failed_attempts = 0,
          locked_until = NULL, updated_at = now()
        WHERE user_id = $1 RETURNING user_id, login`, [id, req.body.new_password]);
    if (!u.rows[0]) throw Object.assign(new Error('Пользователь не найден'), { code: 'P0002' });
    await c.query(`UPDATE user_sessions SET revoked_at = now(), revoke_reason = 'password reset'
        WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
    return u.rows[0];
  });
  await audit(req, 'PASSWORD_RESET', 'users', id).catch(() => {});
  res.json({ ok: true, login: r.login });
}));

app.post('/api/v1/admin/users/:id/unlock', auth, adminOnly, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const r = await tx(req, (c) => c.query(
    `UPDATE users SET failed_attempts=0, locked_until=NULL, updated_at=now()
      WHERE user_id=$1 RETURNING user_id, login`, [id]));
  if (!r.rows[0]) return res.status(404).json({ error: 'NOT_FOUND', message: 'Пользователь не найден' });
  await audit(req, 'UNLOCK', 'users', id).catch(() => {});
  res.json({ ok: true });
}));

app.get('/api/v1/admin/sessions', auth, adminOnly, wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query(
    `SELECT s.session_id, s.user_id, u.login, u.full_name, s.ip_address, s.user_agent,
            s.created_at, s.expires_at, s.revoked_at, s.revoke_reason
       FROM user_sessions s JOIN users u USING (user_id)
      ORDER BY s.created_at DESC LIMIT 300`).then((r) => r.rows));
  res.json({ data: rows });
}));

app.post('/api/v1/admin/sessions/:id/revoke', auth, adminOnly, wrap(async (req, res) => {
  const r = await tx(req, (c) => c.query(
    `UPDATE user_sessions SET revoked_at=now(), revoke_reason='admin'
      WHERE session_id=$1 AND revoked_at IS NULL RETURNING session_id`, [req.params.id]));
  if (!r.rows[0]) return res.status(404).json({ error: 'NOT_FOUND', message: 'Сессия не найдена или уже завершена' });
  await audit(req, 'SESSION_REVOKE', 'user_sessions', req.params.id).catch(() => {});
  res.json({ ok: true });
}));

// --------------------------------------------------- admin: backup/restore ---
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(__dirname, '..', '..', 'backups');
const PG_BIN = process.env.PG_BIN_DIR || '';
const PG_LIB = process.env.PG_LIB_DIR || '';

function pgTool(name) {
  if (PG_BIN) return path.join(PG_BIN, name);
  // Локальная разработка на Windows: утилиты PostgreSQL не в PATH.
  const winCandidates = ['C:\\Program Files\\PostgreSQL\\18\\bin', 'C:\\Program Files\\PostgreSQL\\17\\bin',
    'C:\\Program Files\\PostgreSQL\\16\\bin'];
  const fs = require('fs');
  for (const dir of winCandidates) {
    if (fs.existsSync(path.join(dir, name + '.exe'))) return path.join(dir, name + '.exe');
  }
  return name;
}

// Портативный PostgreSQL требует LD_LIBRARY_PATH; супервайзер его не задаёт.
function pgEnv() {
  const env = { ...process.env };
  if (PG_LIB) env.LD_LIBRARY_PATH = PG_LIB + (env.LD_LIBRARY_PATH ? ':' + env.LD_LIBRARY_PATH : '');
  return env;
}

app.get('/api/v1/admin/backups', auth, adminOnly, wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query(
    `SELECT b.backup_id, b.file_name, b.file_size, b.created_at, b.status, b.note,
            u.login AS created_by
       FROM backup_log b LEFT JOIN users u ON u.user_id = b.created_by
      ORDER BY b.created_at DESC LIMIT 100`).then((r) => r.rows));
  res.json({ data: rows, dir: BACKUP_DIR });
}));

app.post('/api/v1/admin/backups', auth, adminOnly, wrap(async (req, res) => {
  const fs = require('fs/promises');
  await fs.mkdir(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const fileName = `skorokhod_${stamp}.dump`;
  const target = path.join(BACKUP_DIR, fileName);
  const { spawn } = require('child_process');
  const args = ['-h', process.env.PGHOST || 'localhost', '-p', String(process.env.PGPORT || 5432),
    '-U', process.env.PGUSER || 'postgres', '-d', process.env.PGDATABASE || 'skorokhod',
    '-Fc', '-f', target];
  const out = await new Promise((resolve) => {
    const child = spawn(pgTool('pg_dump'), args, { env: pgEnv() });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    child.on('error', (e) => resolve({ code: -1, log: e.message }));
    child.on('close', (code) => resolve({ code, log }));
  });
  let size = null;
  try { size = (await fs.stat(target)).size; } catch { /* файл не создан */ }
  const status = out.code === 0 ? 'CREATED' : 'FAILED';
  const r = await tx(req, (c) => c.query(
    `INSERT INTO backup_log (file_name, file_size, created_by, status, note)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [fileName, size, req.user.uid, status, String(out.log || '').slice(-300)]));
  await audit(req, 'BACKUP', 'backup_log', r.rows[0].backup_id, { fileName, status }).catch(() => {});
  if (out.code !== 0) {
    return res.status(500).json({ error: 'BACKUP_FAILED', message: 'pg_dump завершился с ошибкой', log: String(out.log).slice(-600) });
  }
  res.status(201).json(r.rows[0]);
}));

// ---------------------------------------------------- восстановление базы ---
// Восстановление из резервной копии (pg_restore). Перед восстановлением:
//   1) снимается страховочная копия текущего состояния;
//   2) копия проверяется чтением оглавления (pg_restore --list);
//   3) идёт восстановление с --clean --if-exists --no-owner;
//   4) пересоздаются таблицы, которые приложение создаёт автоматически
//      (сессии, журнал копий), иначе после отката вход в систему сломается;
//   5) база проверяется (наличие таблиц и пользователей), результат пишется
//      в журнал копий и в журнал аудита.
// Восстановление идёт в фоне, чтобы запрос не обрывался по таймауту шлюза.
const restoreState = { running: false, started_at: null, file_name: null, log: '', result: null };

function runPg(tool, args, onData) {
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const child = spawn(pgTool(tool), args, { env: pgEnv() });
    let log = '';
    const push = (d) => { log += d; if (onData) onData(String(d)); };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (e) => resolve({ code: -1, log: e.message }));
    child.on('close', (code) => resolve({ code, log }));
  });
}

const pgConnArgs = () => ['-h', process.env.PGHOST || 'localhost', '-p', String(process.env.PGPORT || 5432),
  '-U', process.env.PGUSER || 'postgres', '-d', process.env.PGDATABASE || 'skorokhod'];

// pg_restore не выполняет команды COMMENT/SECURITY LABEL и часть ALTER внутри
// транзакции --single-transaction, а --clean с --if-exists может удалить
// объект, который удаляет каскад. Поэтому восстановление идёт в два прохода:
//   1) схема и данные (--section=pre-data и --section=data);
//   2) индексы, ограничения, триггеры и комментарии (--section=post-data).
async function pgRestorePass(target, section) {
  // Первый проход чистит старую схему (--clean --if-exists), остальные —
  // просто добавляют данные, индексы и триггеры. --disable-triggers: при
  // заливке данных не срабатывают триггеры-истории, иначе дублируется аудит.
  const cleanArgs = section === 'pre-data' ? ['--clean', '--if-exists'] : [];
  const triggerArgs = section === 'data' ? ['--disable-triggers'] : [];
  const out = await runPg('pg_restore', [...pgConnArgs(), ...cleanArgs, ...triggerArgs, '--no-owner',
    '--no-privileges', `--section=${section}`, target],
  (chunk) => { restoreState.log += chunk; });
  // Код 1 — предупреждения (например, «объект уже удалён»): данные при этом на месте.
  return out;
}

// После восстановления данных повторно проставляем значения счётчиков
// (IDENTITY/SEQUENCE), чтобы новые записи не конфликтовали с восстановленными.
async function syncSequences() {
  const r = await pool.query(`SELECT n.nspname AS schema_name, c.relname AS table_name, a.attname AS column_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0
     WHERE c.relkind = 'r' AND a.attidentity <> ''
       AND n.nspname IN ('public','audit','archive')`).catch(() => ({ rows: [] }));
  let fixed = 0;
  for (const row of r.rows) {
    const table = `"${row.schema_name}"."${row.table_name}"`;
    const seq = await pool.query('SELECT pg_get_serial_sequence($1, $2) AS seq',
      [table, row.column_name]).catch(() => ({ rows: [] }));
    const name = seq.rows[0]?.seq;
    if (!name) continue;
    await pool.query(`SELECT setval($1, coalesce((SELECT max("${row.column_name}") FROM ${table}), 0) + 1, false)`, [name])
      .then(() => { fixed += 1; })
      .catch((e) => { restoreState.log += `  (последовательность ${name}: ${e.message})\n`; });
  }
  return fixed;
}

// Проверка, что в базе действительно есть данные (после неудачного отката
// могла остаться пустая схема).
async function dbSanity() {
  const r = await pool.query(`SELECT
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM clients) AS clients,
      (SELECT count(*)::int FROM orders) AS orders`).catch(() => ({ rows: [{ users: 0, clients: 0, orders: 0 }] }));
  return r.rows[0];
}

// Клиент для работы с базой во время восстановления: пользователь уже
// проверен, но проверка сессии по таблице user_sessions на время отката
// не пройдёт — она пересоздаётся, а токен выдаёт /admin/backups/restore/session.
async function adminRestoreAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const user = verifyToken(token);
  if (!user) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Токен отсутствует или истёк' });
  const u = await pool.query(`SELECT u.user_id, u.is_active, r.role_code FROM users u JOIN roles r USING (role_id)
      WHERE u.user_id=$1`, [user.uid]).catch(() => ({ rows: [] }));
  if (!u.rows[0] || !u.rows[0].is_active || u.rows[0].role_code !== 'admin') {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Восстановление доступно только администратору БД' });
  }
  req.user = user;
  next();
}

// Токен на время восстановления: обычная сессия в таблице user_sessions
// удаляется при откате базы, поэтому для опроса статуса выдаём отдельный.
app.get('/api/v1/admin/backups/restore/session', adminRestoreAuth, (req, res) => {
  res.json({ token: signToken({ user_id: req.user.uid, login: req.user.login, role_code: 'admin',
    client_id: null, courier_id: null }) });
});

async function ensureRuntimeTables() {
  // После отката база может не содержать таблиц безопасности/журналов —
  // создаём их заново, чтобы вход в кабинет продолжал работать.
  await ensureSecuritySchema();
  const q = (sql) => pool.query(sql).catch((e) => console.error('restore schema:', e.message));
  await q('CREATE SCHEMA IF NOT EXISTS archive');
  await q(`CREATE TABLE IF NOT EXISTS public.db_health_samples (
      sample_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      captured_at timestamptz NOT NULL DEFAULT now(),
      status varchar(16) NOT NULL, score integer NOT NULL, db_size_mb numeric(12,1),
      connections_used integer, connections_max integer, cpu_load numeric(6,2),
      xact_commit_per_sec numeric(10,1), cache_hit_pct numeric(5,2), dead_ratio_pct numeric(5,2),
      longest_query_sec numeric(10,1), alerts jsonb NOT NULL DEFAULT '[]'::jsonb)`);
  await q(`CREATE TABLE IF NOT EXISTS public.db_maintenance_log (
      run_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      run_at timestamptz NOT NULL DEFAULT now(),
      task varchar(24) NOT NULL, status varchar(16) NOT NULL DEFAULT 'DONE',
      details jsonb NOT NULL DEFAULT '{}'::jsonb, started_by bigint, duration_ms integer)`);
}

async function runRestore(row) {
  const fs = require('fs/promises');
  const started = Date.now();
  const target = path.join(BACKUP_DIR, row.file_name);
  restoreState.log = '';
  const logStep = (s) => { restoreState.log += s + '\n'; };

  try {
    // 1. Страховочная копия текущего состояния.
    await fs.mkdir(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const safety = `skorokhod_before_restore_${stamp}.dump`;
    logStep(`1. Страховочная копия текущей базы: ${safety}`);
    const dump = await runPg('pg_dump', [...pgConnArgs(), '-Fc', '-f', path.join(BACKUP_DIR, safety)]);
    let safetySize = null;
    try { safetySize = (await fs.stat(path.join(BACKUP_DIR, safety))).size; } catch { /* нет файла */ }
    await pool.query(`INSERT INTO backup_log (file_name, file_size, created_by, status, note)
        VALUES ($1,$2,$3,'CREATED',$4)`,
    [safety, safetySize, row.restored_by || null, `Автоматическая копия перед восстановлением из ${row.file_name}`])
      .catch((e) => logStep('  (журнал копий недоступен: ' + e.message + ')'));
    if (dump.code !== 0) {
      logStep('  ОШИБКА: страховочную копию создать не удалось — восстановление отменено.');
      return { ok: false, error: 'Страховочную копию создать не удалось: ' + dump.log.slice(-300) };
    }

    // 2. Проверка копии.
    logStep('2. Проверка резервной копии (чтение оглавления)');
    const list = await runPg('pg_restore', ['--list', target]);
    if (list.code !== 0 || !list.log.trim()) {
      logStep('  ОШИБКА: файл копии повреждён или не является копией PostgreSQL.');
      return { ok: false, error: 'Файл копии повреждён: ' + list.log.slice(-300) };
    }
    const objects = list.log.split('\n').filter((l) => l.trim() && !l.startsWith(';')).length;
    logStep(`  Копия читается: объектов в архиве — ${objects}`);

    // 3. Восстановление: сначала схема и данные, затем индексы и ограничения.
    // pg_restore с --clean сам удаляет старые объекты (--if-exists) и создаёт
    // новые. Одним проходом — надёжнее, чем по секциям: секции восстанавливаются
    // не в порядке зависимостей, и внешние ключи могут «побиться».
    logStep('3. Восстановление базы (pg_restore --clean --if-exists)');
    const restore = await runPg('pg_restore', [...pgConnArgs(), '--clean', '--if-exists',
      '--no-owner', '--no-privileges', target],
    (chunk) => { restoreState.log += chunk; });
    if (restore.code > 1) {
      logStep('  ОШИБКА: pg_restore завершился с кодом ' + restore.code);
    }

    // 4. Служебные таблицы, без которых не работает вход в кабинет.
    logStep('4. Пересоздание служебных таблиц (сессии, журналы)');
    await ensureRuntimeTables();
    logStep('5. Синхронизация счётчиков (последовательности)');
    const fixed = await syncSequences();
    logStep(`   Обновлено последовательностей: ${fixed}`);

    // 6. Проверка результата.
    logStep('6. Проверка восстановленной базы');
    const check = await pool.query(`SELECT
        (SELECT count(*)::int FROM pg_tables WHERE schemaname='public') AS tables,
        (SELECT count(*)::int FROM users WHERE is_active) AS users,
        (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname IN ('public','audit','archive')) AS functions`);
    const st = check.rows[0];
    const data = await dbSanity();
    if (Number(st.tables) < 10 || Number(data.users) < 1 || Number(data.clients) < 1) {
      logStep(`  ОШИБКА: таблиц ${st.tables}, пользователей ${data.users}, клиентов ${data.clients}`);
      logStep('Возвращаю страховочную копию: ' + safety);
      await runPg('pg_restore', [...pgConnArgs(), '--clean', '--if-exists', '--no-owner', '--no-privileges',
        path.join(BACKUP_DIR, safety)]);
      await ensureRuntimeTables();
      await syncSequences();
      logStep('Страховочная копия возвращена — база в прежнем состоянии.');
      return { ok: false, error: 'Копия восстановлена не полностью — база возвращена в прежнее состояние', rolled_back: true, safety };
    }
    logStep(`  Таблиц: ${st.tables}, пользователей: ${data.users}, клиентов: ${data.clients}, заказов: ${data.orders}`);
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    logStep(`Готово за ${seconds} с.`);
    return { ok: true, safety, tables: st.tables, users: data.users, clients: data.clients,
      orders: data.orders, functions: st.functions, seconds };
  } catch (e) {
    logStep('ОШИБКА: ' + e.message);
    // Если база осталась пустой (например, сбой между проходами), вернуть
    // в неё страховочную копию — чтобы вход в систему не сломался.
    const data = await dbSanity();
    if (Number(data.users) === 0) {
      logStep('База пуста — возвращаю страховочную копию: ' + safety);
      await runPg('pg_restore', [...pgConnArgs(), '--clean', '--if-exists', '--no-owner', '--no-privileges',
        path.join(BACKUP_DIR, safety)]);
      await ensureRuntimeTables();
      await syncSequences();
      logStep('Страховочная копия возвращена — база в прежнем состоянии.');
      return { ok: false, error: e.message, rolled_back: true, safety };
    }
    return { ok: false, error: e.message };
  }
}

// Проверка копии без восстановления: читается ли файл и сколько в нём объектов.
app.post('/api/v1/admin/backups/:id/verify', auth, adminOnly, wrap(async (req, res) => {
  const b = await tx(req, (c) => c.query('SELECT * FROM backup_log WHERE backup_id=$1', [req.params.id]));
  const row = b.rows[0];
  if (!row) return res.status(404).json({ error: 'NOT_FOUND', message: 'Резервная копия не найдена' });
  const fs = require('fs/promises');
  const target = path.join(BACKUP_DIR, row.file_name);
  let size = 0;
  try { size = (await fs.stat(target)).size; } catch {
    return res.json({ ok: false, error: 'Файл копии отсутствует на диске' });
  }
  if (size < 100) return res.json({ ok: false, size, error: 'Файл копии пустой или слишком мал' });
  const list = await runPg('pg_restore', ['--list', target]);
  if (list.code !== 0 || !list.log.trim()) {
    return res.json({ ok: false, size, error: 'Файл повреждён: ' + list.log.slice(-200) });
  }
  const objects = list.log.split('\n').filter((l) => l.trim() && !l.startsWith(';')).length;
  res.json({ ok: true, size, objects, file_name: row.file_name });
}));

app.post('/api/v1/admin/backups/:id/restore', auth, adminOnly, wrap(async (req, res) => {
  if (restoreState.running) {
    return res.status(409).json({ error: 'RESTORE_IN_PROGRESS', message: 'Восстановление уже выполняется — дождитесь завершения' });
  }
  const b = await tx(req, (c) => c.query('SELECT * FROM backup_log WHERE backup_id=$1', [req.params.id]));
  const row = b.rows[0];
  if (!row) return res.status(404).json({ error: 'NOT_FOUND', message: 'Резервная копия не найдена' });
  if (req.body?.confirm !== row.file_name) {
    return res.status(400).json({ error: 'CONFIRM_REQUIRED', message: `Для восстановления введите имя файла копии: ${row.file_name}` });
  }
  const fs = require('fs');
  const target = path.join(BACKUP_DIR, row.file_name);
  if (!fs.existsSync(target)) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Файл резервной копии отсутствует на диске' });
  }

  const uid = req.user.uid;
  // Отдельный токен на время отката: после восстановления таблица сессий
  // пересоздаётся, и обычный токен перестаёт проверяться.
  const restoreToken = signToken({ user_id: uid, login: req.user.login, role_code: 'admin',
    client_id: null, courier_id: null });
  restoreState.running = true;
  restoreState.started_at = new Date().toISOString();
  restoreState.file_name = row.file_name;
  restoreState.result = null;
  restoreState.log = 'Восстановление запущено…\n';

  // Восстановление идёт в фоне; статус — GET /admin/backups/restore/status.
  (async () => {
    const result = await runRestore({ ...row, restored_by: uid });
    restoreState.running = false;
    restoreState.result = { ...result, finished_at: new Date().toISOString() };
    await pool.query('UPDATE backup_log SET status=$2, note=$3 WHERE backup_id=$1',
      [row.backup_id, result.ok ? 'RESTORED' : 'RESTORE_FAILED',
        String(result.ok ? 'Восстановлено администратором' : result.error).slice(0, 300)]).catch(() => {});
    await pool.query(`INSERT INTO audit.audit_log (user_id, session_user_name, action, object_schema,
            object_name, object_pk, new_values, ip_address, comment)
        VALUES ($1,'api','RESTORE','api','backup_log',$2,$3,$4,$5)`,
    [uid, String(row.backup_id), JSON.stringify({ file: row.file_name, ok: result.ok, safety: result.safety || null }),
      req.ip || null, result.ok ? 'База восстановлена из копии' : 'Восстановление не выполнено']).catch(() => {});
    console.log(`[restore] ${row.file_name}: ${result.ok ? 'OK' : 'FAILED ' + (result.error || '')}`);
  })();

  res.status(202).json({ ok: true, started: true, file_name: row.file_name, token: restoreToken,
    message: 'Восстановление запущено. Не закрывайте страницу — статус обновляется автоматически.' });
}));

app.get('/api/v1/admin/backups/restore/status', adminRestoreAuth, wrap(async (req, res) => {
  res.json({ running: restoreState.running, started_at: restoreState.started_at,
    file_name: restoreState.file_name, result: restoreState.result, log: restoreState.log.slice(-6000) });
}));

// ------------------------------------------------- admin: DB monitoring ----
// Контур администратора БД: только состояние базы (нагрузка, объём, кеш,
// сохранность, архивация). Бизнес-данные (заказы, курьеры, выручка) здесь
// намеренно не показываются — это задача оператора и диспетчера.

function osSnapshot() {
  const fs = require('fs');
  const os = require('os');
  const out = { load1: null, load5: null, cpu_count: os.cpus().length, ram_total_mb: Math.round(os.totalmem() / 1048576),
    ram_free_mb: Math.round(os.freemem() / 1048576), uptime_h: Math.round(os.uptime() / 3600 * 10) / 10 };
  try {
    const files = fs.readdirSync('/proc');
    const pid = files.includes('loadavg') ? '/proc/loadavg' : '/host/proc/loadavg';
    const parts = fs.readFileSync(pid, 'utf8').trim().split(/\s+/);
    out.load1 = Number(parts[0]);
    out.load5 = parts.length > 1 ? Number(parts[1]) : null;
  } catch { /* не Linux или /proc недоступен — берём loadavg(3) */ }
  try {
    const os2 = require('os').loadavg();
    if (out.load1 == null && os2[0] > 0) { out.load1 = os2[0]; out.load5 = os2[1]; }
  } catch { /* Windows без loadavg */ }
  out.cpu_pct = out.load1 == null ? null : Math.round(Math.min(100, out.load1 / Math.max(1, out.cpu_count) * 100) * 10) / 10;
  return out;
}

let dbHealthCache = { at: 0, data: null };

async function collectDbHealth() {
  const r = await pool.query(`SELECT status, score, db_size_mb::float8, connections_used, connections_max,
          cpu_load::float8, xact_commit_per_sec::float8, cache_hit_pct::float8, dead_ratio_pct::float8,
          longest_query_sec::float8, alerts, captured_at FROM fn_db_health()`);
  const h = r.rows[0];
  const osSnap = osSnapshot();

  // Тревоги самого сервера приложений (CPU/память) добавляются к БД-тревогам.
  const alerts = Array.isArray(h.alerts) ? [...h.alerts] : [];
  if (osSnap.cpu_pct != null && osSnap.cpu_pct >= 85) {
    alerts.push({ level: 'ALERT', code: 'SERVER_CPU',
      message: `Сервер: загрузка CPU ${osSnap.cpu_pct}% — перегрузка` });
  } else if (osSnap.cpu_pct != null && osSnap.cpu_pct >= 70) {
    alerts.push({ level: 'WARN', code: 'SERVER_CPU', message: `Сервер: загрузка CPU ${osSnap.cpu_pct}%` });
  }
  const ramUsedPct = osSnap.ram_total_mb ? Math.round((1 - osSnap.ram_free_mb / osSnap.ram_total_mb) * 100) : 0;
  if (ramUsedPct >= 92) {
    alerts.push({ level: 'ALERT', code: 'SERVER_RAM', message: `Сервер: память занята ${ramUsedPct}%` });
  } else if (ramUsedPct >= 80) {
    alerts.push({ level: 'WARN', code: 'SERVER_RAM', message: `Сервер: память занята ${ramUsedPct}%` });
  }

  const status = alerts.some((a) => a.level === 'ALERT') ? 'ALERT'
    : alerts.some((a) => a.level === 'WARN') ? 'WARN' : h.status;
  const score = Number(h.score);

  return {
    status, score, alerts,
    db_size_mb: h.db_size_mb, connections_used: h.connections_used, connections_max: h.connections_max,
    cpu_load: h.cpu_load, xact_commit_per_sec: h.xact_commit_per_sec, cache_hit_pct: h.cache_hit_pct,
    dead_ratio_pct: h.dead_ratio_pct, longest_query_sec: h.longest_query_sec,
    captured_at: h.captured_at, server: osSnap, ram_used_pct: ramUsedPct,
  };
}

function cachedDbHealth(ttlMs = 20000) {
  if (dbHealthCache.data && Date.now() - dbHealthCache.at < ttlMs) return Promise.resolve(dbHealthCache.data);
  return collectDbHealth().then((d) => { dbHealthCache = { at: Date.now(), data: d }; return d; });
}

app.get('/api/v1/admin/db/health', auth, adminOnly, wrap(async (req, res) => {
  res.json(await collectDbHealth());
}));

app.get('/api/v1/admin/db/overview', auth, adminOnly, wrap(async (req, res) => {
  const data = await tx(req, async (c) => {
    const health = await c.query(`SELECT status, score, db_size_mb::float8, connections_used, connections_max,
            cpu_load::float8, xact_commit_per_sec::float8, cache_hit_pct::float8, dead_ratio_pct::float8,
            longest_query_sec::float8, alerts, captured_at FROM fn_db_health()`).then((r) => r.rows[0]);
    const objects = await c.query(`SELECT
            (SELECT count(*)::int FROM pg_tables WHERE schemaname IN ('public','audit','archive')) AS tables,
            (SELECT count(*)::int FROM pg_views WHERE schemaname IN ('public','audit')) AS views,
            (SELECT count(*)::int FROM pg_indexes WHERE schemaname IN ('public','audit','archive')) AS indexes,
            (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
              WHERE n.nspname IN ('public','audit','archive')) AS functions,
            (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal) AS triggers,
            (SELECT count(*)::int FROM pg_constraint WHERE contype='f') AS foreign_keys,
            (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database()) AS sessions,
            (SELECT setting FROM pg_settings WHERE name='server_version') AS version`).then((r) => r.rows[0]);
    const archive = await c.query(`SELECT
            (SELECT count(*)::int FROM archive.audit_log) AS audit_rows,
            (SELECT count(*)::int FROM archive.gps_points) AS gps_rows,
            (SELECT count(*)::int FROM archive.change_journal) AS journal_rows,
            (SELECT max(archived_at) FROM archive.audit_log) AS last_audit_at,
            (SELECT max(archived_at) FROM archive.gps_points) AS last_gps_at,
            (SELECT py.archived_at FROM (SELECT archived_at FROM archive.audit_log
                UNION ALL SELECT archived_at FROM archive.gps_points
                UNION ALL SELECT archived_at FROM archive.change_journal) py
              ORDER BY py.archived_at DESC LIMIT 1) AS last_archived_at`).then((r) => r.rows[0]);
    const live = await c.query(`SELECT
            (SELECT count(*)::int FROM audit.audit_log) AS audit_rows,
            (SELECT count(*)::int FROM audit.change_journal) AS journal_rows,
            (SELECT count(*)::int FROM gps_points) AS gps_rows,
            (SELECT pg_size_pretty(pg_total_relation_size('audit.audit_log'))) AS audit_size,
            (SELECT pg_size_pretty(pg_total_relation_size('gps_points'))) AS gps_size,
            (SELECT pg_size_pretty(pg_total_relation_size('audit.change_journal'))) AS journal_size`).then((r) => r.rows[0]);
    const history = await c.query(`SELECT captured_at, status, score, connections_used, cache_hit_pct::float8,
            cpu_load::float8, longest_query_sec::float8, xact_commit_per_sec::float8
        FROM db_health_samples ORDER BY captured_at DESC LIMIT 36`).then((r) => r.rows.reverse());
    const maintenance = await c.query(`SELECT m.run_id, m.run_at, m.task, m.status, m.details, m.duration_ms,
            u.login AS started_by
        FROM db_maintenance_log m LEFT JOIN users u ON u.user_id=m.started_by
        ORDER BY m.run_id DESC LIMIT 15`).then((r) => r.rows);
    const backups = await c.query(`SELECT backup_id, file_name, file_size, created_at, status,
            extract(epoch FROM now() - created_at)/3600 AS age_hours
        FROM backup_log WHERE status IN ('CREATED','RESTORED') ORDER BY created_at DESC LIMIT 1`)
      .then((r) => r.rows[0] || null);
    const tables = await c.query(`SELECT t.relname AS table_name, n.nspname AS schema_name,
            t.n_live_tup AS live_rows, t.n_dead_tup AS dead_rows,
            round((coalesce(t.n_dead_tup,0)::numeric * 100 /
                  nullif(t.n_live_tup + t.n_dead_tup, 0)), 1) AS dead_pct,
            t.last_analyze, t.last_autovacuum,
            pg_size_pretty(pg_total_relation_size(t.relid)) AS size
        FROM pg_stat_user_tables t JOIN pg_class cl ON cl.oid=t.relid JOIN pg_namespace n ON n.oid=cl.relnamespace
       WHERE t.relname IN ('audit_log','change_journal','gps_points','shipments','orders','status_history')
       ORDER BY pg_total_relation_size(t.relid) DESC`).then((r) => r.rows).catch(() => []);
    return { health, objects, archive, live, history, maintenance, backups, tables };
  });
  const server = osSnapshot();
  const alerts = Array.isArray(data.health?.alerts) ? data.health.alerts : [];
  const ramUsedPct = server.ram_total_mb ? Math.round((1 - server.ram_free_mb / server.ram_total_mb) * 100) : 0;
  if (server.cpu_pct != null && server.cpu_pct >= 85) alerts.push({ level: 'ALERT', code: 'SERVER_CPU', message: `Сервер: загрузка CPU ${server.cpu_pct}%` });
  else if (server.cpu_pct != null && server.cpu_pct >= 70) alerts.push({ level: 'WARN', code: 'SERVER_CPU', message: `Сервер: загрузка CPU ${server.cpu_pct}%` });
  if (ramUsedPct >= 92) alerts.push({ level: 'ALERT', code: 'SERVER_RAM', message: `Сервер: память занята ${ramUsedPct}%` });
  else if (ramUsedPct >= 80) alerts.push({ level: 'WARN', code: 'SERVER_RAM', message: `Сервер: память занята ${ramUsedPct}%` });
  const status = alerts.some((a) => a.level === 'ALERT') ? 'ALERT'
    : alerts.some((a) => a.level === 'WARN') ? 'WARN' : (data.health?.status || 'OK');
  res.json({ ...data, health: { ...data.health, status, alerts }, server, ram_used_pct: ramUsedPct });
}));

app.get('/api/v1/admin/db/history', auth, adminOnly, wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query(`SELECT captured_at, status, score, connections_used,
          cache_hit_pct::float8, cpu_load::float8, longest_query_sec::float8, db_size_mb::float8
      FROM db_health_samples ORDER BY captured_at DESC LIMIT $1`,
  [Math.min(500, Math.max(10, num(req.query.limit, 60)))]).then((r) => r.rows));
  res.json({ data: rows });
}));

// Архивация старых записей: аудит/журнал/точки GPS переносятся в схему archive.
app.post('/api/v1/admin/db/archive', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body || {};
  if (b.dry_run) {
    const preview = await pool.query(`SELECT
        (SELECT count(*)::int FROM audit.audit_log WHERE occurred_at < now() - make_interval(days => $1)) AS audit,
        (SELECT count(*)::int FROM gps_points WHERE recorded_at < now() - make_interval(days => $2)) AS gps,
        (SELECT count(*)::int FROM audit.change_journal WHERE changed_at < now() - make_interval(days => $3)) AS journal`,
    [Math.max(30, num(b.audit_days, 730)), Math.max(7, num(b.gps_days, 90)), Math.max(30, num(b.journal_days, 730))]);
    return res.json({ dry_run: true, ...preview.rows[0] });
  }
  const auditDays = Math.max(30, Math.min(3650, num(b.audit_days, 730)));
  const gpsDays = Math.max(7, Math.min(730, num(b.gps_days, 90)));
  const journalDays = Math.max(30, Math.min(3650, num(b.journal_days, 730)));
  const r = await pool.query('SELECT * FROM sp_archive_old_data($1,$2,$3,$4)',
    [auditDays, gpsDays, journalDays, req.user.uid]);
  await audit(req, 'ARCHIVE', 'db_maintenance', null,
    { audit_days: auditDays, gps_days: gpsDays, journal_days: journalDays, ...r.rows[0] }).catch(() => {});
  res.json({ ...r.rows[0], audit_days: auditDays, gps_days: gpsDays, journal_days: journalDays });
}));

app.post('/api/v1/admin/db/maintenance', auth, adminOnly, wrap(async (req, res) => {
  const task = String(req.body?.task || 'ANALYZE').toUpperCase();
  const allowed = ['ANALYZE', 'VACUUM'];
  if (!allowed.includes(task)) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Доступны задачи: ANALYZE, VACUUM' });
  const started = Date.now();
  if (task === 'VACUUM') await pool.query('VACUUM (ANALYZE)');
  else await pool.query('ANALYZE');
  await pool.query(`INSERT INTO db_maintenance_log (task, status, started_by, duration_ms)
      VALUES ($1,'DONE',$2,$3)`, [task, req.user.uid, Date.now() - started]).catch(() => {});
  await audit(req, task, 'db_maintenance', null, { duration_ms: Date.now() - started }).catch(() => {});
  res.json({ task, status: 'DONE', duration_ms: Date.now() - started });
}));

// Симуляция нагрузки для демонстрации работы архивации.
app.post('/api/v1/admin/db/simulate-load', auth, adminOnly, wrap(async (req, res) => {
  const b = req.body || {};
  const auditCount = Math.max(1000, Math.min(500000, num(b.audit_count, 50000)));
  const gpsCount = Math.max(1000, Math.min(500000, num(b.gps_count, 100000)));
  const journalCount = Math.max(1000, Math.min(500000, num(b.journal_count, 20000)));
  const daysAgo = Math.max(365, Math.min(3650, num(b.days_ago, 1095)));
  const r = await pool.query('SELECT * FROM sp_simulate_load($1,$2,$3,$4)',
    [auditCount, gpsCount, journalCount, daysAgo]);
  await audit(req, 'SIMULATE_LOAD', 'db_maintenance', null, r.rows[0]).catch(() => {});
  res.json({ ...r.rows[0], audit_count: auditCount, gps_count: gpsCount, journal_count: journalCount, days_ago: daysAgo });
}));

// Уведомления администратора БД: тревоги состояния базы.
app.get('/api/v1/admin/db/alerts', auth, adminOnly, wrap(async (req, res) => {
  const h = await cachedDbHealth(15000);
  res.json({ status: h.status, score: h.score, alerts: h.alerts, captured_at: h.captured_at });
}));

// Тревога приходит администратору на почту: без SMTP пишем в журнал сервера,
// с SMTP_HOST — отправляем письмо всем действующим администраторам БД.
let lastAlertSignature = '';
async function alertWatcher() {
  try {
    const h = await collectDbHealth();
    if (h.status !== 'ALERT') { lastAlertSignature = ''; return; }
    const signature = h.alerts.filter((a) => a.level === 'ALERT').map((a) => a.code).sort().join(',');
    if (signature === lastAlertSignature) return;
    lastAlertSignature = signature;
    const text = `ТРЕВОГА: база СкороХод в аварийном состоянии (индекс ${h.score}/100)\n`
      + h.alerts.filter((a) => a.level === 'ALERT').map((a) => '- ' + a.message).join('\n');
    console.error('[ALERT] ' + text.replace(/\n/g, ' | '));
    await audit({ user: { uid: null, login: 'monitor' }, ip: '127.0.0.1', headers: {} },
      'DB_ALERT', 'db_health', null, { alerts: h.alerts, score: h.score }).catch(() => {});
    const host = process.env.SMTP_HOST;
    if (host) {
      const to = await pool.query(`SELECT u.email FROM users u JOIN roles r USING (role_id)
          WHERE r.role_code='admin' AND u.is_active AND u.email IS NOT NULL`);
      const mails = to.rows.map((x) => x.email);
      if (mails.length) sendSmtp(host, mails, 'СкороХод: тревога базы данных', text).catch((e) => console.error('SMTP:', e.message));
    }
  } catch (e) { console.error('alert watcher:', e.message); }
}

function sendSmtp(host, to, subject, text) {
  const net = require('net');
  const port = Number(process.env.SMTP_PORT || 25);
  const from = process.env.SMTP_FROM || 'skorokhod-alerts@localhost';
  return new Promise((resolve, reject) => {
    const s = net.connect(port, host);
    let step = 0;
    const cmds = [
      () => s.write(`EHLO skorokhod\r\n`),
      () => s.write(`MAIL FROM:<${from}>\r\n`),
      ...to.map((m) => () => s.write(`RCPT TO:<${m}>\r\n`)),
      () => s.write(`DATA\r\n`),
      () => s.write(`Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=\r\nFrom: ${from}\r\nTo: ${to.join(',')}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${text}\r\n.\r\n`),
      () => s.write('QUIT\r\n'),
    ];
    s.setTimeout(10000);
    s.on('data', (d) => {
      const code = String(d).slice(0, 3);
      if (code.startsWith('2') || code === '220') {
        const fn = cmds[step++];
        if (fn) fn(); else s.end();
      } else if (code === '354') { cmds[step++](); }
      else { s.destroy(); reject(new Error('SMTP ' + code)); }
    });
    s.on('error', reject);
    s.on('end', resolve);
  });
}

setInterval(alertWatcher, Number(process.env.DB_ALERT_INTERVAL_MS || 60000)).unref();
setTimeout(alertWatcher, 5000).unref();

// ---------------------------------------------------------- admin: metrics ---
app.get('/api/v1/admin/metrics', auth, adminOnly, wrap(async (req, res) => {
  const r = await tx(req, async (c) => {
    const counts = await c.query(`SELECT
        (SELECT count(*)::int FROM shipments) AS shipments,
        (SELECT count(*)::int FROM orders) AS orders,
        (SELECT count(*)::int FROM users) AS users,
        (SELECT count(*)::int FROM user_sessions WHERE revoked_at IS NULL AND expires_at > now()) AS active_sessions,
        (SELECT count(*)::int FROM audit.audit_log WHERE occurred_at > now() - interval '24 hours') AS audit_24h,
        (SELECT count(*)::int FROM audit.audit_log WHERE action='FORBIDDEN' AND occurred_at > now() - interval '24 hours') AS forbidden_24h`);
    const slow = await c.query(`SELECT query, calls, round(total_exec_time::numeric, 1) AS total_ms,
          round(mean_exec_time::numeric, 1) AS mean_ms, rows
        FROM pg_stat_statements
       WHERE query NOT ILIKE '%pg_stat_statements%'
       ORDER BY total_exec_time DESC LIMIT 10`).catch(() => ({ rows: null }));
    return { counts: counts.rows[0], slowQueries: slow.rows };
  });
  res.json({ ...r, generated_at: new Date().toISOString() });
}));

// ------------------------------------------------------------ calculators -
// Источники заказа по новой модели: клиент оформляет сам (CLIENT), либо
// администратор/поддержка (MANUAL). Старые коды нормализуются.
const ORDER_SOURCES = { CLIENT: 'CLIENT', MANUAL: 'MANUAL', SITE: 'CLIENT', MOBILE: 'CLIENT', CALL_CENTER: 'MANUAL', IMPORT: 'IMPORT' };
function normSource(v) {
  return ORDER_SOURCES[String(v || '').toUpperCase()] || 'CLIENT';
}

app.post('/api/v1/calc', auth, wrap(async (req, res) => {
  const { contract_id, client_id, zone_id, weight, volume, urgent, services, date,
    length, width, height, service_level, lat, lon } = req.body || {};
  if (req.user.role === 'client' && client_id != null && Number(client_id) !== req.user.client_id) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Расчёт доступен только по своему договору' });
  }
  const result = await tx(req, async (c) => {
    const effectiveClient = req.user.role === 'client' ? req.user.client_id : num(client_id);
    let cid = num(contract_id);
    if (cid && req.user.role === 'client') {
      const own = await c.query('SELECT 1 FROM contracts WHERE contract_id=$1 AND client_id=$2',
        [cid, req.user.client_id]);
      if (!own.rows[0]) throw forbidden('Договор принадлежит другому клиенту');
    }
    if (!cid && effectiveClient) {
      const r = await c.query(`SELECT contract_id FROM contracts
         WHERE client_id=$1 AND status='ACTIVE' AND valid_from <= current_date
           AND (valid_to IS NULL OR valid_to >= current_date) ORDER BY contract_id LIMIT 1`, [effectiveClient]);
      cid = r.rows[0] ? Number(r.rows[0].contract_id) : null;
    }
    if (!cid) throw Object.assign(new Error('Не найден действующий договор клиента'), { code: 'P0002' });
    let zone = num(zone_id);
    if (num(lat) != null && num(lon) != null) {
      const z = await c.query('SELECT fn_zone_for_point($1,$2) AS zone_id', [num(lat), num(lon)]);
      zone = Number(z.rows[0].zone_id);
    }
    if (!zone) {
      const z = await c.query("SELECT zone_id FROM delivery_zones WHERE active ORDER BY zone_code LIMIT 1");
      zone = Number(z.rows[0]?.zone_id || 1);
    }
    const level = String(service_level || '').toUpperCase() === 'EXPRESS' || urgent ? 'EXPRESS' : 'STANDARD';
    const r = await c.query(
      'SELECT * FROM fn_calc_order_price($1,$2,$3,$4,$5,$6,$7,$8)',
      [zone, num(weight, 1), num(length), num(width), num(height), level,
        date || new Date().toISOString().slice(0, 10), (services || []).length ? services : null]);
    return { ...r.rows[0], zone_id: zone };
  });
  res.json(result);
}));

app.post('/api/v1/orders', auth, allow('operator', 'dispatcher', 'client'), wrap(async (req, res) => {
  const { client_id, source, items } = req.body || {};
  const cid = req.user.role === 'client' ? req.user.client_id : num(client_id);
  if (!cid) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите client_id' });

  // Проверяем адреса А и Б: в заявке должны прийти настоящие улица и дом,
  // иначе заказ уйдёт на адрес из демо-данных. Координаты и район
  // уточняются по точке, которую клиент выбрал на карте.
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Добавьте хотя бы одну посылку' });
  for (const it of list) {
    const p = it.pickup || {};
    const d = it.delivery || {};
    if (!String(p.street || '').trim() || !String(p.building || '').trim()) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите адрес «откуда забрать» — улицу и дом' });
    }
    if (!String(d.street || '').trim() || !String(d.building || '').trim()) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите адрес «куда привезти» — улицу и дом' });
    }
  }

  const result = await tx(req, async (c) => {
    const created = await c.query('SELECT * FROM sp_order_create($1,$2,$3,$4)',
      [cid, req.user.uid, normSource(source), JSON.stringify(list)]).then((r) => r.rows);
    // Итого по заказу: сумма точек А→Б, тариф (стандарт/экспресс), коэффициенты.
    const breakdown = await c.query(`SELECT
          coalesce(sum(s.delivery_cost),0) AS total_amount,
          (array_agg(z.zone_name))[1] AS zone_name,
          (array_agg(z.coefficient))[1] AS zone_coefficient,
          (array_agg(s.service_level))[1] AS service_level,
          (array_agg(s.courier_type))[1] AS required_transport
        FROM shipments s LEFT JOIN delivery_zones z USING (zone_id)
       WHERE s.order_id=$1`, [created[0].order_id]);
    // Карточка первого отправления: клиент видит в ней точные адреса А и Б.
    const first = await c.query(`SELECT s.shipment_id, s.tracking_no, s.service_level,
            s.delivery_cost::float8 AS delivery_cost, z.zone_name,
            ap.street AS from_street, ap.building AS from_building,
            dp.street AS to_street, dp.building AS to_building
        FROM shipments s
        LEFT JOIN delivery_zones z USING (zone_id)
        LEFT JOIN shipment_addresses sa ON sa.shipment_id=s.shipment_id AND sa.address_role='PICKUP'
        LEFT JOIN addresses ap ON ap.address_id=sa.address_id
        LEFT JOIN shipment_addresses sd ON sd.shipment_id=s.shipment_id AND sd.address_role='DELIVERY'
        LEFT JOIN addresses dp ON dp.address_id=sd.address_id
       WHERE s.order_id=$1 ORDER BY s.shipment_id LIMIT 1`, [created[0].order_id]);
    const offers = await offerNearestCourier(c, created[0].order_id);
    return { order: created[0], offers, breakdown: breakdown.rows[0], shipment: first.rows[0] || null };
  });
  await audit(req, 'CREATE', 'orders', result.order?.order_id, result.order);
  res.status(201).json({ ...result.order, offers: result.offers, breakdown: result.breakdown,
    shipment: result.shipment, tracking_no: result.shipment?.tracking_no || null });
}));

app.get('/api/v1/shipments/:tracking', auth, wrap(async (req, res) => {
  const rows = await tx(req, async (c) => {
    const card = await c.query(`SELECT s.*, o.order_no, o.client_id, cl.name AS client_name, z.zone_name
        FROM shipments s JOIN orders o USING(order_id) JOIN clients cl USING(client_id)
        LEFT JOIN delivery_zones z USING(zone_id) WHERE s.tracking_no=$1`, [req.params.tracking]);
    if (!card.rows[0]) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    const sh = card.rows[0];
    if (req.user.role === 'client' && Number(sh.client_id) !== req.user.client_id) {
      throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    }
    if (req.user.role === 'courier' && !(await courierOwnsShipment(c, req.user.courier_id, sh.shipment_id))) {
      throw Object.assign(new Error('Отправление не назначено курьеру'), { code: 'P0002' });
    }
    const hist = await c.query('SELECT * FROM status_history WHERE shipment_id=$1 ORDER BY changed_at', [sh.shipment_id]);
    return { ...sh, history: hist.rows };
  });
  res.json(rows);
}));

app.post('/api/v1/shipments/:tracking/status', auth, allow('operator', 'dispatcher', 'courier'), wrap(async (req, res) => {
  const { status, comment } = req.body || {};
  if (!status) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите новый статус' });
  if (req.user.role === 'courier' && String(status).toUpperCase() === 'DELIVERED') {
    return res.status(409).json({ error: 'CONFLICT', message: 'Доставку подтверждайте через POD: кнопка «Доставить»' });
  }
  // Курьер проходит этапы только в мобильном клиенте: «Еду в точку А» →
  // «На месте» → «Забрал» → «В пути в точку Б» → «На месте» → «Заказ доставлен».
  if (req.user.role === 'courier') {
    return res.status(409).json({ error: 'CONFLICT',
      message: 'Этапы заказа фиксируются в мобильном клиенте курьера (/m/)' });
  }
  await tx(req, (c) => c.query('SELECT sp_change_shipment_status($1,$2,$3,$4)',
    [req.params.tracking, status, req.user.uid, comment || null]));
  await audit(req, 'STATUS', 'shipments', req.params.tracking, { status, comment });
  res.json({ ok: true, tracking_no: req.params.tracking, status });
}));

// ---------------------------------------------------------------- routes --
app.post('/api/v1/routes', auth, allow('dispatcher'), wrap(async (req, res) => {
  const { courier_id, vehicle_id, zone_id, route_date } = req.body || {};
  const row = await tx(req, async (c) => {
    const no = (await c.query("SELECT fn_next_number('ROUTE') AS no")).rows[0].no;
    const r = await c.query(`INSERT INTO routes (route_no,courier_id,vehicle_id,zone_id,route_date,planned_start,status)
       VALUES ($1,$2,$3,$4,coalesce($5::date,current_date),now(),'PLANNED') RETURNING *`,
      [no, courier_id, vehicle_id, zone_id, route_date || null]);
    return r.rows[0];
  });
  await audit(req, 'CREATE', 'routes', row.route_id, row);
  res.status(201).json(row);
}));

app.post('/api/v1/routes/:id/stops', auth, allow('dispatcher'), wrap(async (req, res) => {
  const seq = await tx(req, (c) => c.query('SELECT sp_route_assign_shipment($1,$2,$3)',
    [req.params.id, req.body.tracking_no, req.user.uid]).then((r) => r.rows[0]));
  res.status(201).json({ ok: true, sequence_no: seq.sp_route_assign_shipment });
}));

app.post('/api/v1/routes/:id/start', auth, allow('dispatcher', 'courier'), wrap(async (req, res) => {
  if (req.user.role === 'courier' && !(await tx(req, (c) => courierOwnsRoute(c, req.user.courier_id, req.params.id)))) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Маршрут назначен другому курьеру' });
  }
  await tx(req, (c) => c.query('SELECT sp_route_start($1,$2)', [req.params.id, req.user.uid]));
  await audit(req, 'START', 'routes', req.params.id);
  res.json({ ok: true });
}));

app.get('/api/v1/routes/:id/stops', auth, allow('dispatcher', 'courier'), wrap(async (req, res) => {
  if (req.user.role === 'courier' && !(await tx(req, (c) => courierOwnsRoute(c, req.user.courier_id, req.params.id)))) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Маршрут назначен другому курьеру' });
  }
  const rows = await tx(req, (c) => c.query(`SELECT rs.*, s.tracking_no, s.weight_kg, s.cod_amount,
      s.status_code, st.status_name, s.delivery_cost,
      a.latitude::float8 AS lat, a.longitude::float8 AS lon, a.city, a.street, a.building,
      a.contact_name, a.contact_phone
      FROM route_stops rs
      JOIN shipments s USING (shipment_id)
      LEFT JOIN shipment_statuses st USING (status_code)
      LEFT JOIN shipment_addresses sa ON sa.shipment_id = s.shipment_id AND sa.address_role = 'DELIVERY'
      LEFT JOIN addresses a ON a.address_id = sa.address_id
      WHERE rs.route_id=$1 ORDER BY rs.sequence_no`, [req.params.id]).then((r) => r.rows));
  res.json({ data: rows });
}));

app.post('/api/v1/gps', auth, allow('courier'), wrap(async (req, res) => {
  const { route_id, lat, lon, accuracy } = req.body || {};
  const courierId = req.user.role === 'courier' ? req.user.courier_id : num(req.body.courier_id);
  const latN = num(lat), lonN = num(lon);
  if (!courierId) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите курьера' });
  if (latN == null || lonN == null || Math.abs(latN) > 90 || Math.abs(lonN) > 180) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Некорректные координаты' });
  }
  const row = await tx(req, (c) => c.query('SELECT sp_gps_point($1,$2,$3,$4,$5)',
    [courierId, num(route_id, null), latN, lonN, num(accuracy, null)]).then((r) => r.rows[0]));
  res.status(201).json({ ok: true, point_id: row?.sp_gps_point });
}));

app.get('/api/v1/gps/route/:id', auth, allow('dispatcher', 'courier'), wrap(async (req, res) => {
  if (req.user.role === 'courier' && !(await tx(req, (c) => courierOwnsRoute(c, req.user.courier_id, req.params.id)))) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Маршрут назначен другому курьеру' });
  }
  const rows = await tx(req, (c) => c.query(`SELECT point_id, recorded_at, lat, lon, accuracy_m
      FROM gps_points WHERE route_id=$1 ORDER BY recorded_at DESC LIMIT 200`, [req.params.id]).then((r) => r.rows));
  res.json({ data: rows });
}));

// ------------------------------------------------------------------ shift -
app.post('/api/v1/shifts/open', auth, allow('courier'), wrap(async (req, res) => {
  const courierId = req.user.role === 'courier' ? req.user.courier_id : num(req.body.courier_id);
  const row = await tx(req, (c) => c.query('SELECT sp_shift_open($1,$2)',
    [courierId, num(req.body.vehicle_id, null)]).then((r) => r.rows[0]));
  res.status(201).json({ shift_id: Number(row.sp_shift_open) });
}));
app.post('/api/v1/shifts/:id/close', auth, allow('courier'), wrap(async (req, res) => {
  await tx(req, async (c) => {
    if (req.user.role === 'courier') {
      const own = await c.query('SELECT 1 FROM courier_shifts WHERE shift_id=$1 AND courier_id=$2',
        [req.params.id, req.user.courier_id]);
      if (!own.rows[0]) throw forbidden('Смена принадлежит другому курьеру');
    }
    await c.query('SELECT sp_shift_close($1,$2,$3)', [req.params.id, num(req.body.cash, 0), req.user.uid]);
  });
  await audit(req, 'CLOSE', 'courier_shifts', req.params.id, { cash: req.body.cash });
  res.json({ ok: true });
}));
app.get('/api/v1/shifts/current', auth, allow('courier'), wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query(`SELECT * FROM courier_shifts
      WHERE courier_id=$1 AND status='OPEN' ORDER BY started_at DESC LIMIT 1`,
    [req.user.courier_id]).then((r) => r.rows));
  res.json(rows[0] || null);
}));

// ------------------------------------------------------------- delivery ---
app.post('/api/v1/shipments/:tracking/deliver', auth, allow('courier'), wrap(async (req, res) => {
  const { confirmation_type, recipient_name, confirmation_code, cod_amount } = req.body || {};
  let photoUrl = req.body?.photo_url || null;
  let code = confirmation_code || null;
  if (code && String(code).startsWith('photo://')) { photoUrl = photoUrl || code; code = null; }
  if (code && String(code).length > 12) code = String(code).slice(0, 12);
  if (photoUrl && String(photoUrl).length > 300) photoUrl = String(photoUrl).slice(0, 300);
  const result = await tx(req, async (c) => {
    const sh = await c.query(`SELECT s.shipment_id, s.order_id, s.status_code, s.cod_amount,
             rs.stop_id, rs.route_id
        FROM shipments s LEFT JOIN route_stops rs USING (shipment_id)
       WHERE s.tracking_no=$1 ORDER BY rs.sequence_no LIMIT 1`, [req.params.tracking]);
    const row = sh.rows[0];
    if (!row) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    if (!row.stop_id) throw Object.assign(new Error('Отправление не включено в маршрут — POD недоступен'), { code: 'P0002' });
    if (req.user.role === 'courier' && !(await courierOwnsShipment(c, req.user.courier_id, row.shipment_id))) {
      throw forbidden('Отправление назначено другому курьеру');
    }
    if (row.status_code === 'DELIVERED' || row.status_code === 'CLOSED') {
      throw Object.assign(new Error('Отправление уже доставлено'), { code: 'check_violation' });
    }
    if (req.user.role === 'courier') {
      // Пошаговая стейт-машина и геозона завершения (не дальше 100 м от точки Б).
      const geo = await c.query(`SELECT s.arrived_dropoff_at, da.latitude::float8 AS lat, da.longitude::float8 AS lon
          FROM shipments s
          LEFT JOIN shipment_addresses sd ON sd.shipment_id=s.shipment_id AND sd.address_role='DELIVERY'
          LEFT JOIN addresses da ON da.address_id=sd.address_id
         WHERE s.shipment_id=$1`, [row.shipment_id]);
      const stage = geo.rows[0] || {};
      if (row.status_code === 'NEW') {
        throw Object.assign(new Error('Сначала отметьте «Забрал», затем подтверждайте доставку'), { code: 'check_violation' });
      }
      if (!stage.arrived_dropoff_at) {
        throw Object.assign(new Error('Сначала подтвердите прибытие в точку Б'), { code: 'check_violation' });
      }
      if (stage.lat != null && stage.lon != null) {
        const g = await c.query(`SELECT lat::float8 AS lat, lon::float8 AS lon FROM gps_points
            WHERE courier_id=$1 ORDER BY recorded_at DESC LIMIT 1`, [req.user.courier_id]);
        const pos = g.rows[0];
        const d = pos ? haversineKm(pos, { lat: Number(stage.lat), lon: Number(stage.lon) }) : null;
        if (d != null && d > 0.1) {
          throw Object.assign(new Error(
            `Заказ можно закрыть не дальше 100 м от точки доставки (сейчас ${Math.round(d * 1000)} м).`),
          { code: '22023' });
        }
      }
    }
    if (row.status_code === 'NEW') {
      throw Object.assign(new Error('Сначала отметьте «Забрал», затем подтверждайте доставку'), { code: 'check_violation' });
    }
    if (!['PICKED_UP', 'AT_WAREHOUSE', 'IN_ROUTE'].includes(row.status_code)) {
      throw Object.assign(new Error(`Нельзя доставить отправление в статусе ${row.status_code}`), { code: 'check_violation' });
    }
    const collect = num(cod_amount, row.cod_amount);
    if (Number(row.cod_amount) > 0 && Number(collect) < Number(row.cod_amount)) {
      throw Object.assign(new Error(`Наложенный платёж не может быть меньше ${row.cod_amount} ₽`), { code: '22023' });
    }
    const chain = row.status_code === 'IN_ROUTE' ? ['DELIVERED'] : ['IN_ROUTE', 'DELIVERED'];
    for (const status of chain) {
      await c.query('SELECT sp_change_shipment_status($1,$2,$3,$4)',
        [req.params.tracking, status, req.user.uid,
         status === 'IN_ROUTE' ? 'Курьер выехал к получателю' : 'Доставлено с POD']);
    }
    await c.query(`INSERT INTO delivery_confirmations
       (shipment_id, stop_id, confirmation_type, photo_url, recipient_name, confirmation_code, cod_collected)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [row.shipment_id, row.stop_id, confirmation_type || 'PHOTO', photoUrl,
       recipient_name || null, code, collect]);
    if (Number(collect) > 0) {
      const routeCourier = req.user.role === 'courier' ? req.user.courier_id
        : (await c.query('SELECT courier_id FROM routes WHERE route_id=$1', [row.route_id])).rows[0]?.courier_id || null;
      await c.query(`INSERT INTO cod_settlements
          (shipment_id, client_id, courier_id, collected_amount, commission_amount, status)
        SELECT $1, o.client_id, $2, $3, round($3 * 0.05, 2), 'COLLECTED'
          FROM orders o WHERE o.order_id = $4
           AND NOT EXISTS (SELECT 1 FROM cod_settlements cs
                            WHERE cs.shipment_id = $1 AND cs.status IN ('COLLECTED','SETTLED'))`,
        [row.shipment_id, routeCourier, collect, row.order_id]);
    }
    await c.query(`UPDATE route_stops SET stop_status='DONE', arrival_time=now() WHERE stop_id=$1`, [row.stop_id]);
    await c.query(`UPDATE shipments SET current_location='Доставлено' WHERE shipment_id=$1`, [row.shipment_id]);
    await c.query(`UPDATE orders o SET status='DONE', updated_at=now()
        WHERE o.order_id=$1 AND NOT EXISTS (
          SELECT 1 FROM shipments s WHERE s.order_id=$1
             AND s.status_code NOT IN ('DELIVERED','CLOSED','RETURN'))`, [row.order_id]);
    await closeRouteIfDone(c, row.route_id);
    return { shipment_id: row.shipment_id, route_id: row.route_id };
  });
  await audit(req, 'DELIVER', 'shipments', result.shipment_id, req.body);
  res.json({ ok: true, ...result });
}));

app.post('/api/v1/shipments/:tracking/fail', auth, allow('courier'), wrap(async (req, res) => {
  const status = String(req.body?.status || 'FAILED').toUpperCase();
  if (!['FAILED', 'RETURN'].includes(status)) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Недопустимый результат доставки: FAILED или RETURN' });
  }
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите причину недоставки' });
  const result = await tx(req, async (c) => {
    const sh = await c.query(`SELECT s.shipment_id, s.order_id, s.status_code, rs.stop_id, rs.route_id
        FROM shipments s LEFT JOIN route_stops rs USING (shipment_id)
       WHERE s.tracking_no=$1 ORDER BY rs.sequence_no LIMIT 1`, [req.params.tracking]);
    const row = sh.rows[0];
    if (!row) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    if (req.user.role === 'courier' && !(await courierOwnsShipment(c, req.user.courier_id, row.shipment_id))) {
      throw forbidden('Отправление назначено другому курьеру');
    }
    await c.query('SELECT sp_change_shipment_status($1,$2,$3,$4)',
      [req.params.tracking, status, req.user.uid, reason]);
    if (row.stop_id && status !== 'ON_HOLD') {
      const reasons = await c.query(`SELECT reason_id FROM failure_reasons
          WHERE reason_code = $1 OR reason_name = $2 ORDER BY reason_id LIMIT 1`,
        [String(req.body?.reason_code || 'NO_ANSWER').toUpperCase(), reason]);
      const reasonId = reasons.rows[0]?.reason_id || 1;
      await c.query(`UPDATE route_stops SET stop_status='FAILED', failure_reason_id=$2, arrival_time=now()
          WHERE stop_id=$1`, [row.stop_id, reasonId]);
      await closeRouteIfDone(c, row.route_id);
    }
    return { shipment_id: row.shipment_id, route_id: row.route_id, status };
  });
  await audit(req, 'FAIL', 'shipments', result.shipment_id, { status, reason });
  res.json({ ok: true, ...result });
}));

// ------------------------------------------------------------- finance ----
app.post('/api/v1/invoices/:no/payments', auth, allow('operator'), wrap(async (req, res) => {
  await tx(req, (c) => c.query('SELECT sp_invoice_register_payment($1,$2,$3,$4)',
    [req.params.no, num(req.body.amount), req.body.method || 'CASH', req.user.uid]));
  res.status(201).json({ ok: true });
}));

app.post('/api/v1/cod/:id/settle', auth, allow('operator'), wrap(async (req, res) => {
  const row = await tx(req, async (c) => {
    const r = await c.query(`UPDATE cod_settlements
       SET status='SETTLED', settled_at=now()
     WHERE settlement_id=$1 AND status='COLLECTED' RETURNING *`, [req.params.id]);
    if (!r.rows[0]) throw Object.assign(new Error('Расчёт COD не найден или уже перечислен'), { code: 'P0002' });
    return r.rows[0];
  });
  await audit(req, 'SETTLE', 'cod_settlements', req.params.id, row);
  res.json({ ok: true, settlement: row });
}));

app.post('/api/v1/claims/:id/decide', auth, allow('operator'), wrap(async (req, res) => {
  const row = await tx(req, (c) => c.query('SELECT sp_claim_decide($1,$2,$3,$4,$5)',
    [req.params.id, req.body.decision, num(req.body.amount, 0), req.user.uid, req.body.comment || null])
    .then((r) => r.rows[0]));
  await audit(req, 'DECIDE', 'claims', req.params.id, req.body);
  res.json({ compensation_id: Number(row.sp_claim_decide) });
}));
app.post('/api/v1/claims', auth, allow('operator', 'client'), wrap(async (req, res) => {
  const row = await tx(req, async (c) => {
    const sh = await c.query('SELECT shipment_id, order_id FROM shipments WHERE tracking_no=$1', [req.body.tracking_no]);
    if (!sh.rows[0]) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    const clientId = req.user.role === 'client' ? req.user.client_id : num(req.body.client_id);
    if (!clientId) throw Object.assign(new Error('Укажите клиента'), { code: '22023' });
    if (req.user.role === 'client') {
      const own = await c.query('SELECT 1 FROM orders WHERE order_id=$1 AND client_id=$2',
        [sh.rows[0].order_id, req.user.client_id]);
      if (!own.rows[0]) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    }
    const no = (await c.query("SELECT fn_next_number('ORDER') AS no")).rows[0].no;
    return c.query(`INSERT INTO claims (claim_no,shipment_id,client_id,claim_type_id,description,amount_claimed,created_by,status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'NEW') RETURNING *`,
      ['CLM-' + no.slice(4), sh.rows[0].shipment_id, clientId, num(req.body.claim_type_id, 1),
       req.body.description || '', num(req.body.amount_claimed, 0), req.user.uid]).then((r) => r.rows[0]);
  });
  res.status(201).json(row);
}));

// --------------------------------------------------------------- imports --
app.post('/api/v1/imports/:type', auth, allow('operator'), wrap(async (req, res) => {
  const type = String(req.params.type).toUpperCase();
  if (!['ORDERS', 'GPS', 'BANK', 'OTHER'].includes(type)) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Неизвестный тип импорта' });
  }
  const rows = (req.body.rows || []);
  const result = await tx(req, async (c) => {
    const b = await c.query(`INSERT INTO import_batches (import_type,file_name,rows_total,started_by)
       VALUES ($1,$2,$3,$4) RETURNING batch_id`, [type, req.body.file_name || 'api-upload.csv', rows.length, req.user.uid]);
    const id = Number(b.rows[0].batch_id);
    let loaded = 0; const errors = [];
    for (let i = 0; i < rows.length; i++) {
      try {
        if (type === 'GPS') {
          await c.query('SELECT sp_gps_point($1,$2,$3,$4,$5)',
            [num(rows[i].courier_id), num(rows[i].route_id, null), num(rows[i].lat), num(rows[i].lon), null]);
        } else if (type === 'ORDERS' && rows[i].client_id && rows[i].items) {
          await c.query('SELECT sp_order_create($1,$2,$3,$4)',
            [num(rows[i].client_id), req.user.uid, 'IMPORT', JSON.stringify(rows[i].items)]);
        } else {
          // демонстрационный матчинг: строка считается загруженной при заполненной сумме
          if (rows[i].amount === undefined) throw new Error('Отсутствует сумма');
        }
        loaded++;
      } catch (e) { errors.push({ line: i + 1, error: e.message }); }
    }
    await c.query('SELECT sp_import_finish($1,$2,$3,$4)', [id, loaded, errors.length, JSON.stringify(errors)]);
    return { batch_id: id, rows_total: rows.length, rows_loaded: loaded, rows_failed: errors.length, errors };
  });
  await audit(req, 'IMPORT', 'import_batches', result.batch_id, { type, ...result });
  res.status(201).json(result);
}));

// --------------------------------------------------------------- reports --
app.get('/api/v1/reports/sla', auth, allow('operator', 'dispatcher'), wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query('SELECT * FROM sp_report_sla($1,$2,$3)',
    [req.query.from || null, req.query.to || null, num(req.query.client_id, null)]).then((r) => r.rows));
  res.json({ data: rows });
}));
app.get('/api/v1/reports/:name', auth, allow('operator', 'dispatcher'), wrap(async (req, res) => {
  const views = { ar: 'v_ar_aging', couriers: 'v_courier_performance', claims: 'v_claims_quality', active: 'v_active_shipments',
    orders: 'v_active_shipments' };
  const view = views[req.params.name];
  if (!view) return res.status(404).json({ error: 'NOT_FOUND', message: 'Отчёт не найден' });
  const rows = await tx(req, (c) => c.query(`SELECT * FROM ${view} LIMIT 200`).then((r) => r.rows));
  res.json({ data: rows });
}));

// --------------------------------------------------------------- settings -
app.get('/api/v1/settings', auth, wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query('SELECT * FROM user_settings WHERE user_id=$1', [req.user.uid]).then((r) => r.rows));
  res.json(rows[0] || { theme: 'LIGHT', language: 'RU', date_format: 'DD.MM.YYYY', currency: 'RUB', page_size: 50, default_filters: {} });
}));
app.put('/api/v1/settings', auth, wrap(async (req, res) => {
  const b = req.body || {};
  const rows = await tx(req, (c) => c.query(`INSERT INTO user_settings
     (user_id,theme,language,date_format,currency,page_size,default_filters)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (user_id) DO UPDATE SET theme=excluded.theme, language=excluded.language,
       date_format=excluded.date_format, currency=excluded.currency,
       page_size=excluded.page_size, default_filters=excluded.default_filters, updated_at=now()
     RETURNING *`,
    [req.user.uid, b.theme || 'LIGHT', b.language || 'RU', b.date_format || 'DD.MM.YYYY',
     b.currency || 'RUB', num(b.page_size, 50), JSON.stringify(b.default_filters || {})]).then((r) => r.rows));
  res.json(rows[0]);
}));

app.get('/api/v1/health', (req, res) => res.json({ ok: true, service: 'skorokhod', time: new Date().toISOString() }));

// Публичное отслеживание заказа: без входа в систему. Если у получателя
// указан телефон — он обязателен (защита от перебора чужих заказов).
app.get('/api/v1/tracking/public/:no', wrap(async (req, res) => {
  const no = String(req.params.no || '').trim().toUpperCase();
  const phone = String(req.query.phone || '').replace(/[^\d+]/g, '');
  const rows = await pool.query(`SELECT s.tracking_no, s.status_code, st.status_name, s.updated_at,
          s.delivered_at, s.service_level,
          ap.street AS from_street, ap.building AS from_building,
          dp.street AS to_street, dp.building AS to_building,
          coalesce(sa.recipient_phone, dp.contact_phone) AS recipient_phone,
          (SELECT cu.full_name FROM route_stops rs JOIN routes r USING (route_id)
              JOIN couriers cu USING (courier_id)
            WHERE rs.shipment_id = s.shipment_id ORDER BY rs.stop_id DESC LIMIT 1) AS courier_name
      FROM shipments s
      LEFT JOIN shipment_statuses st USING (status_code)
      LEFT JOIN shipment_addresses sa ON sa.shipment_id=s.shipment_id AND sa.address_role='PICKUP'
      LEFT JOIN addresses ap ON ap.address_id=sa.address_id
      LEFT JOIN shipment_addresses sd ON sd.shipment_id=s.shipment_id AND sd.address_role='DELIVERY'
      LEFT JOIN addresses dp ON dp.address_id=sd.address_id
     WHERE s.tracking_no=$1`, [no]);
  const r = rows.rows[0];
  if (!r) return res.status(404).json({ error: 'NOT_FOUND', message: 'Заказ с таким трек-номером не найден' });
  const needPhone = String(r.recipient_phone || '').replace(/[^\d+]/g, '');
  if (needPhone && needPhone.length >= 10 && phone !== needPhone) {
    return res.status(403).json({ error: 'PHONE_REQUIRED', message: 'Укажите телефон получателя, чтобы увидеть заказ' });
  }
  res.json({
    tracking_no: r.tracking_no, status_code: r.status_code, status_name: r.status_name,
    updated_at: r.updated_at, delivered_at: r.delivered_at, service_level: r.service_level,
    from_street: r.from_street, from_building: r.from_building,
    street: r.to_street, building: r.to_building,
    courier_name: r.courier_name || null,
  });
}));

// ----------------------------------------------------- live tracking / ETA -
app.get('/api/v1/tracking/:no', auth, wrap(async (req, res) => {
  const result = await tx(req, async (c) => {
    const r = await c.query(`SELECT s.shipment_id, s.tracking_no, s.status_code, st.status_name,
        s.weight_kg, s.cod_amount, s.delivery_cost, s.sla_deadline, s.delivered_at,
        s.current_location, s.order_id, o.client_id, o.order_no, cl.name AS client_name,
        o.comment, s.courier_type, s.service_level, s.confirmation_code, s.zone_id, z.zone_name,
        s.arrived_pickup_at, s.picked_up_at, s.arrived_dropoff_at,
        s.cancel_reason, s.cancelled_at,
        r.route_no, r.route_id, r.status AS route_status, r.actual_start,
        cu.courier_id, cu.full_name AS courier_name, cu.phone AS courier_phone,
        a.latitude::float8 AS lat, a.longitude::float8 AS lon, a.city, a.street, a.building,
        ap.latitude::float8 AS from_lat, ap.longitude::float8 AS from_lon,
        ap.street AS from_street, ap.building AS from_building,
        ap.contact_name AS from_contact_name, ap.contact_phone AS from_contact_phone
      FROM shipments s
      JOIN orders o USING (order_id) JOIN clients cl USING (client_id)
      LEFT JOIN shipment_statuses st USING (status_code)
      LEFT JOIN delivery_zones z USING (zone_id)
      LEFT JOIN route_stops rs ON rs.shipment_id = s.shipment_id
      LEFT JOIN routes r ON r.route_id = rs.route_id
      LEFT JOIN couriers cu ON cu.courier_id = r.courier_id
      LEFT JOIN shipment_addresses sa ON sa.shipment_id = s.shipment_id AND sa.address_role = 'DELIVERY'
      LEFT JOIN addresses a ON a.address_id = sa.address_id
      LEFT JOIN shipment_addresses sap ON sap.shipment_id = s.shipment_id AND sap.address_role = 'PICKUP'
      LEFT JOIN addresses ap ON ap.address_id = sap.address_id
      WHERE s.tracking_no = $1`, [req.params.no]);
    if (!r.rows[0]) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    const sh = r.rows[0];
    if (req.user.role === 'client' && String(sh.client_id || '') !== String(req.user.client_id)) {
      // RLS уже отсекает чужие строки, дополнительно проверяем владельца
      const own = await c.query('SELECT 1 FROM orders WHERE order_id=$1 AND client_id=$2', [sh.order_id, req.user.client_id]);
      if (!own.rows[0]) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    }
    if (req.user.role === 'courier' && !(await courierOwnsShipment(c, req.user.courier_id, sh.shipment_id))) {
      throw Object.assign(new Error('Отправление не назначено курьеру'), { code: 'P0002' });
    }
    const gps = await c.query(`SELECT lat::float8, lon::float8, recorded_at FROM gps_points
        WHERE courier_id=$1 ORDER BY recorded_at DESC LIMIT 1`, [sh.courier_id || 0]);
    const hist = await c.query(`SELECT h.old_status, h.new_status, h.changed_at, h.comment, u.full_name
        FROM status_history h LEFT JOIN users u ON u.user_id = h.changed_by
        WHERE h.shipment_id=$1 ORDER BY h.changed_at DESC LIMIT 30`, [sh.shipment_id]);
    let etaMinutes = null;
    if (!sh.delivered_at && gps.rows[0] && sh.lat && sh.lon) {
      const toRad = (v) => v * Math.PI / 180;
      const dLat = toRad(sh.lat - Number(gps.rows[0].lat));
      const dLon = toRad(sh.lon - Number(gps.rows[0].lon));
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(Number(gps.rows[0].lat))) * Math.cos(toRad(sh.lat)) * Math.sin(dLon / 2) ** 2;
      const km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      etaMinutes = Math.max(1, Math.round(km / 25 * 60));
    }
    return { ...sh, gps: gps.rows[0] || null, history: hist.rows, eta_minutes: etaMinutes,
             sla_state: sh.sla_deadline && new Date(sh.sla_deadline) < new Date() && !sh.delivered_at ? 'OVERDUE' : 'OK' };
  });
  res.json(result);
}));

app.get('/api/v1/couriers/live', auth, allow('operator', 'dispatcher'), wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query(`SELECT cu.courier_id, cu.full_name, cu.status AS courier_status,
      r.route_id, r.route_no, r.status AS route_status, r.actual_start,
      sh.shift_id, sh.status AS shift_status,
      (SELECT count(*) FROM route_stops rs WHERE rs.route_id = r.route_id) AS stops,
      g.lat::float8 AS lat, g.lon::float8 AS lon, g.recorded_at
    FROM couriers cu
    LEFT JOIN routes r ON r.courier_id = cu.courier_id AND r.status IN ('PLANNED','IN_PROGRESS')
    LEFT JOIN courier_shifts sh ON sh.courier_id = cu.courier_id AND sh.status = 'OPEN'
    LEFT JOIN LATERAL (SELECT lat, lon, recorded_at FROM gps_points
        WHERE courier_id = cu.courier_id ORDER BY recorded_at DESC LIMIT 1) g ON true
    ORDER BY cu.courier_id`).then((r) => r.rows));
  res.json({ data: rows });
}));

app.get('/api/v1/notifications', auth, wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query(`SELECT h.history_id, s.tracking_no, h.new_status,
      h.changed_at, h.comment, u.full_name AS user_name
    FROM status_history h
    JOIN shipments s USING (shipment_id) JOIN orders o USING (order_id)
    LEFT JOIN users u ON u.user_id = h.changed_by
    WHERE current_setting('app.role', true) IN ('admin','operator','dispatcher')
       OR (current_setting('app.role', true) = 'client' AND o.client_id = nullif(current_setting('app.client_id', true),'')::bigint)
       OR (current_setting('app.role', true) = 'courier' AND EXISTS (
            SELECT 1 FROM route_stops rs JOIN routes r USING (route_id)
            WHERE rs.shipment_id = s.shipment_id
              AND r.courier_id = nullif(current_setting('app.courier_id',true),'')::bigint))
    ORDER BY h.changed_at DESC LIMIT 25`).then((r) => r.rows));
  res.json({ data: rows });
}));

// --------------------------------------------------------------- offers ---
app.get('/api/v1/offers', auth, allow('courier', 'dispatcher'), wrap(async (req, res) => {
  const rows = await tx(req, (c) => c.query(`SELECT o.offer_id, o.status, o.distance_km, o.created_at,
      o.expires_at,
      GREATEST(0, EXTRACT(EPOCH FROM (o.expires_at - now()))::int) AS seconds_left,
      GREATEST(0, EXTRACT(EPOCH FROM (coalesce(o.expires_at, o.created_at + interval '${OFFER_TTL_SECONDS} seconds') - now()))::int) AS expires_in_seconds,
      s.tracking_no, s.weight_kg, s.delivery_cost, s.cod_amount, s.courier_type,
      s.service_level, s.length_cm, s.width_cm, s.height_cm,
      cl.name AS client_name, o2.order_no,
      pa.city AS pickup_city, pa.street AS pickup_street, pa.building AS pickup_building,
      pa.latitude::float8 AS pickup_lat, pa.longitude::float8 AS pickup_lon,
      da.city AS delivery_city, da.street AS delivery_street, da.building AS delivery_building,
      da.latitude::float8 AS delivery_lat, da.longitude::float8 AS delivery_lon
    FROM courier_offers o
    JOIN shipments s USING (shipment_id)
    JOIN orders o2 USING (order_id)
    JOIN clients cl USING (client_id)
    LEFT JOIN shipment_addresses sa ON sa.shipment_id=s.shipment_id AND sa.address_role='PICKUP'
    LEFT JOIN addresses pa ON pa.address_id=sa.address_id
    LEFT JOIN shipment_addresses sb ON sb.shipment_id=s.shipment_id AND sb.address_role='DELIVERY'
    LEFT JOIN addresses da ON da.address_id=sb.address_id
    WHERE o.status='OFFERED'
      AND (current_setting('app.role',true) IN ('admin','dispatcher') OR o.courier_id = nullif(current_setting('app.courier_id',true),'')::bigint)
    ORDER BY o.created_at DESC`).then((r) => r.rows));
  res.json({ data: rows });
}));

app.post('/api/v1/offers/:id/accept', auth, allow('courier'), wrap(async (req, res) => {
  const result = await tx(req, async (c) => {
    const ofr = await c.query('SELECT * FROM courier_offers WHERE offer_id=$1 FOR UPDATE', [req.params.id]);
    const o = ofr.rows[0];
    if (!o) throw Object.assign(new Error('Предложение не найдено'), { code: 'P0002' });
    if (o.status !== 'OFFERED') throw Object.assign(new Error('Предложение уже обработано'), { code: 'check_violation' });
    if (req.user.role === 'courier' && Number(o.courier_id) !== req.user.courier_id) {
      throw Object.assign(new Error('Предложение адресовано другому курьеру'), { code: '42501' });
    }
    if (o.expires_at && new Date(o.expires_at) < new Date()) {
      await c.query("UPDATE courier_offers SET status='EXPIRED' WHERE offer_id=$1", [o.offer_id]);
      throw Object.assign(new Error('Время предложения истекло'), { code: 'check_violation' });
    }
    // Проверка лимитов транспорта курьера: вес, габариты и радиус.
    const cq = await c.query(`SELECT c.transport_mode, g.lat::float8 AS lat, g.lon::float8 AS lon
        FROM couriers c
        LEFT JOIN LATERAL (SELECT lat, lon FROM gps_points
          WHERE courier_id=c.courier_id ORDER BY recorded_at DESC LIMIT 1) g ON true
       WHERE c.courier_id=$1`, [o.courier_id]);
    const mode = String(cq.rows[0]?.transport_mode || 'FOOT').toUpperCase();
    const ship = await c.query(`SELECT s.shipment_id, s.zone_id, s.tracking_no, s.weight_kg, s.volume_m3,
            s.courier_type, s.service_level,
            ap.latitude::float8 AS pickup_lat, ap.longitude::float8 AS pickup_lon
        FROM shipments s
        LEFT JOIN shipment_addresses sa ON sa.shipment_id=s.shipment_id AND sa.address_role='PICKUP'
        LEFT JOIN addresses ap ON ap.address_id=sa.address_id
       WHERE s.shipment_id=$1`, [o.shipment_id]);
    const sh = ship.rows[0];
    if (!sh) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    if (TRANSPORT_RANK[mode] < TRANSPORT_RANK[String(sh.courier_type || 'FOOT').toUpperCase()]) {
      throw Object.assign(new Error('Заказ не подходит вашему транспорту по весу или габаритам'), { code: '22023' });
    }
    const pos = cq.rows[0];
    const dist = haversineKm(pos, { lat: sh.pickup_lat, lon: sh.pickup_lon });
    if (dist != null && dist > TRANSPORT_RADIUS_KM[mode]) {
      throw Object.assign(new Error(`Точка А дальше ${TRANSPORT_RADIUS_KM[mode]} км — не по вашему транспорту`),
        { code: '22023' });
    }
    await c.query("UPDATE courier_offers SET status='ACCEPTED', responded_at=now() WHERE offer_id=$1", [o.offer_id]);
    const no = (await c.query("SELECT fn_next_number('ROUTE') AS no")).rows[0].no;
    const veh = await c.query('SELECT vehicle_id FROM vehicles WHERE courier_id=$1 AND status=\'ACTIVE\' ORDER BY vehicle_id LIMIT 1', [o.courier_id]);
    const active = await c.query(`SELECT r.route_id, r.route_no, r.vehicle_id,
        coalesce(v.capacity_kg, 1e9) AS cap_kg, coalesce(v.capacity_m3, 1e9) AS cap_m3,
        coalesce((SELECT sum(s.weight_kg) FROM route_stops rs JOIN shipments s USING (shipment_id)
                   WHERE rs.route_id=r.route_id), 0) AS load_kg,
        coalesce((SELECT sum(s.volume_m3) FROM route_stops rs JOIN shipments s USING (shipment_id)
                   WHERE rs.route_id=r.route_id), 0) AS load_m3,
        (SELECT count(*)::int FROM route_stops rs
          WHERE rs.route_id=r.route_id AND rs.stop_status IN ('PLANNED','ARRIVED')) AS open_stops
      FROM routes r LEFT JOIN vehicles v USING (vehicle_id)
      WHERE r.courier_id=$1 AND r.status IN ('PLANNED','IN_PROGRESS')
      ORDER BY CASE r.status WHEN 'IN_PROGRESS' THEN 0 ELSE 1 END, r.route_id DESC LIMIT 1`, [o.courier_id]);
    // Присоединять новый заказ к действующему маршруту можно только если в нём ещё есть
    // незакрытые точки: маршрут без открытых точек должен быть завершён, а не «оживать».
    const fits = active.rows[0]
      && Number(active.rows[0].open_stops) > 0
      && Number(active.rows[0].load_kg) + Number(ship.rows[0].weight_kg) <= Number(active.rows[0].cap_kg)
      && Number(active.rows[0].load_m3) + Number(ship.rows[0].volume_m3) <= Number(active.rows[0].cap_m3);
    let route;
    if (fits) {
      // курьер уже в маршруте — добавляем заказ в него, а не создаём новый
      await c.query('SELECT sp_route_assign_shipment($1,$2,$3)',
        [active.rows[0].route_id, ship.rows[0].tracking_no, req.user.uid]);
      route = await c.query(`UPDATE routes SET status='IN_PROGRESS',
          actual_start=coalesce(actual_start,now()),
          vehicle_id=coalesce(vehicle_id,$2),
          total_weight_kg=coalesce(total_weight_kg,0)+$3
        WHERE route_id=$1 RETURNING *`,
        [active.rows[0].route_id, veh.rows[0]?.vehicle_id || null, ship.rows[0].weight_kg]);
    } else {
      route = await c.query(`INSERT INTO routes
        (route_no,courier_id,vehicle_id,zone_id,route_date,planned_start,actual_start,status,total_weight_kg)
        VALUES ($1,$2,$3,$4,current_date,now(),now(),'IN_PROGRESS',$5) RETURNING *`,
        [no, o.courier_id, veh.rows[0]?.vehicle_id || null, ship.rows[0]?.zone_id || 1, ship.rows[0].weight_kg]);
      await c.query(`INSERT INTO route_stops (route_id,shipment_id,sequence_no,planned_time,stop_status)
        VALUES ($1,$2,1,now(),'PLANNED')`, [route.rows[0].route_id, o.shipment_id]);
    }
    await c.query(`UPDATE orders SET status='IN_WORK', updated_at=now()
        WHERE order_id=(SELECT order_id FROM shipments WHERE shipment_id=$1)
          AND status IN ('NEW','ACCEPTED')`, [o.shipment_id]);
    return route.rows[0];
  });
  await audit(req, 'ACCEPT', 'courier_offers', req.params.id, result);
  res.status(201).json(result);
}));

app.post('/api/v1/offers/:id/reject', auth, allow('courier'), wrap(async (req, res) => {
  const next = await tx(req, async (c) => {
    const ofr = await c.query('SELECT * FROM courier_offers WHERE offer_id=$1 FOR UPDATE', [req.params.id]);
    const o = ofr.rows[0];
    if (!o) throw Object.assign(new Error('Предложение не найдено'), { code: 'P0002' });
    if (req.user.role === 'courier' && Number(o.courier_id) !== req.user.courier_id) {
      throw Object.assign(new Error('Предложение адресовано другому курьеру'), { code: '42501' });
    }
    await c.query("UPDATE courier_offers SET status='REJECTED', responded_at=now() WHERE offer_id=$1", [o.offer_id]);
    const ord = await c.query('SELECT order_id FROM shipments WHERE shipment_id=$1', [o.shipment_id]);
    const next = ord.rows[0] ? await offerNearestCourier(c, ord.rows[0].order_id, o.courier_id) : [];
    return { rejected: Number(o.offer_id), next };
  });
  res.json({ ok: true, rejected: next.rejected });
}));

// Курьер закончил заказ (или отказался) — сразу предлагаем ему следующий
// свободный заказ, чтобы он не искал его сам.
app.get('/api/v1/couriers/me/next-offer', auth, allow('courier'), wrap(async (req, res) => {
  const courierId = req.user.role === 'courier' ? req.user.courier_id : num(req.query.courier_id);
  if (!courierId) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите курьера' });
  const offer = await tx(req, (c) => offerWaitingToCourier(c, courierId));
  res.json({ offer });
}));

// ----------------------------------------------------------- support chat --
function canSeeThread(user, row) {
  if (['admin', 'operator'].includes(user.role)) return true;
  return user.role === 'client' && Number(row.client_id) === Number(user.client_id);
}

app.get('/api/v1/support/threads', auth, wrap(async (req, res) => {
  const data = await tx(req, async (c) => {
    const rows = await c.query(`SELECT t.thread_id, t.client_id, cl.name AS client_name,
            t.order_id, o.order_no, t.subject, t.status, t.created_at, t.updated_at,
            (SELECT count(*)::int FROM support_messages m
              WHERE m.thread_id=t.thread_id AND m.sender_role='client' AND m.read_at IS NULL) AS unread_client,
            (SELECT count(*)::int FROM support_messages m
              WHERE m.thread_id=t.thread_id AND m.sender_role<>'client' AND m.read_at IS NULL) AS unread_staff,
            (SELECT m.body FROM support_messages m WHERE m.thread_id=t.thread_id
              ORDER BY m.created_at DESC LIMIT 1) AS last_message
        FROM support_threads t
        JOIN clients cl USING (client_id)
        LEFT JOIN orders o USING (order_id)
       WHERE ($1 = 'client' AND t.client_id = $2) OR $1 IN ('admin','operator')
       ORDER BY t.updated_at DESC
       LIMIT 200`, [req.user.role, req.user.client_id]).then((r) => r.rows);
    return rows;
  });
  res.json({ data });
}));

app.post('/api/v1/support/threads', auth, allow('client', 'operator'), wrap(async (req, res) => {
  const b = req.body || {};
  const clientId = req.user.role === 'client' ? req.user.client_id : num(b.client_id);
  if (!clientId) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите клиента' });
  const subject = String(b.subject || 'Обращение в поддержку').slice(0, 200);
  const body = String(b.message || '').trim();
  if (!body) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Введите сообщение' });
  const row = await tx(req, async (c) => {
    let orderId = num(b.order_id);
    if (!orderId && b.order_no) {
      const o = await c.query('SELECT order_id FROM orders WHERE order_no=$1', [b.order_no]);
      orderId = o.rows[0]?.order_id || null;
    }
    const t = await c.query(`INSERT INTO support_threads (client_id, order_id, subject, created_by)
        VALUES ($1,$2,$3,$4) RETURNING *`, [clientId, orderId || null, subject, req.user.uid]);
    const thread = t.rows[0];
    await c.query(`INSERT INTO support_messages (thread_id, sender_id, sender_role, body)
        VALUES ($1,$2,$3,$4)`, [thread.thread_id, req.user.uid, req.user.role, body]);
    return thread;
  });
  await audit(req, 'SUPPORT_OPEN', 'support_threads', row.thread_id).catch(() => {});
  res.status(201).json(row);
}));

app.get('/api/v1/support/threads/:id', auth, wrap(async (req, res) => {
  const data = await tx(req, async (c) => {
    const t = await c.query(`SELECT t.*, cl.name AS client_name, o.order_no
        FROM support_threads t JOIN clients cl USING (client_id)
        LEFT JOIN orders o USING (order_id) WHERE t.thread_id=$1`, [num(req.params.id)]);
    const thread = t.rows[0];
    if (!thread) throw Object.assign(new Error('Обращение не найдено'), { code: 'P0002' });
    if (!canSeeThread(req.user, thread)) throw forbidden('Обращение другого клиента');
    const messages = await c.query(`SELECT m.message_id, m.thread_id, m.sender_role, m.body,
            m.created_at, u.full_name AS sender_name
        FROM support_messages m LEFT JOIN users u ON u.user_id=m.sender_id
       WHERE m.thread_id=$1 ORDER BY m.created_at`, [thread.thread_id]);
    await c.query(`UPDATE support_messages SET read_at=now()
        WHERE thread_id=$1 AND read_at IS NULL
          AND (($2='client' AND sender_role<>'client') OR ($2<>'client' AND sender_role='client'))`,
      [thread.thread_id, req.user.role]);
    return { thread, messages: messages.rows };
  });
  res.json(data);
}));

app.post('/api/v1/support/threads/:id/messages', auth, wrap(async (req, res) => {
  const body = String(req.body?.body || req.body?.message || '').trim();
  if (!body) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Введите сообщение' });
  const row = await tx(req, async (c) => {
    const t = await c.query('SELECT * FROM support_threads WHERE thread_id=$1', [num(req.params.id)]);
    const thread = t.rows[0];
    if (!thread) throw Object.assign(new Error('Обращение не найдено'), { code: 'P0002' });
    if (!canSeeThread(req.user, thread)) throw forbidden('Обращение другого клиента');
    if (thread.status === 'CLOSED') throw Object.assign(new Error('Обращение закрыто'), { code: '22023' });
    const m = await c.query(`INSERT INTO support_messages (thread_id, sender_id, sender_role, body)
        VALUES ($1,$2,$3,$4) RETURNING *`, [thread.thread_id, req.user.uid, req.user.role, body.slice(0, 4000)]);
    await c.query('UPDATE support_threads SET updated_at=now() WHERE thread_id=$1', [thread.thread_id]);
    return m.rows[0];
  });
  res.status(201).json(row);
}));

app.post('/api/v1/support/threads/:id/close', auth, allow('operator', 'client'), wrap(async (req, res) => {
  const row = await tx(req, async (c) => {
    const t = await c.query('SELECT * FROM support_threads WHERE thread_id=$1', [num(req.params.id)]);
    const thread = t.rows[0];
    if (!thread) throw Object.assign(new Error('Обращение не найдено'), { code: 'P0002' });
    if (!canSeeThread(req.user, thread)) throw forbidden('Обращение другого клиента');
    const r = await c.query(`UPDATE support_threads SET status='CLOSED', updated_at=now()
        WHERE thread_id=$1 RETURNING *`, [thread.thread_id]);
    return r.rows[0];
  });
  res.json(row);
}));

// --------------------------------------------------------- tariff settings --
app.get('/api/v1/pricing', auth, wrap(async (req, res) => {
  const data = await tx(req, async (c) => {
    const settings = await c.query('SELECT * FROM pricing_settings WHERE id LIMIT 1');
    const conditions = await c.query('SELECT * FROM city_conditions WHERE id LIMIT 1');
    const holidays = await c.query(`SELECT holiday_date, name FROM holidays
        WHERE holiday_date >= current_date ORDER BY holiday_date LIMIT 20`);
    const zones = await c.query(`SELECT zone_id, zone_code, zone_name, coefficient,
            min_lat::float8 min_lat, max_lat::float8 max_lat,
            min_lon::float8 min_lon, max_lon::float8 max_lon,
            center_lat::float8 center_lat, center_lon::float8 center_lon
        FROM delivery_zones WHERE active AND min_lat IS NOT NULL ORDER BY zone_code`);
    return { settings: settings.rows[0], conditions: conditions.rows[0],
      holidays: holidays.rows, zones: zones.rows };
  });
  res.json(data);
}));

app.put('/api/v1/pricing', auth, allow('operator'), wrap(async (req, res) => {
  const b = req.body || {};
  const data = await tx(req, async (c) => {
    const s = await c.query(`UPDATE pricing_settings SET
          base_price = coalesce($1, base_price),
          weekend_coef = coalesce($2, weekend_coef),
          holiday_coef = coalesce($3, holiday_coef),
          bad_weather_coef = coalesce($4, bad_weather_coef),
          high_demand_coef = coalesce($5, high_demand_coef),
          low_demand_coef = coalesce($6, low_demand_coef),
          express_multiplier = coalesce($7, express_multiplier),
          updated_at = now()
        WHERE id RETURNING *`,
      [num(b.base_price), num(b.weekend_coef), num(b.holiday_coef), num(b.bad_weather_coef),
        num(b.high_demand_coef), num(b.low_demand_coef), num(b.express_multiplier)]);
    if (typeof b.bad_weather === 'boolean') {
      await c.query('UPDATE city_conditions SET bad_weather=$1, updated_at=now() WHERE id', [b.bad_weather]);
    }
    if (Array.isArray(b.zones)) {
      for (const z of b.zones) {
        if (!z || z.zone_id == null || z.coefficient == null) continue;
        await c.query('UPDATE delivery_zones SET coefficient=$2 WHERE zone_id=$1',
          [num(z.zone_id), num(z.coefficient)]);
      }
    }
    const cond = await c.query('SELECT * FROM city_conditions WHERE id LIMIT 1');
    return { settings: s.rows[0], conditions: cond.rows[0] };
  });
  await audit(req, 'UPDATE', 'pricing_settings', 1, b).catch(() => {});
  res.json(data);
}));

// --------------------------------------------------------- геокодирование -
// Подсказки адресов: сервер ходит в Nominatim (OpenStreetMap) от имени
// приложения, кеширует результаты в памяти и сам добавляет район по
// координатам. Если интернет недоступен — отдаёт ближайшие адреса из базы.

const GEO_TTL_MS = 10 * 60 * 1000;
const geoCache = new Map();
function geoCacheGet(key) {
  const hit = geoCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > GEO_TTL_MS) { geoCache.delete(key); return null; }
  return hit.value;
}
function geoCacheSet(key, value) {
  if (geoCache.size > 500) geoCache.delete(geoCache.keys().next().value);
  geoCache.set(key, { at: Date.now(), value });
}
async function nominatim(pathAndQuery) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch('https://nominatim.openstreetmap.org' + pathAndQuery, {
      signal: ctrl.signal, redirect: 'follow',
      headers: {
        'User-Agent': 'Skorokhod-Courier-IS/1.0 (course project; contact: admin@skorokhod2026.duckduckgo.org)',
        'Accept-Language': 'ru',
        Accept: 'application/json',
      },
    });
    if (!r.ok) throw new Error('Nominatim ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

function addressParts(a, fallbackCity) {
  // Nominatim возвращает дом в house_number, но у части объектов дом лежит в
  // name («1А»), а улица — в address.pedestrian/road: учитываем оба варианта.
  const addr = a.address || {};
  const city = addr.city || addr.town || addr.village || addr.municipality || addr.county || fallbackCity || 'Москва';
  const nameIsHouse = /^\d+[А-Яа-яA-Za-z]?\/?\d*$/.test(String(a.name || '').trim());
  const street = addr.road || addr.pedestrian || addr.footway || addr.square
    || (nameIsHouse ? '' : (addr.neighbourhood || a.name || ''));
  const building = addr.house_number || (nameIsHouse ? a.name : '');
  const district = addr.city_district || addr.suburb || addr.borough || addr.quarter || '';
  return { city, street, building, district,
    lat: Number(Number(a.lat).toFixed(6)), lon: Number(Number(a.lon).toFixed(6)),
    display: a.display_name || '' };
}

async function zoneNameFor(c, lat, lon) {
  try {
    const r = await c.query('SELECT fn_zone_for_point($1,$2) AS zone_id', [lat, lon]);
    const z = await c.query('SELECT zone_name, coefficient FROM delivery_zones WHERE zone_id=$1', [r.rows[0].zone_id]);
    return { zone_id: Number(r.rows[0].zone_id), zone_name: z.rows[0]?.zone_name || null,
      zone_coefficient: z.rows[0]?.coefficient == null ? null : Number(z.rows[0].coefficient) };
  } catch { return { zone_id: null, zone_name: null, zone_coefficient: null }; }
}

app.get('/api/v1/geo/suggest', auth, wrap(async (req, res) => {
  const city = String(req.query.city || 'Москва').slice(0, 60);
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (q.length < 2) return res.json({ data: [], source: 'empty' });
  const key = ('s|' + city + '|' + q).toLowerCase();
  const cached = geoCacheGet(key);
  if (cached) return res.json(cached);
  let data = [];
  let source = 'osm';
  try {
    // Nominatim запрещает смешивать структурные параметры (city) и q —
    // поэтому город передаётся частью строки запроса.
    const url = `/search?format=jsonv2&addressdetails=1&limit=7&countrycodes=ru&accept-language=ru&q=${encodeURIComponent(city + ' ' + q)}`;
    const arr = await nominatim(url);
    data = (Array.isArray(arr) ? arr : [])
      .map((a) => addressParts(a, city))
      .filter((a) => a.street || a.display);
  } catch { source = 'osm'; }
  if (!data.length && source !== 'osm') {
    // Запасной источник — адреса из базы (если OSM недоступен).
    source = 'db';
    try {
      const like = '%' + q.toLowerCase() + '%';
      const r = await pool.query(`SELECT DISTINCT ON (a.city, a.street, a.building)
              a.city, a.street, a.building, z.zone_name,
              a.latitude::float8 AS lat, a.longitude::float8 AS lon
          FROM addresses a LEFT JOIN delivery_zones z USING (zone_id)
         WHERE lower(a.street) LIKE $1 OR lower(coalesce(a.building,'')) LIKE $1
            OR lower(a.city || ', ' || a.street) LIKE $1
         ORDER BY a.city, a.street, a.building LIMIT 14`, [like]);
      const cityLow = city.toLowerCase();
      data = r.rows
        .sort((x, y) => (String(y.city).toLowerCase() === cityLow) - (String(x.city).toLowerCase() === cityLow))
        .slice(0, 7)
        .map((x) => ({ city: x.city, street: x.street, building: x.building || '',
          district: x.zone_name || '', lat: x.lat, lon: x.lon,
          display: [x.city, x.street, x.building].filter(Boolean).join(', ') }));
    } catch { data = []; }
  }
  // Если OSM не нашёл улицу (например, её нет в OSM), показываем адреса из
  // базы, чтобы клиент не остался без подсказки.
  if (!data.length && source === 'osm') {
    const qLow = q.toLowerCase();
    const r = await pool.query(`SELECT DISTINCT ON (a.city, a.street, a.building)
            a.city, a.street, a.building, z.zone_name, a.latitude::float8 AS lat, a.longitude::float8 AS lon
        FROM addresses a LEFT JOIN delivery_zones z USING (zone_id)
       WHERE lower(a.street) LIKE $1 ORDER BY a.city, a.street, a.building LIMIT 7`,
    ['%' + qLow + '%']).catch(() => ({ rows: [] }));
    if (r.rows.length) {
      data = r.rows.map((x) => ({ city: x.city, street: x.street, building: x.building || '',
        district: x.zone_name || '', lat: x.lat, lon: x.lon,
        display: [x.city, x.street, x.building].filter(Boolean).join(', ') }));
      source = 'db';
    }
  }
  const out = { data, source };
  geoCacheSet(key, out);
  res.json(out);
}));

app.get('/api/v1/geo/reverse', auth, wrap(async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите координаты lat и lon' });
  }
  const key = 'r|' + lat.toFixed(5) + '|' + lon.toFixed(5);
  const cached = geoCacheGet(key);
  if (cached) return res.json(cached);
  const result = await tx(req, async (c) => {
    let addr = null;
    let source = 'osm';
    try {
      const a = await nominatim(`/reverse?format=jsonv2&addressdetails=1&accept-language=ru&zoom=18&lon=${lon}&lat=${lat}`);
      if (a && !a.error) addr = addressParts(a, 'Москва');
    } catch { source = 'db'; }
    if (!addr) {
      const r = await c.query(`SELECT city, street, building, latitude::float8 AS lat, longitude::float8 AS lon
          FROM addresses WHERE latitude IS NOT NULL AND longitude IS NOT NULL
         ORDER BY ((latitude - $1)^2 + (longitude - $2)^2) LIMIT 1`, [lat, lon]);
      const x = r.rows[0];
      if (x) addr = { city: x.city, street: x.street, building: x.building || '', district: '',
        lat: Number(x.lat), lon: Number(x.lon), display: [x.city, x.street, x.building].filter(Boolean).join(', ') };
    }
    const zone = await zoneNameFor(c, lat, lon);
    return { geo: addr, zone, source, query: { lat, lon } };
  });
  geoCacheSet(key, result);
  res.json(result);
}));

// Пересчёт района по заявке: адрес правится вручную через /orders (см. ниже).
app.get('/api/v1/zones/heatmap', auth, wrap(async (req, res) => {
  const data = await tx(req, async (c) => {
    const rows = await c.query(`SELECT z.zone_id, z.zone_code, z.zone_name, z.coefficient,
            z.min_lat::float8 min_lat, z.max_lat::float8 max_lat,
            z.min_lon::float8 min_lon, z.max_lon::float8 max_lon,
            z.center_lat::float8 center_lat, z.center_lon::float8 center_lon,
            (SELECT count(*)::int FROM shipments s WHERE s.zone_id=z.zone_id
               AND s.status_code IN ('NEW','PICKED_UP','IN_ROUTE','AT_WAREHOUSE')) AS demand
        FROM delivery_zones z
       WHERE z.active AND z.min_lat IS NOT NULL
       ORDER BY z.coefficient DESC, z.zone_code`).then((r) => r.rows);
    const coefs = rows.map((r) => Number(r.coefficient));
    const min = coefs.length ? Math.min(...coefs) : 1;
    const max = coefs.length ? Math.max(...coefs) : 1;
    return rows.map((r) => {
      const coef = Number(r.coefficient);
      const heat = max > min ? (coef - min) / (max - min) : 0.5;
      return { ...r, coefficient: coef, heat: Math.round(heat * 100) / 100,
        color: `hsl(${Math.round(55 - heat * 55)}, 92%, 58%)` };
    });
  });
  res.json({ data });
}));

app.get('/api/v1/:resource', auth, wrap(async (req, res) => {
  const def = REG[req.params.resource];
  if (!def) return res.status(404).json({ error: 'NOT_FOUND', message: 'Реестр не найден' });
  if (!def.roles.includes(req.user.role)) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Реестр недоступен вашей роли' });
  }
  const page = Math.max(1, num(req.query.page, 1));
  const size = Math.min(200, Math.max(1, num(req.query.size, 50)));
  const where = [];
  const values = [];
  const add = (sql, value) => { values.push(value); where.push(sql.replace(/\?/g, '$' + values.length)); };

  if (req.query.q && def.search.length) {
    const like = '%' + String(req.query.q).toLowerCase() + '%';
    add('(' + def.search.map((c) => `lower(coalesce(${c}::text,'')) LIKE ?`).join(' OR ') + ')', like);
  }
  for (const [param, column] of Object.entries(def.filters)) {
    if (req.query[param] !== undefined && req.query[param] !== '') add(column + ' = ?', req.query[param]);
  }
  let sql = def.sql;
  // scope добавляется как условие в WHERE ниже
  const scope = def.scope ? (def.scope(req.user) || '') : '';
  if (scope) where.push(scope.replace(/^\s*AND\s*/i, ''));

  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  const sortCol = def.sort.includes(req.query.sort) ? req.query.sort : def.sort[0];
  const dir = String(req.query.dir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  sql += ` ORDER BY ${sortCol} ${dir} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`;
  values.push(size, (page - 1) * size);

  const rows = await tx(req, (c) => c.query(sql, values).then((r) => r.rows));
  res.json({ data: rows, page, size, count: rows.length });
}));


// ------------------------------------------------- Courier Pro API -------
registerCourierPro(app, { auth, allow, tx, audit, wrap, num, courierOwnsShipment,
  courierOwnsRoute, closeRouteIfDone, offerNearestCourier, offerWaitingToCourier,
  haversineKm, forbidden, offerTtlSeconds: OFFER_TTL_SECONDS });

// ------------------------------------------------------------ static / SPA -
const webDir = path.join(__dirname, '..', 'web');
const mobileDir = path.join(__dirname, '..', 'mobile');
app.use('/web', express.static(webDir));
app.use('/m', express.static(mobileDir));
app.use('/vendor/leaflet', express.static(path.join(__dirname, '..', 'node_modules', 'leaflet', 'dist')));
app.get('/', (req, res) => res.redirect('/web/'));

app.use((err, req, res, next) => {
  const [status, error, message] = sqlError(err);
  res.status(status).json({ error, message });
});

ensureSecuritySchema().finally(() => {
  app.listen(PORT, () => {
    console.log(`СкороХод API: http://localhost:${PORT}`);
    console.log(`Веб-кабинет:  http://localhost:${PORT}/web/`);
    console.log(`Курьеру:      http://localhost:${PORT}/m/`);
  });
});

module.exports = { app, pool };
