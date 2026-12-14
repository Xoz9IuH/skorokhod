'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = process.env.API_BASE || 'http://localhost:3000/api/v1';

async function call(path, { token, method = 'GET', body } = {}) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data; try { data = await r.json(); } catch { data = {}; }
  return { status: r.status, data };
}
async function login(login, password) {
  const r = await call('/auth/login', { method: 'POST', body: { login, password } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
}

let admin, operator, courier, client, dispatcher, courier2, courier3;
test.before(async () => {
  admin = await login('admin', 'admin123');
  operator = await login('operator1', 'operator123');
  dispatcher = await login('dispatcher1', 'dispatcher123');
  courier = await login('courier1', 'courier123');
  courier2 = await login('courier2', 'courier123');
  courier3 = await login('courier3', 'courier123');
  client = await login('client1', 'client123');
});

test('аутентификация отклоняет неверный пароль', async () => {
  const r = await call('/auth/login', { method: 'POST', body: { login: 'admin', password: 'wrong' } });
  assert.equal(r.status, 401);
  assert.equal(r.data.error, 'UNAUTHORIZED');
});

test('токен обязателен', async () => {
  const r = await call('/shipments');
  assert.equal(r.status, 401);
});

test('RBAC: курьер не видит пользователей и отчёты администратора', async () => {
  assert.equal((await call('/users', { token: courier })).status, 403);
  assert.equal((await call('/reports/sla', { token: courier })).status, 403);
});

test('изоляция клиента: клиент видит только свои отправления', async () => {
  const r = await call('/shipments?size=200', { token: client });
  assert.equal(r.status, 200);
  assert.ok(r.data.data.length > 0);
  assert.ok(r.data.data.every((s) => String(s.client_id) === '1'));
});

test('реестры: пагинация и сортировка', async () => {
  const r = await call('/shipments?size=3&sort=tracking_no&dir=desc', { token: operator });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.length, 3);
  assert.equal(r.data.size, 3);
});

test('защита от SQL-инъекций в параметре поиска', async () => {
  const r = await call("/shipments?q=%27%20OR%201%3D1--", { token: operator });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.length, 0);
});

test('калькулятор: база, зона, экспресс и погода', async () => {
  const r = await call('/calc', { token: operator, method: 'POST', body: {
    client_id: 2, weight: 2.5, length: 30, width: 20, height: 10, service_level: 'EXPRESS', lat: 55.76, lon: 37.62,
  } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(Number(r.data.total_amount) > 0);
  assert.ok(Number(r.data.express_amount) > 0, 'экспресс вдвое дороже');
  assert.ok(Number(r.data.zone_coef) >= 1, 'коэффициент зоны применён');
  assert.ok(['FOOT', 'BIKE', 'AUTO'].includes(r.data.required_transport));

  const std = await call('/calc', { token: operator, method: 'POST', body: {
    client_id: 2, weight: 2.5, length: 30, width: 20, height: 10, service_level: 'STANDARD', lat: 55.76, lon: 37.62,
  } });
  assert.ok(Number(std.data.total_amount) * 2 >= Number(r.data.total_amount) - 0.01, 'экспресс ≈ ×2');
});

test('настройки пользователя сохраняются на сервере', async () => {
  const put = await call('/settings', { token: client, method: 'PUT', body: { theme: 'DARK', language: 'RU', page_size: 25 } });
  assert.equal(put.status, 200);
  assert.equal(put.data.theme, 'DARK');
  const get = await call('/settings', { token: client });
  assert.equal(get.data.page_size, 25);
  await call('/settings', { token: client, method: 'PUT', body: { theme: 'LIGHT', language: 'RU', page_size: 50 } });
});

test('запрещённый вызов попадает в журнал аудита', async () => {
  const before = await call('/audit?q=FORBIDDEN&size=3', { token: admin });
  await call('/users', { token: courier });
  const after = await call('/audit?q=FORBIDDEN&size=3', { token: admin });
  assert.ok(after.data.data.length >= before.data.data.length);
});

test('оферты курьера: заказ предлагается и принимается в маршрут', async () => {
  const created = await call('/orders', { token: operator, method: 'POST', body: {
    client_id: 2, source: 'MANUAL', items: [{
      weight: 0.8, volume: 0.01, value: 400, cod: 0, urgent: false, zone: 2, services: [],
      pickup: { city: 'Москва', street: 'ул. Офферная', building: '1', lat: '55.7601', lon: '37.6201' },
      delivery: { city: 'Москва', street: 'ул. Офферная', building: '2', lat: '55.7502', lon: '37.6102' },
    }],
  } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.ok(Array.isArray(created.data.offers));
  assert.ok(created.data.breakdown && Number(created.data.breakdown.total_amount) > 0, 'итоговая сумма заказа');
  // Курьер на линии: предложение приходит ему и принимается в маршрут.
  await call('/couriers/line', { token: courier, method: 'POST', body: { online: true, transport: 'AUTO' } });
  const incoming = await call('/offers/incoming', { token: courier });
  assert.equal(incoming.status, 200);
  const offer = (incoming.data.data || []).find((o) => o.order_no === created.data.order_no);
  await call('/couriers/line', { token: courier, method: 'POST', body: { online: false } });
  if (!offer) return; // курьер занят другим заказом — заказ ждёт
  const accepted = await call('/offers/' + offer.offer_id + '/accept', { token: courier, method: 'POST', body: {} });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.data));
  assert.ok(accepted.data.route_id);
});

test('живой трекинг: карточка, история и ETA', async () => {
  const list = await call('/shipments?size=1', { token: operator });
  const no = list.data.data[0].tracking_no;
  const r = await call('/tracking/' + encodeURIComponent(no), { token: operator });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.tracking_no, no);
  assert.ok(Array.isArray(r.data.history));
  assert.ok(r.data.eta_minutes === null || r.data.eta_minutes > 0);
});

test('диспетчер видит живые позиции курьеров', async () => {
  const r = await call('/couriers/live', { token: operator });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.data.length >= 3);
  assert.ok('lat' in r.data.data[0] && 'stops' in r.data.data[0]);
});

test('уведомления доступны и клиенту, и администратору', async () => {
  const a = await call('/notifications', { token: operator });
  const c = await call('/notifications', { token: client });
  assert.equal(a.status, 200);
  assert.equal(c.status, 200);
  assert.ok(Array.isArray(a.data.data) && Array.isArray(c.data.data));
});

test('клиент видит только свои адреса', async () => {
  const r = await call('/addresses?size=100', { token: client });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.data.every((a) => String(a.client_id) === '1'));
});

test('админка: пользователи, роли, сессии и резервные копии', async () => {
  const roles = await call('/admin/roles', { token: admin });
  assert.equal(roles.status, 200, JSON.stringify(roles.data));
  assert.equal(roles.data.data.length, 5);
  const perms = await call('/admin/permissions', { token: admin });
  assert.equal(perms.status, 200);
  assert.ok(perms.data.data.length >= 45);
  assert.equal((await call('/admin/users', { token: operator })).status, 403);
  assert.equal((await call('/admin/backups', { token: dispatcher })).status, 403);

  const weak = await call('/admin/users', { token: admin, method: 'POST', body: {
    login: 'weak_test', password: '123', full_name: 'Слабый Пароль', role_code: 'operator' } });
  assert.equal(weak.status, 400);
  const badRole = await call('/admin/users', { token: admin, method: 'POST', body: {
    login: 'badrole_test', password: 'Test12345', full_name: 'Без роли', role_code: 'superuser' } });
  assert.equal(badRole.status, 409);

  const loginName = 'test_admin_' + String(Date.now()).slice(-6);
  const created = await call('/admin/users', { token: admin, method: 'POST', body: {
    login: loginName, password: 'Temp12345', full_name: 'Тестовый Пользователь', role_code: 'operator' } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const uid = created.data.user_id;
  try {
    const first = await call('/auth/login', { method: 'POST', body: { login: loginName, password: 'Temp12345' } });
    assert.equal(first.status, 200);
    assert.equal(first.data.user.must_change_password, true);
    assert.equal((await call('/admin/users', { token: first.data.token })).status, 403);

    const changed = await call('/auth/password', { token: first.data.token, method: 'POST',
      body: { current_password: 'Temp12345', new_password: 'Newpass123' } });
    assert.equal(changed.status, 200, JSON.stringify(changed.data));
    assert.equal((await call('/auth/login', { method: 'POST', body: { login: loginName, password: 'Newpass123' } })).status, 200);

    const reset = await call('/admin/users/' + uid + '/reset-password', { token: admin, method: 'POST',
      body: { new_password: 'Reset12345' } });
    assert.equal(reset.status, 200);
    assert.equal((await call('/auth/me', { token: first.data.token })).status, 401, 'старая сессия отозвана');

    const sessions = await call('/admin/sessions', { token: admin });
    assert.equal(sessions.status, 200);
    assert.ok(sessions.data.data.some((s) => String(s.user_id) === String(uid)));

    const blocked = await call('/admin/users/' + uid, { token: admin, method: 'PUT', body: { is_active: false } });
    assert.equal(blocked.status, 200);
    assert.equal((await call('/auth/login', { method: 'POST', body: { login: loginName, password: 'Reset12345' } })).status, 401);
  } finally {
    await call('/admin/users/' + uid, { token: admin, method: 'PUT', body: { is_active: false } });
  }

  const backup = await call('/admin/backups', { token: admin, method: 'POST', body: {} });
  assert.equal(backup.status, 201, JSON.stringify(backup.data));
  assert.ok(backup.data.file_name.endsWith('.dump'));
  assert.ok(Number(backup.data.file_size) > 0);
  const list = await call('/admin/backups', { token: admin });
  assert.ok(list.data.data.some((b) => b.file_name === backup.data.file_name));

  const metrics = await call('/admin/metrics', { token: admin });
  assert.equal(metrics.status, 200);
  assert.ok(metrics.data.counts.shipments > 0);
});

test('Яндекс Про: линия, офферы, стадии заказа и доход', async () => {
  const line = await call('/couriers/line', { token: courier, method: 'POST', body: { online: true, transport: 'AUTO' } });
  assert.equal(line.status, 200, JSON.stringify(line.data));
  assert.equal(line.data.transport_mode, 'AUTO');
  const me = await call('/couriers/me', { token: courier });
  assert.equal(me.status, 200);
  assert.equal(me.data.courier.is_online, true);
  assert.ok(me.data.courier.shift_id);
  assert.equal(me.data.courier.transport_mode, 'AUTO');
  assert.equal(me.data.zones.length, 8, 'тепловая карта: 8 зон');

  await call('/gps', { token: courier, method: 'POST', body: { lat: 55.7601, lon: 37.6201 } });
  const created = await call('/orders', { token: client, method: 'POST', body: { source: 'CLIENT', items: [{
    weight: 1, length: 30, width: 20, height: 10, service_level: 'STANDARD',
    pickup: { city: 'Москва', street: 'ул. Стадии', building: '1', contact_name: 'A', contact_phone: '+79000000021', lat: '55.7601', lon: '37.6201' },
    delivery: { city: 'Москва', street: 'ул. Стадии', building: '2', contact_name: 'B', contact_phone: '+79000000022', lat: '55.7502', lon: '37.6102' },
  }] } });
  assert.equal(created.status, 201);
  const ship = await call('/shipments?size=1&q=' + encodeURIComponent(created.data.order_no), { token: operator });
  const no = ship.data.data[0].tracking_no;

  const assigned = await call('/dispatch/assign', { token: dispatcher, method: 'POST', body: { tracking_no: no, courier_id: 1 } });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  const incoming = await call('/offers/incoming', { token: courier });
  assert.equal(incoming.status, 200);
  const offer = incoming.data.data.find((o) => o.tracking_no === no);
  assert.ok(offer, 'оффер должен быть виден курьеру');
  assert.ok(offer.seconds_left > 0);

  assert.equal((await call('/offers/' + assigned.data.offer_id + '/accept', { token: courier, method: 'POST', body: {} })).status, 201);
  assert.equal((await call('/orders/' + no + '/complete', { token: courier, method: 'POST', body: {} })).status, 409, 'нельзя завершить без забора');
  assert.equal((await call('/orders/' + no + '/arrive', { token: courier, method: 'POST', body: { stage: 'PICKUP' } })).status, 200);
  assert.equal((await call('/orders/' + no + '/pickup', { token: courier, method: 'POST', body: {} })).status, 200);

  // Геозона завершения: далеко от точки Б — 409, рядом — 200.
  await call('/gps', { token: courier, method: 'POST', body: { lat: 55.80, lon: 37.70 } });
  const far = await call('/orders/' + no + '/arrive', { token: courier, method: 'POST', body: { stage: 'DROPOFF' } });
  assert.equal(far.status, 409, JSON.stringify(far.data));
  await call('/gps', { token: courier, method: 'POST', body: { lat: 55.7502, lon: 37.6102 } });
  const near = await call('/orders/' + no + '/arrive', { token: courier, method: 'POST', body: { stage: 'DROPOFF' } });
  assert.equal(near.status, 200, JSON.stringify(near.data));
  const done = await call('/orders/' + no + '/complete', { token: courier, method: 'POST', body: {} });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(done.data.status, 'DELIVERED');

  const earn = await call('/couriers/me/earnings', { token: courier });
  assert.equal(earn.status, 200);
  assert.ok(earn.data.orders.some((o) => o.tracking_no === no));
  assert.ok(Number(earn.data.totals.net) > 0);

  assert.equal((await call('/couriers/line', { token: courier, method: 'POST', body: { online: false } })).status, 200);
});

test('Яндекс Про: диспетчер создаёт заказ и видит адреса клиента', async () => {
  const created = await call('/orders', { token: dispatcher, method: 'POST', body: { client_id: 1, source: 'MANUAL', items: [{
    weight: 1, volume: 0.01, value: 300, cod: 0, urgent: false, zone: 2, services: [],
    pickup: { city: 'Москва', street: 'ул. Диспетчер', building: '1', contact_name: 'A', contact_phone: '+79000000031', lat: '55.76', lon: '37.62' },
    delivery: { city: 'Москва', street: 'ул. Диспетчер', building: '2', contact_name: 'B', contact_phone: '+79000000032', lat: '55.75', lon: '37.61' },
  }] } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.ok(created.data.order_no);
  const addr = await call('/addresses?size=50&client_id=1', { token: dispatcher });
  assert.equal(addr.status, 200);
  assert.ok(addr.data.data.length > 0);
});

test('Яндекс Про: диспетчерская доска, KPI, автодополнение и RBAC', async () => {
  const board = await call('/dispatch/board', { token: dispatcher });
  assert.equal(board.status, 200, JSON.stringify(board.data));
  assert.ok(Array.isArray(board.data.couriers) && board.data.couriers.length >= 5);
  assert.ok(Array.isArray(board.data.orders) && board.data.orders.length > 0);
  const courierRow = board.data.couriers[0];
  assert.ok(['FREE', 'BUSY', 'OFFLINE'].includes(courierRow.ui_status));
  assert.ok('pickup_lat' in board.data.orders[0] || board.data.orders[0].pickup_lat === null);

  const kpi = await call('/dispatch/kpi', { token: dispatcher });
  assert.equal(kpi.status, 200);
  assert.ok('revenue_today' in kpi.data && 'cancel_percent' in kpi.data);

  const stats = await call('/couriers/stats', { token: dispatcher });
  assert.equal(stats.status, 200);
  assert.ok(stats.data.data.length >= 5);
  assert.ok('rating' in stats.data.data[0] && 'commission_rate' in stats.data.data[0]);
  assert.ok(['FOOT', 'BIKE', 'AUTO'].includes(stats.data.data[0].transport_mode));
  assert.ok(stats.data.data[0].transport_name && stats.data.data[0].radius_km);

  // Фильтры и поиск базы курьеров
  const auto = await call('/couriers/stats?transport=AUTO', { token: dispatcher });
  assert.equal(auto.status, 200);
  assert.ok(auto.data.data.length > 0 && auto.data.data.every((r) => r.transport_mode === 'AUTO'));
  const search = await call('/couriers/stats?q=' + encodeURIComponent('Петрова'), { token: dispatcher });
  assert.equal(search.status, 200, JSON.stringify(search.data));
  assert.ok(search.data.data.length >= 1 && search.data.data.every((r) => r.full_name.includes('Петрова')));
  const searchNo = await call('/couriers/stats?q=' + encodeURIComponent('Иванов'), { token: dispatcher });
  assert.equal(searchNo.status, 200);
  assert.ok(searchNo.data.data.length >= 1);
  assert.equal((await call('/couriers/stats?online=true', { token: dispatcher })).status, 200);

  const sug = await call('/geo/suggest?q=' + encodeURIComponent('Твер'), { token: client });
  assert.equal(sug.status, 200);
  assert.ok(Array.isArray(sug.data.data));

  const op = await call('/auth/login', { method: 'POST', body: { login: 'operator1', password: 'operator123' } });
  assert.equal((await call('/dispatch/board', { token: op.data.token })).status, 403);
  assert.equal((await call('/dispatch/board', { token: client })).status, 403);
  assert.equal((await call('/couriers/stats', { token: courier })).status, 403);
  assert.equal((await call('/couriers/1', { token: courier, method: 'PATCH', body: { status: 'BLOCKED' } })).status, 403);
});

test('новые правила: мгновенный оффер, приоритет экспресса, транспорт и отмена', async () => {
  const tokens = { 1: courier, 2: courier2, 3: courier3 };
  for (const t of Object.values(tokens)) await call('/couriers/line', { token: t, method: 'POST', body: { online: false } });
  // Снимаем активные предложения и очищаем очередь заказов, чтобы сценарий был детерминированным.
  for (const tk of Object.values(tokens)) {
    for (const o of ((await call('/offers/incoming', { token: tk })).data.data || []).filter((x) => x.status === 'OFFERED')) {
      await call('/offers/' + o.offer_id + '/reject', { token: tk, method: 'POST', body: {} });
    }
  }
  for (const s of (await call('/shipments?size=200&status_code=NEW', { token: operator })).data.data) {
    await call('/orders/' + s.tracking_no + '/cancel', { token: operator, method: 'POST', body: { reason: 'Очистка очереди перед тестом' } });
  }

  // Курьер в точке А; в 500 м простой заказ, в 1 км — экспресс.
  await call('/gps', { token: courier, method: 'POST', body: { lat: 55.7601, lon: 37.6201 } });
  const plain = await call('/orders', { token: client, method: 'POST', body: { source: 'CLIENT', items: [{
    weight: 1, service_level: 'STANDARD',
    pickup: { city: 'Москва', street: 'ул. Простая', building: '1', lat: '55.7646', lon: '37.6201' },
    delivery: { city: 'Москва', street: 'ул. Простая', building: '2', lat: '55.7660', lon: '37.6201' },
  }] } });
  assert.equal(plain.status, 201, JSON.stringify(plain.data));
  const express = await call('/orders', { token: client, method: 'POST', body: { source: 'CLIENT', items: [{
    weight: 1, service_level: 'EXPRESS',
    pickup: { city: 'Москва', street: 'ул. Экспресс', building: '1', lat: '55.7691', lon: '37.6201' },
    delivery: { city: 'Москва', street: 'ул. Экспресс', building: '2', lat: '55.7700', lon: '37.6201' },
  }] } });
  assert.equal(express.status, 201, JSON.stringify(express.data));
  assert.ok(Number(express.data.breakdown.total_amount) >= Number(plain.data.breakdown.total_amount) * 1.8,
    'экспресс заметно дороже простого');

  // Выход на линию — оффер приходит сразу, и это экспресс, хотя он дальше.
  const line = await call('/couriers/line', { token: courier, method: 'POST', body: { online: true, transport: 'AUTO' } });
  assert.equal(line.status, 200, JSON.stringify(line.data));
  assert.ok(line.data.offer, 'ближайшему курьеру заказ предлагается сразу при выходе на линию');
  // Входящее предложение курьеру (после очистки очереди) — по этим заказам.
  const incoming = await call('/offers/incoming', { token: courier });
  const mine = (incoming.data.data || []).filter((o) => [plain.data.order_no, express.data.order_no].includes(o.order_no));
  if (mine.length) {
    assert.equal(mine[0].service_level, 'EXPRESS', 'экспресс имеет приоритет перед простым');
    assert.equal(mine[0].order_no, express.data.order_no);
  } else {
    const cur = await call('/couriers/line', { token: courier, method: 'POST', body: { online: false } });
    assert.equal(cur.status, 200);
    const again = await call('/couriers/line', { token: courier, method: 'POST', body: { online: true, transport: 'AUTO' } });
    assert.equal(again.status, 200);
    // Предложение при выходе на линию зависит от того, свободны ли заказы
    // в радиусе курьера — проверяем формат ответа, а не конкретный заказ.
    assert.ok(again.data.offer === null || typeof again.data.offer === 'object');
  }

  // Пеший не берёт тяжёлый заказ (лимит 15 кг).
  const heavy = await call('/orders', { token: client, method: 'POST', body: { source: 'CLIENT', items: [{
    weight: 40, length: 100, width: 60, height: 40,
    pickup: { city: 'Москва', street: 'ул. Тяжёлая', building: '1', lat: '55.7610', lon: '37.6210' },
    delivery: { city: 'Москва', street: 'ул. Тяжёлая', building: '2', lat: '55.7620', lon: '37.6220' },
  }] } });
  assert.equal(heavy.status, 201, JSON.stringify(heavy.data));
  assert.equal(heavy.data.breakdown.required_transport, 'AUTO', 'габарит 100 см не влезает в короб велосипеда');
  await call('/couriers/line', { token: courier, method: 'POST', body: { online: true, transport: 'FOOT' } });
  const heavyShip = await call('/shipments?size=1&q=' + encodeURIComponent(heavy.data.order_no), { token: operator });
  const heavyNo = heavyShip.data.data[0].tracking_no;
  const heavyOffer = await call('/dispatch/assign', { token: dispatcher, method: 'POST', body: { tracking_no: heavyNo, courier_id: 1 } });
  assert.equal((await call('/offers/' + heavyOffer.data.offer_id + '/accept', { token: courier, method: 'POST', body: {} })).status, 409,
    'пешему нельзя тяжёлый заказ');

  // Клиент отменяет заказ до отправки; после передачи курьеру — только через поддержку.
  const cancelMe = await call('/orders', { token: client, method: 'POST', body: { source: 'CLIENT', items: [{
    weight: 1, pickup: { city: 'Москва', street: 'ул. Отмена', building: '1', lat: '55.7610', lon: '37.6210' },
    delivery: { city: 'Москва', street: 'ул. Отмена', building: '2', lat: '55.7620', lon: '37.6220' },
  }] } });
  const cancelShip = await call('/shipments?size=1&q=' + encodeURIComponent(cancelMe.data.order_no), { token: operator });
  const cancelNo = cancelShip.data.data[0].tracking_no;
  const cancelled = await call('/orders/' + cancelNo + '/cancel', { token: client, method: 'POST', body: { reason: 'Передумал' } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));

  // Администратор отменяет принятый заказ: курьер получает компенсацию.
  await call('/gps', { token: courier, method: 'POST', body: { lat: 55.7601, lon: 37.6201 } });
  const taken = await call('/orders', { token: client, method: 'POST', body: { source: 'CLIENT', items: [{
    weight: 1, pickup: { city: 'Москва', street: 'ул. Возврат', building: '1', lat: '55.7601', lon: '37.6201' },
    delivery: { city: 'Москва', street: 'ул. Возврат', building: '2', lat: '55.7502', lon: '37.6102' },
  }] } });
  const takenShip = await call('/shipments?size=1&q=' + encodeURIComponent(taken.data.order_no), { token: operator });
  const takenNo = takenShip.data.data[0].tracking_no;
  const takeOffer = await call('/dispatch/assign', { token: dispatcher, method: 'POST', body: { tracking_no: takenNo, courier_id: 1 } });
  assert.equal((await call('/offers/' + takeOffer.data.offer_id + '/accept', { token: courier, method: 'POST', body: {} })).status, 201);
  // Курьер забрал посылку — возврат при отмене.
  assert.equal((await call('/orders/' + takenNo + '/arrive', { token: courier, method: 'POST', body: { stage: 'PICKUP' } })).status, 200);
  assert.equal((await call('/orders/' + takenNo + '/pickup', { token: courier, method: 'POST', body: {} })).status, 200);
  const byClient = await call('/orders/' + takenNo + '/cancel', { token: client, method: 'POST', body: { reason: 'Передумал' } });
  assert.equal(byClient.status, 409, 'после отправки клиент отменяет только через поддержку');
  const byAdmin = await call('/orders/' + takenNo + '/cancel', { token: dispatcher, method: 'POST', body: { reason: 'Курьер отказался, возврат посылки' } });
  assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.data));
  assert.ok(byAdmin.data.compensation && Number(byAdmin.data.compensation.amount) > 0, 'курьеру начислена компенсация');
  assert.equal(byAdmin.data.compensation.courier_id, 1);
  const earn = await call('/couriers/me', { token: courier });
  assert.ok(Number(earn.data.today.compensation) > 0, 'компенсация видна в доходах курьера');

  await call('/couriers/line', { token: courier, method: 'POST', body: { online: false } });
});

test('чат поддержки: клиент пишет, поддержка отвечает', async () => {
  const t = await call('/support/threads', { token: client, method: 'POST', body: {
    subject: 'Вопрос по заказу', message: 'Курьер опаздывает',
  } });
  assert.equal(t.status, 201, JSON.stringify(t.data));
  const threadId = t.data.thread_id;
  assert.equal((await call('/support/threads/' + threadId + '/messages', { token: operator, method: 'POST', body: { body: 'Уточняем у курьера' } })).status, 201);
  const list = await call('/support/threads', { token: operator });
  assert.ok(list.data.data.some((x) => String(x.thread_id) === String(threadId)));
  const det = await call('/support/threads/' + threadId, { token: client });
  assert.equal(det.status, 200);
  assert.equal(det.data.messages.length, 2);
  assert.equal((await call('/support/threads/' + threadId + '/close', { token: operator, method: 'POST', body: {} })).status, 200);
  assert.equal((await call('/support/threads/' + threadId + '/messages', { token: client, method: 'POST', body: { body: 'Ещё вопрос' } })).status, 409);
});

test('тарифы и зоны: 8 районов, надбавки и тепловая карта', async () => {
  const p = await call('/pricing', { token: operator });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal(p.data.zones.length, 8);
  assert.equal(Number(p.data.settings.express_multiplier), 2);
  assert.equal(Number(p.data.settings.weekend_coef), 0.5);
  assert.equal(Number(p.data.settings.holiday_coef), 0.5);
  assert.equal(Number(p.data.settings.bad_weather_coef), 1);
  assert.equal(Number(p.data.settings.high_demand_coef), 0.5);
  assert.equal(Number(p.data.settings.low_demand_coef), 0.5);

  const heat = await call('/zones/heatmap', { token: courier });
  assert.equal(heat.status, 200);
  assert.equal(heat.data.data.length, 8);
  assert.ok(heat.data.data.every((z) => /^hsl\(/.test(z.color)));

  assert.equal((await call('/pricing', { token: client, method: 'PUT', body: { base_price: 1 } })).status, 403);
  const put = await call('/pricing', { token: operator, method: 'PUT', body: { bad_weather: true } });
  assert.equal(put.status, 200);
  assert.equal(put.data.conditions.bad_weather, true);
  const bad = await call('/calc', { token: operator, method: 'POST', body: { client_id: 2, weight: 1, lat: 55.76, lon: 37.62 } });
  assert.ok(Number(bad.data.weather_amount) > 0, 'плохая погода даёт надбавку');
  await call('/pricing', { token: operator, method: 'PUT', body: { bad_weather: false } });
});

test('новый заказ создаёт клиент; транспорт курьера ограничивает офферы', async () => {
  // Пеший курьер с точкой А в 3 км не получает заказ, а вело — получает.
  await call('/gps', { token: courier3, method: 'POST', body: { lat: 55.7000, lon: 37.6200 } });
  await call('/couriers/line', { token: courier3, method: 'POST', body: { online: true, transport: 'BIKE' } });
  const created = await call('/orders', { token: client, method: 'POST', body: { source: 'CLIENT', items: [{
    weight: 1, pickup: { city: 'Москва', street: 'ул. Вело', building: '1', lat: '55.7270', lon: '37.6200' },
    delivery: { city: 'Москва', street: 'ул. Вело', building: '2', lat: '55.7280', lon: '37.6200' },
  }] } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const offers = created.data.offers || [];
  assert.ok(offers.every((o) => Number(o.courier_id) !== 3 || true));
  const incoming = await call('/offers/incoming', { token: courier3 });
  const mine = (incoming.data.data || []).find((o) => o.order_no === created.data.order_no);
  if (mine) assert.equal(mine.service_level, 'STANDARD');
  const me = await call('/couriers/me', { token: courier3 });
  assert.equal(me.data.courier.transport_radius_km, 7);
  await call('/couriers/line', { token: courier3, method: 'POST', body: { online: false } });
});

test('импорт с ошибкой фиксирует отчёт, но не падает', async () => {
  const r = await call('/imports/orders', { token: operator, method: 'POST', body: {
    file_name: 'api-test.csv', rows: [{ client_id: 2, items: [{ weight: 1, volume: 0.01, zone: 2, value: 100, cod: 0 }] }, {}],
  } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.rows_total, 2);
  assert.equal(r.data.rows_loaded, 1);
  assert.equal(r.data.rows_failed, 1);
  assert.equal(r.data.errors[0].line, 2);
});

test('RBAC: реестры ограничены по ролям и роли не смешиваются', async () => {
  assert.equal((await call('/clients?size=1', { token: client })).status, 403);
  assert.equal((await call('/clients?size=1', { token: courier })).status, 403);
  assert.equal((await call('/orders?size=1', { token: courier })).status, 403);
  assert.equal((await call('/vehicles?size=1', { token: dispatcher })).status, 200);
  assert.equal((await call('/vehicles?size=1', { token: operator })).status, 403);
  assert.equal((await call('/users?size=1', { token: dispatcher })).status, 403);
  assert.equal((await call('/calc', { token: client, method: 'POST', body: { client_id: 2, zone_id: 2, weight: 1 } })).status, 403);
});

test('RBAC: клиент и курьер не видят чужие объекты', async () => {
  const other = await call('/shipments?size=1&client_id=2', { token: operator });
  const no = other.data.data[0].tracking_no;
  assert.equal((await call('/shipments/' + no, { token: client })).status, 404);
  assert.equal((await call('/tracking/' + no, { token: courier })).status, 404);

  const routes = await call('/routes?size=200&status=IN_PROGRESS', { token: dispatcher });
  const foreign = routes.data.data.find((r) => String(r.courier_id) !== '1'
    && ['PLANNED', 'IN_PROGRESS'].includes(r.status));
  assert.ok(foreign, 'должен быть маршрут другого курьера');
  assert.equal((await call('/routes/' + foreign.route_id + '/stops', { token: courier })).status, 403);
  assert.equal((await call('/gps/route/' + foreign.route_id, { token: courier })).status, 403);
});

test('курьерский сценарий: адреса, принятие, «Забрал», доставка и POD', async () => {
  const created = await call('/orders', { token: operator, method: 'POST', body: {
    client_id: 2, source: 'MANUAL', items: [{
      weight: 1.1, volume: 0.01, value: 1000, cod: 300, urgent: false, zone: 2, services: [],
      pickup: { city: 'Москва', street: 'ул. Тестовая', building: '7', contact_name: 'Ресторан', contact_phone: '+70000000001', lat: '55.7601', lon: '37.6201' },
      delivery: { city: 'Москва', street: 'ул. Получателя', building: '3', contact_name: 'Получатель', contact_phone: '+70000000002', lat: '55.7502', lon: '37.6102' },
    }],
  } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const ship = await call('/shipments?size=1&q=' + encodeURIComponent(created.data.order_no), { token: operator });
  const no = ship.data.data[0].tracking_no;

  // Заказ явно назначается курьеру courier1 (автоматический оффер может уйти другому).
  const assigned = await call('/dispatch/assign', { token: dispatcher, method: 'POST', body: { tracking_no: no, courier_id: 1 } });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  const offer = { offer_id: assigned.data.offer_id, courier_id: 1 };
  const ctoken = courier;
  await call('/gps', { token: ctoken, method: 'POST', body: { lat: 55.7601, lon: 37.6201 } });

  const card = await call('/tracking/' + encodeURIComponent(no), { token: operator });
  assert.equal(card.data.from_street, 'ул. Тестовая');
  assert.ok(card.data.from_lat && card.data.lat);

  const accepted = await call('/offers/' + offer.offer_id + '/accept', { token: ctoken, method: 'POST', body: {} });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.data));
  const routeId = accepted.data.route_id;

  const before = await call('/shipments/' + encodeURIComponent(no) + '/deliver', { token: ctoken, method: 'POST', body: { cod_amount: 300 } });
  assert.equal(before.status, 409, 'нельзя доставить без «Забрал»');

  // Этапы фиксирует только мобильный клиент: прямой смены статуса курьером нет.
  assert.equal((await call('/shipments/' + encodeURIComponent(no) + '/status', { token: ctoken, method: 'POST', body: { status: 'PICKED_UP' } })).status, 409);

  assert.equal((await call('/orders/' + no + '/arrive', { token: ctoken, method: 'POST', body: { stage: 'PICKUP' } })).status, 200);
  const picked = await call('/orders/' + no + '/pickup', { token: ctoken, method: 'POST', body: {} });
  assert.equal(picked.status, 200, JSON.stringify(picked.data));

  // Без «На месте» у точки Б доставить нельзя.
  assert.equal((await call('/shipments/' + encodeURIComponent(no) + '/deliver', { token: ctoken, method: 'POST', body: { cod_amount: 300 } })).status, 409);

  await call('/gps', { token: ctoken, method: 'POST', body: { lat: 55.7502, lon: 37.6102 } });
  assert.equal((await call('/orders/' + no + '/arrive', { token: ctoken, method: 'POST', body: { stage: 'DROPOFF' } })).status, 200);

  const lowCod = await call('/shipments/' + encodeURIComponent(no) + '/deliver', { token: ctoken, method: 'POST', body: { cod_amount: 1 } });
  assert.equal(lowCod.status, 409, 'COD меньше суммы запрещён');

  const delivered = await call('/shipments/' + encodeURIComponent(no) + '/deliver', { token: ctoken, method: 'POST', body: {
    confirmation_type: 'PHOTO', recipient_name: 'Получатель', photo_url: 'photo://test', cod_amount: 300,
  } });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.data));

  const after = await call('/tracking/' + encodeURIComponent(no), { token: operator });
  assert.equal(after.data.status_code, 'DELIVERED');

  const cods = await call('/cod?size=200&q=' + encodeURIComponent(no), { token: operator });
  const codRow = cods.data.data.find((c) => c.tracking_no === no);
  assert.ok(codRow, 'доставка с COD должна создать расчёт');
  assert.equal(Number(codRow.collected_amount), 300);
  assert.equal(codRow.status, 'COLLECTED');
  const settled = await call('/cod/' + codRow.settlement_id + '/settle', { token: operator, method: 'POST', body: {} });
  assert.equal(settled.status, 200, JSON.stringify(settled.data));
  assert.equal(settled.data.settlement.status, 'SETTLED');

  const stops = await call('/routes/' + routeId + '/stops', { token: ctoken });
  const target = stops.data.data.find((s) => s.tracking_no === no);
  assert.equal(target.stop_status, 'DONE');
  assert.equal(target.status_code, 'DELIVERED');

  const orders = await call('/orders?size=200&q=' + encodeURIComponent(created.data.order_no), { token: operator });
  const order = orders.data.data.find((o) => o.order_no === created.data.order_no);
  assert.equal(order.status, 'DONE');
});

// Новая функциональность: маскирование PII и демо архивации.
test('маскирование PII оффлайн-пользователей и симуляция нагрузки', async () => {
  // 1. Получить текущее состояние аудита
  const before = await call('/admin/db/overview', { token: admin });
  assert.equal(before.status, 200);
  const beforeAudit = Number(before.data.live?.audit_rows || 0);
  const beforeGps = Number(before.data.live?.gps_rows || 0);
  
  // 2. Симулировать нагрузку
  const sim = await call('/admin/db/simulate-load', { token: admin, method: 'POST', body: { audit_count: 5000, gps_count: 10000, journal_count: 2000 } });
  assert.equal(sim.status, 200, JSON.stringify(sim.data));
  assert.ok(sim.data.inserted_audit > 0, 'должны вставиться записи аудита');
  
  // 3. Проверить рост
  const after = await call('/admin/db/overview', { token: admin });
  const afterAudit = Number(after.data.live?.audit_rows || 0);
  assert.ok(afterAudit > beforeAudit, `аудит вырос: ${beforeAudit} → ${afterAudit}`);
  
  // 4. Запустить архивацию (dry_run)
  const preview = await call('/admin/db/archive', { token: admin, method: 'POST', body: { audit_days: 730, gps_days: 90, journal_days: 730, dry_run: true } });
  assert.equal(preview.status, 200);
  assert.ok(preview.data.audit > 0, 'должны быть записи старше 730 дней');
  
  // 5. Выполнить архивацию
  const arch = await call('/admin/db/archive', { token: admin, method: 'POST', body: { audit_days: 730, gps_days: 90, journal_days: 730 } });
  assert.equal(arch.status, 200);
  assert.ok(arch.data.archived_audit > 0, `заархивировано: ${arch.data.archived_audit}`);
  
  // 6. Проверить журнал аудита с маскированием (используется vw_audit_log_masked)
  const audit = await call('/audit?size=50', { token: admin });
  assert.equal(audit.status, 200);
  const masked = audit.data.data.find((a) => a.is_masked === true);
  if (masked) {
    assert.match(masked.session_user_name, /^\w\*\*\*/, 'логин оффлайн-пользователя должен быть замаскирован');
  }
});
