/* СкороХод — курьер, Яндекс Про-режим */
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (v) => (v == null || v === '' ? '—' : Number(v).toLocaleString('ru-RU', { maximumFractionDigits: 0 }) + ' ₽');
const money2 = (v) => (v == null || v === '' ? '—' : Number(v).toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' ₽');
const kmFmt = (v) => (v == null || !isFinite(v) ? '—' : v >= 1 ? Number(v).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' км' : Math.round(v * 1000) + ' м');
const minFmt = (v) => (v == null || !isFinite(v) ? '—' : Math.round(v) + ' мин');
const timeFmt = (v) => (v ? new Date(v).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '');
const addr = (city, street, building) => [street, building].filter(Boolean).join(', ') || city || 'Адрес уточняется';

const TRANSPORT = {
  FOOT: { name: 'Пешком', short: 'Пеший', ico: '🚶', radius: 2, weight: 15, dims: '', coef: 1 },
  BIKE: { name: 'Велосипед', short: 'Вело', ico: '🚲', radius: 7, weight: 30, dims: '50×50×50 см', coef: 2 },
  AUTO: { name: 'Автомобиль', short: 'Авто', ico: '🚗', radius: 50, weight: 200, dims: '200×150×100 см', coef: 5 },
};
const STAGES = {
  IDLE: 'Ожидание заказа',
  TO_PICKUP: 'Еду в точку А',
  AT_PICKUP: 'На месте, получаю посылку',
  TO_DROPOFF: 'В пути в точку Б',
  AT_DROPOFF: 'На месте, отдаю посылку',
};
const COMPLETION_RADIUS_KM = 0.1;

const S = {
  token: localStorage.getItem('skh_m_token'),
  user: null,
  me: null,
  shift: null,
  online: false,
  offer: null,
  offerTick: null,
  order: null,
  orderTrack: null,
  map: null,
  orderMap: null,
  routeLayer: null,
  offerLayer: null,
  zoneLayer: null,
  lastPos: null,
  tab: 'map',
  busy: false,
  autoGps: localStorage.getItem('skh_m_auto') !== '0',
  autoTimer: null,
  pollTimer: null,
  geoTimer: null,
  audioCtx: null,
  offerPoll: null,
  pendingTransport: null,
  chatThread: null,
  fakeGps: null,
};

/* ============================================================== API ====== */
async function api(path, opts = {}) {
  const r = await fetch('/api/v1' + path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(S.token ? { Authorization: 'Bearer ' + S.token } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  let data; try { data = await r.json(); } catch { data = {}; }
  if (!r.ok) {
    if (r.status === 401 && S.token) logout('Сессия истекла, войдите снова');
    const e = new Error(data.message || 'Ошибка ' + r.status);
    e.status = r.status; e.data = data;
    throw e;
  }
  return data;
}

/* ============================================================ helpers ==== */
function toast(message, isErr) {
  const el = $('#toast');
  el.textContent = message;
  el.className = 'toast' + (isErr ? ' err' : '');
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 3400);
}
function showLogin(message) {
  $('#app').hidden = true;
  $('#order-screen').hidden = true;
  $('#offer').hidden = true;
  $('#login').hidden = false;
  const err = $('#l-err');
  err.hidden = !message;
  err.textContent = message || '';
}
async function remoteLogout() {
  if (!S.token) return;
  try { await fetch('/api/v1/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + S.token } }); } catch { /* offline */ }
}
function logout(message) {
  stopTimers();
  remoteLogout();
  S.token = null; S.user = null; S.me = null; S.online = false; S.offer = null; S.order = null;
  localStorage.removeItem('skh_m_token');
  localStorage.removeItem('skh_m_user');
  if (S.map) { try { S.map.remove(); } catch {} S.map = null; }
  if (S.orderMap) { try { S.orderMap.remove(); } catch {} S.orderMap = null; }
  showLogin(message || '');
}

function haversine(a, b) {
  if (!a || !b || a.lat == null || a.lon == null || b.lat == null || b.lon == null) return null;
  const toRad = (v) => v * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function beep() {
  try {
    S.audioCtx = S.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const ctx = S.audioCtx;
    const now = ctx.currentTime;
    [0, 0.18, 0.36].forEach((t) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.type = 'square'; o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, now + t);
      g.gain.exponentialRampToValueAtTime(0.18, now + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + t + 0.14);
      o.connect(g); g.connect(ctx.destination);
      o.start(now + t); o.stop(now + t + 0.16);
    });
  } catch { /* звук недоступен */ }
  try { navigator.vibrate && navigator.vibrate([120, 80, 120]); } catch {}
}

/* ============================================================== карта ==== */
function pinIcon(letter, bg, fg) {
  return L.divIcon({
    className: '',
    html: `<div style="width:30px;height:30px;border-radius:10px;background:${bg};color:${fg};display:grid;place-items:center;font:900 13px Arial;box-shadow:0 3px 10px rgba(0,0,0,.35);border:2px solid #fff">${letter}</div>`,
    iconSize: [30, 30], iconAnchor: [15, 15],
  });
}
function courierIcon() {
  return L.divIcon({
    className: '',
    html: '<div style="width:22px;height:22px;border-radius:50%;background:#111;border:4px solid #FCE000;box-shadow:0 0 0 8px rgba(252,224,0,.3)"></div>',
    iconSize: [22, 22], iconAnchor: [11, 11],
  });
}

function initMap() {
  if (S.map) return S.map;
  S.map = L.map('map', { zoomControl: false, attributionControl: true }).setView([55.752, 37.615], 13);
  let errors = 0;
  const tiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© OpenStreetMap',
  });
  tiles.on('tileerror', () => {
    if (++errors > 4) {
      try { S.map.remove(); } catch {}
      S.map = null;
      $('#map').innerHTML = '<div style="padding:24px;text-align:center;color:#777;font-weight:600">Нет связи с картой. Адреса и расстояния доступны в шторке.</div>';
    }
  });
  tiles.addTo(S.map);
  S.routeLayer = L.layerGroup().addTo(S.map);
  S.offerLayer = L.layerGroup().addTo(S.map);
  setTimeout(() => S.map.invalidateSize(), 100);
  return S.map;
}

function zoneRects() {
  const zones = S.me?.zones || [];
  if (!zones.length) return;
  const map = initMap();
  if (!map || !S.zoneLayer) {
    S.zoneLayer = L.layerGroup().addTo(map);
  }
  S.zoneLayer.clearLayers();
  zones.forEach((z) => {
    if (z.min_lat == null) return;
    const rect = L.rectangle([[z.min_lat, z.min_lon], [z.max_lat, z.max_lon]], {
      color: z.color, weight: 2, opacity: 0.9, fillColor: z.color, fillOpacity: 0.28,
    }).addTo(S.zoneLayer);
    rect.bindTooltip(`${z.zone_name} · ×${Number(z.coefficient).toFixed(1)}`, {
      permanent: true, direction: 'center', className: 'zone-tip',
    });
    const c = { lat: (Number(z.min_lat) + Number(z.max_lat)) / 2, lon: (Number(z.min_lon) + Number(z.max_lon)) / 2 };
    const d = haversine(S.lastPos, c);
    if (d != null) {
      L.circle(c, { radius: Math.max(250, Math.min(1500, d * 1000)) * 0.12, color: z.color, weight: 1, fillColor: z.color, fillOpacity: 0.35 })
        .addTo(S.zoneLayer)
        .bindTooltip(`×${Number(z.coefficient).toFixed(1)}`, { permanent: true, direction: 'center', className: 'zone-coef' });
    }
  });
}

function renderMap() {
  const map = initMap();
  if (!map) return;
  S.routeLayer.clearLayers();
  S.offerLayer.clearLayers();
  const pts = [];
  const me = S.lastPos || (S.me && S.me.position);
  if (me && me.lat != null) {
    const p = [Number(me.lat), Number(me.lon)];
    pts.push(p);
    L.marker(p, { icon: courierIcon() }).addTo(S.routeLayer).bindPopup('Вы здесь');
  }
  if (S.offer) {
    const a = S.offer.pickup_lat != null ? [Number(S.offer.pickup_lat), Number(S.offer.pickup_lon)] : null;
    if (a) { pts.push(a); L.marker(a, { icon: pinIcon('А', '#111', '#FCE000') }).addTo(S.offerLayer).bindPopup('Точка А'); }
  }
  // Тепловая карта районов (8 зон с коэффициентами).
  if (S.me?.zones?.length && !S.offer && !S.order) zoneRects();
  else if (S.zoneLayer) { S.zoneLayer.clearLayers(); }  if (S.order && S.order.pickup_lat != null) {
    const a = [Number(S.order.pickup_lat), Number(S.order.pickup_lon)];
    const b = [Number(S.order.delivery_lat), Number(S.order.delivery_lon)];
    pts.push(a, b);
    L.marker(a, { icon: pinIcon('А', '#111', '#FCE000') }).addTo(S.routeLayer).bindPopup('Точка А');
    L.marker(b, { icon: pinIcon('Б', '#FCE000', '#111') }).addTo(S.routeLayer).bindPopup('Точка Б');
    L.polyline([a, b], { color: '#111', weight: 4, opacity: .55, dashArray: '6 8' }).addTo(S.routeLayer);
  }
  if (pts.length === 1) map.setView(pts[0], 15);
  else if (pts.length > 1) map.fitBounds(L.latLngBounds(pts).pad(.3));
}

/* ============================================================ загрузка === */
async function loadMe() {
  const r = await api('/couriers/me');
  S.me = r;
  S.online = Boolean(r.courier?.is_online);
  if (r.position) S.lastPos = { lat: Number(r.position.lat), lon: Number(r.position.lon) };
  if (S.online && S.me.courier?.transport_mode && !S.pendingTransport) {
    S.pendingTransport = S.me.courier.transport_mode;
  }
  renderTop();
}

async function loadShift() {
  try {
    const s = await api('/shifts/current');
    S.shift = s && s.shift_id ? s : null;
  } catch { S.shift = null; }
}

async function pollOffers() {
  if (!S.online || S.offer || S.order) return;
  try {
    const r = await api('/offers/incoming');
    const first = (r.data || [])[0];
    if (first) showOffer(first);
  } catch { /* сеть */ }
}

/* =============================================================== оффер === */
function showOffer(o) {
  S.offer = o;
  beep();
  const express = String(o.service_level || '').toUpperCase() === 'EXPRESS';
  const tariff = $('#offer-tariff');
  tariff.textContent = express ? 'Экспресс' : 'Простой';
  tariff.className = 'offer-tariff ' + (express ? 'express' : 'standard');
  $('#offer-price').textContent = money(o.delivery_cost);
  $('#offer-pickup').textContent = addr(o.pickup_city, o.pickup_street, o.pickup_building);
  $('#offer-drop').textContent = addr(o.delivery_city, o.delivery_street, o.delivery_building);
  const dist = haversine(S.lastPos, { lat: Number(o.pickup_lat), lon: Number(o.pickup_lon) });
  $('#offer-pickup-meta').textContent = dist == null ? 'Точка подачи' : `${kmFmt(dist)} · ${minFmt(dist / 25 * 60)} до точки А`;
  $('#offer-drop-meta').textContent = Number(o.cod_amount) > 0 ? `COD ${money(o.cod_amount)}` : 'Оплата при доставке';
  const dims = [o.length_cm, o.width_cm, o.height_cm].filter((x) => x != null).join('×');
  $('#offer-meta').innerHTML = [
    `<span>${esc(o.order_no || '')}</span>`,
    `<span>${esc(o.weight_kg || '—')} кг</span>`,
    dims ? `<span>${esc(dims)} см</span>` : '',
    o.comment ? `<span>💬 ${esc(String(o.comment).slice(0, 40))}</span>` : '',
  ].join('');
  $('#offer').hidden = false;
  renderMap();
  let left = Number(o.seconds_left || 20);
  const total = Math.max(left, 1);
  $('#offer-count').textContent = left;
  $('#offer-bar').style.width = '100%';
  clearInterval(S.offerTick);
  S.offerTick = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(S.offerTick);
      closeOffer();
      toast('Время предложения истекло');
      return;
    }
    $('#offer-count').textContent = left;
    $('#offer-bar').style.width = (left / total * 100) + '%';
  }, 1000);
}

function closeOffer() {
  clearInterval(S.offerTick);
  S.offerTick = null;
  S.offer = null;
  $('#offer').hidden = true;
  renderMap();
}

async function acceptOffer() {
  if (!S.offer || S.busy) return;
  S.busy = true;
  try {
    const o = S.offer;
    const r = await api('/offers/' + o.offer_id + '/accept', { method: 'POST', body: {} });
    closeOffer();
    toast('Заказ принят');
    await openOrder(o.tracking_no, r);
  } catch (e) { toast(e.message, true); }
  finally { S.busy = false; }
}

async function skipOffer() {
  if (!S.offer || S.busy) return;
  S.busy = true;
  try {
    await api('/offers/' + S.offer.offer_id + '/reject', { method: 'POST', body: {} });
    closeOffer();
    toast('Заказ пропущен');
    // Сразу пробуем следующий заказ — не заставляем курьера искать его самому.
    setTimeout(() => pollOffers(), 800);
  } catch (e) { toast(e.message, true); }
  finally { S.busy = false; }
}

/* =============================================================== заказ === */
async function openOrder(trackingNo, accepted) {
  const order = await loadOrder(trackingNo);
  if (!order) return;
  S.order = order;
  $('#order-screen').hidden = false;
  $('#offer').hidden = true;
  renderOrder();
  startOrderGps();
  if (accepted) toast('Едем в точку А');
}

async function loadOrder(trackingNo) {
  try {
    const t = await api('/tracking/' + encodeURIComponent(trackingNo));
    return {
      tracking_no: t.tracking_no,
      order_no: t.order_no,
      status_code: t.status_code,
      status_name: t.status_name,
      delivery_cost: Number(t.delivery_cost || 0),
      cod_amount: Number(t.cod_amount || 0),
      weight_kg: t.weight_kg,
      courier_type: t.courier_type,
      service_level: t.service_level,
      zone_name: t.zone_name,
      service_level: t.service_level,
      zone_name: t.zone_name,
      comment: t.comment,
      pickup_street: t.from_street, pickup_building: t.from_building,
      pickup_lat: t.from_lat, pickup_lon: t.from_lon,
      pickup_contact: t.from_contact_name, pickup_phone: t.from_contact_phone,
      delivery_street: t.street, delivery_building: t.building,
      delivery_lat: t.lat, delivery_lon: t.lon,
      recipient_name: t.client_name,
      recipient_phone: t.courier_phone,
      arrived_pickup_at: t.arrived_pickup_at,
      picked_up_at: t.picked_up_at,
      arrived_dropoff_at: t.arrived_dropoff_at,
      confirmation_code: t.confirmation_code,
      eta_minutes: t.eta_minutes,
      history: t.history,
    };
  } catch (e) {
    toast(e.message, true);
    return null;
  }
}

function orderStage(o) {
  const st = String(o.status_code || '').toUpperCase();
  if (st === 'NEW') {
    if (o.arrived_pickup_at) return 'AT_PICKUP';
    return 'TO_PICKUP';
  }
  if (st === 'PICKED_UP' || st === 'AT_WAREHOUSE' || st === 'IN_ROUTE') {
    if (o.arrived_dropoff_at) return 'AT_DROPOFF';
    return 'TO_DROPOFF';
  }
  if (st === 'DELIVERED' || st === 'CLOSED') return 'DONE';
  return 'IDLE';
}

function renderOrder() {
  const o = S.order;
  if (!o) return;
  if (o.status_code === 'DELIVERED' || o.status_code === 'CLOSED') { closeOrder(); return; }
  const stage = orderStage(o);
  $('#order-stage').textContent = STAGES[stage] || 'Заказ';
  $('#order-status-line').textContent = STAGES[stage] || 'Заказ';
  const isPickup = stage === 'TO_PICKUP' || stage === 'AT_PICKUP';
  $('#order-address').textContent = isPickup ? addr('', o.pickup_street, o.pickup_building) : addr('', o.delivery_street, o.delivery_building);
  const contact = isPickup ? (o.pickup_contact || 'Отправитель') : (o.recipient_name || 'Получатель');
  const tariffName = String(o.service_level).toUpperCase() === 'EXPRESS' ? 'Экспресс' : 'Простой';
  $('#order-sub').innerHTML = `${esc(contact)} · ${esc(o.order_no || '')} · ${tariffName}`
    + (o.zone_name ? ` <span class="order-zone">${esc(o.zone_name)}</span>` : '');
  const commentEl = $('#order-comment');
  if (o.comment) { commentEl.hidden = false; commentEl.textContent = '💬 ' + o.comment; }
  else commentEl.hidden = true;

  const phone = String((isPickup ? o.pickup_phone : o.recipient_phone) || '').replace(/[^\d+]/g, '');
  $('#order-contacts').innerHTML = `
    ${phone ? `<a href="tel:${esc(phone)}">📞 Позвонить</a>` : ''}
    <a href="#" id="nav-link">🧭 Навигатор</a>
    <a href="#" id="support-link">💬 Поддержка</a>
    <a href="#" id="cancel-link">✕ Отменить</a>`;

  const dest = isPickup ? { lat: Number(o.pickup_lat), lon: Number(o.pickup_lon) } : { lat: Number(o.delivery_lat), lon: Number(o.delivery_lon) };
  const dist = haversine(S.lastPos, dest);
  const eta = dist == null ? null : dist / 25 * 60;
  const nearDropoff = !isPickup && dist != null && dist <= COMPLETION_RADIUS_KM;
  $('#order-info').innerHTML = `
    <div><b>${money(o.delivery_cost)}</b><span>оплата</span></div>
    <div><b>${kmFmt(dist)}</b><span>до точки</span></div>
    <div><b>${isPickup ? minFmt(eta) : (nearDropoff ? '✓ рядом' : '≤100 м')}</b><span>${isPickup ? 'в пути' : 'для закрытия'}</span></div>`;

  $('#order-actions').innerHTML = stage === 'AT_PICKUP'
    ? '<button class="btn primary block" id="btn-confirm-pickup">Подтвердить получение</button>'
    : stage === 'AT_DROPOFF'
      ? `<button class="btn primary block" id="btn-confirm-deliver"${nearDropoff ? '' : ' disabled'}>Завершить доставку</button>
         ${nearDropoff ? '' : '<div class="order-sub" style="color:#D92D20;margin-top:6px">Закрыть заказ можно не дальше 100 м от точки доставки</div>'}`
      : `<button class="btn primary block" id="btn-arrive">На месте</button>`;

  $('#nav-link').onclick = (e) => { e.preventDefault(); openNavigator(dest); };
  $('#support-link').onclick = (e) => { e.preventDefault(); openSupportForOrder(o); };
  $('#cancel-link').onclick = (e) => { e.preventDefault(); openCancel(); };
  const btnArrive = $('#btn-arrive');
  if (btnArrive) btnArrive.onclick = () => markArrived(stage);
  const btnConfirmPickup = $('#btn-confirm-pickup');
  if (btnConfirmPickup) btnConfirmPickup.onclick = () => confirmPickup();
  const btnConfirmDeliver = $('#btn-confirm-deliver');
  if (btnConfirmDeliver) btnConfirmDeliver.onclick = () => confirmDelivered();

  drawOrderMap(o, dest, isPickup);
}

function drawOrderMap(o, dest, isPickup) {
  if (!S.orderMap) {
    S.orderMap = L.map('order-map', { zoomControl: false, attributionControl: false }).setView([55.75, 37.61], 14);
    let errors = 0;
    const tiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 });
    tiles.on('tileerror', () => { if (++errors > 4) { try { S.orderMap.remove(); } catch {} S.orderMap = null; $('#order-map').innerHTML = '<div style="padding:20px;text-align:center;color:#777;font-weight:600">Карта недоступна. Адрес в шторке.</div>'; } });
    tiles.addTo(S.orderMap);
    S.orderMapLayer = L.layerGroup().addTo(S.orderMap);
  }
  if (!S.orderMap) return;
  S.orderMapLayer.clearLayers();
  const pts = [];
  const me = S.lastPos;
  if (me && me.lat != null) { const p = [Number(me.lat), Number(me.lon)]; pts.push(p); L.marker(p, { icon: courierIcon() }).addTo(S.orderMapLayer); }
  if (o.pickup_lat != null) { const p = [Number(o.pickup_lat), Number(o.pickup_lon)]; pts.push(p); L.marker(p, { icon: pinIcon('А', '#111', '#FCE000') }).addTo(S.orderMapLayer).bindPopup('Точка А'); }
  if (o.delivery_lat != null) {
    const p = [Number(o.delivery_lat), Number(o.delivery_lon)];
    pts.push(p);
    L.marker(p, { icon: pinIcon('Б', '#FCE000', '#111') }).addTo(S.orderMapLayer).bindPopup('Точка Б');
    // Геозона завершения: круг 100 м вокруг точки доставки.
    L.circle(p, { radius: COMPLETION_RADIUS_KM * 1000, color: '#12A150', weight: 2, fillColor: '#12A150', fillOpacity: 0.12 }).addTo(S.orderMapLayer);
  }
  if (pts.length > 1) S.orderMap.fitBounds(L.latLngBounds(pts).pad(.25));
  else if (pts.length) S.orderMap.setView(pts[0], 15);
  setTimeout(() => S.orderMap.invalidateSize(), 80);
}

async function markArrived(stage) {
  if (!S.order || S.busy) return;
  S.busy = true;
  try {
    const s = stage === 'TO_PICKUP' ? 'PICKUP' : 'DROPOFF';
    setGps();
    await api('/orders/' + encodeURIComponent(S.order.tracking_no) + '/arrive', { method: 'POST', body: { stage: s } });
    toast(s === 'PICKUP' ? 'Вы на месте. Заберите посылку' : 'Вы на месте. Отдайте посылку');
    S.order = await loadOrder(S.order.tracking_no);
    renderOrder();
  } catch (e) { toast(e.message, true); }
  finally { S.busy = false; }
}

async function confirmPickup() {
  if (!S.order || S.busy) return;
  S.busy = true;
  try {
    await api('/orders/' + encodeURIComponent(S.order.tracking_no) + '/pickup', { method: 'POST', body: {} });
    toast('Посылка забрана');
    S.order = await loadOrder(S.order.tracking_no);
    renderOrder();
  } catch (e) { toast(e.message, true); }
  finally { S.busy = false; }
}

async function confirmDelivered() {
  if (!S.order || S.busy) return;
  S.busy = true;
  try {
    await api('/orders/' + encodeURIComponent(S.order.tracking_no) + '/complete', {
      method: 'POST', body: { confirmation_type: 'CODE' },
    });
    toast('Заказ доставлен');
    closeOrder();
    await loadMe();
    loadMoney();
    // Сразу предлагаем следующий заказ.
    setTimeout(() => pollOffers(), 600);
  } catch (e) { toast(e.message, true); }
  finally { S.busy = false; }
}

function closeOrder() {
  stopOrderGps();
  S.order = null;
  $('#order-screen').hidden = true;
  if (S.orderMap) { try { S.orderMap.remove(); } catch {} S.orderMap = null; }
  renderMap();
  loadMe().catch(() => {});
}



/* ============================================================ навигатор === */
async function openNavigator(dest) {
  if (!dest || dest.lat == null) return toast('У точки нет координат', true);
  const from = S.lastPos || { lat: 55.752, lon: 37.615 };
  const yandex = `https://yandex.ru/maps/?rtext=${from.lat},${from.lon}~${dest.lat},${dest.lon}&rtt=auto`;
  let osrm = null;
  try {
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${from.lon},${from.lat};${dest.lon},${dest.lat}?overview=full&geometries=geojson&steps=true`);
    if (r.ok) osrm = (await r.json()).routes?.[0] || null;
  } catch { /* нет сети */ }
  const dist = osrm ? osrm.distance / 1000 : haversine(from, dest);
  const dur = osrm ? osrm.duration / 60 : (dist != null ? dist / 25 * 60 : null);
  const steps = (osrm?.legs?.[0]?.steps || []).slice(0, 6);
  modal('Навигатор', `
    <div class="order-info" style="margin-top:0">
      <div><b>${kmFmt(dist)}</b><span>расстояние</span></div>
      <div><b>${minFmt(dur)}</b><span>в пути</span></div>
      <div><b>${esc(dest.label || 'точка')}</b><span>точка</span></div>
    </div>
    <div id="nav-map" style="height:220px;border-radius:14px;margin:12px 0;overflow:hidden"></div>
    ${steps.map((s) => `<div style="display:flex;gap:8px;padding:8px 0;border-bottom:1px solid #eee"><b>↑</b><div>${esc(s.name || 'Продолжайте движение')}<div style="color:#888;font-size:12px">${s.distance ? Math.round(s.distance) + ' м' : ''}</div></div></div>`).join('')}
    <a class="btn primary block" style="margin-top:12px;text-align:center;text-decoration:none" href="${esc(yandex)}" target="_blank" rel="noopener">Открыть в Яндекс.Картах</a>
    <button class="btn block" style="margin-top:8px" onclick="closeModal()">Закрыть</button>`);
  setTimeout(() => {
    const el = document.getElementById('nav-map');
    if (!el) return;
    const m = L.map(el, { zoomControl: false, attributionControl: false }).setView([from.lat, from.lon], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(m);
    if (osrm) {
      const coords = osrm.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
      L.polyline(coords, { color: '#111', weight: 5 }).addTo(m);
      m.fitBounds(L.latLngBounds(coords).pad(.15));
    }
    L.marker([dest.lat, dest.lon], { icon: pinIcon('Б', '#FCE000', '#111') }).addTo(m);
  }, 60);
}

/* ================================================================ отмена === */
function openCancel() {
  if (!S.order) return;
  modal('Отмена заказа', `
    <p style="color:#666;font-size:13px">Если клиент уже отправил заказ, отмена согласуется с поддержкой: вы возвращаете посылку, оплата за заказ клиенту не списывается.</p>
    <label>Причина</label>
    <select id="cancel-reason">
      <option value="NO_ANSWER">Клиент не отвечает</option>
      <option value="WRONG_ADDR">Неверный адрес</option>
      <option value="REFUSED">Клиент отказался</option>
      <option value="NO_MONEY">Нет средств для COD</option>
      <option value="ACCESS_DENIED">Нет доступа в здание</option>
    </select>
    <label>Комментарий</label>
    <textarea id="cancel-comment" rows="3" placeholder="Коротко опишите ситуацию"></textarea>
    <button class="btn danger block" style="margin-top:12px" id="cancel-submit">Отменить заказ</button>`);
  $('#cancel-submit').onclick = async () => {
    const reason = $('#cancel-comment').value.trim() || $('#cancel-reason').selectedOptions[0].textContent;
    try {
      await api('/orders/' + encodeURIComponent(S.order.tracking_no) + '/cancel', {
        method: 'POST', body: { reason, reason_code: $('#cancel-reason').value },
      });
      closeModal(); toast('Заказ отменён'); closeOrder();
      setTimeout(() => pollOffers(), 600);
    } catch (e) { toast(e.message, true); }
  };
}

/* ============================================================== вкладки === */
function switchTab(tab) {
  S.tab = tab;
  $$('.nav-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  if (tab === 'map') { showMap(); return; }
  $('#line-wrap').hidden = true;
  if (tab === 'money') renderMoneyPage();
  if (tab === 'profile') renderProfilePage();
  if (tab === 'support') renderSupportPage();
}

function showMap() {
  $('#line-wrap').hidden = false;
  renderSheet();
  renderMap();
}

async function renderSheet() {
  const el = $('#sheet-content');
  const m = S.me;
  if (!m) { el.innerHTML = '<div class="sheet-title">Загрузка…</div>'; return; }
  const c = m.courier;
  const tr = TRANSPORT[c.transport_mode] || TRANSPORT.FOOT;
  const tasks = (m.active || []).filter((t) => !['DELIVERED', 'CLOSED', 'FAILED', 'RETURN'].includes(String(t.status_code).toUpperCase()));
  const activeTask = tasks[0];
  el.innerHTML = `
    <div class="sheet-title">${S.online ? 'Ищем заказ' : 'Вы офлайн'}</div>
    <div class="sheet-sub">${S.online
      ? `На линии · ${tr.ico} ${tr.name.toLowerCase()} · заказы до ${tr.radius} км`
      : 'Нажмите «На линию» — приложение сразу предложит ближайший заказ'}</div>
    <div class="stat-row">
      <div class="stat"><b>${c.rating ? Number(c.rating).toFixed(2) : '—'}</b><span>рейтинг</span></div>
      <div class="stat"><b>${m.today.delivered}</b><span>заказов</span></div>
      <div class="stat"><b>${money(m.today.net)}</b><span>доход</span></div>
    </div>
    ${activeTask ? `
      <div class="task-card">
        <div class="task-head">
          <div><div class="task-title">Текущий заказ</div><small style="color:#888">${esc(activeTask.tracking_no)}</small></div>
          <div class="task-price">${money(activeTask.delivery_cost)}</div>
        </div>
        <div class="task-route">
          <div class="task-line"><span class="pin a">А</span><div><b>${esc(addr('', activeTask.pickup_street, activeTask.pickup_building))}</b><small>забрать посылку</small></div></div>
          <div class="task-line"><span class="pin b">Б</span><div><b>${esc(addr('', activeTask.delivery_street, activeTask.delivery_building))}</b><small>доставить получателю</small></div></div>
        </div>
        <div class="task-actions"><button class="btn primary" id="resume-order">Продолжить</button></div>
      </div>` : `
      <div class="task-card">
        <div class="task-head"><div class="task-title">Нет активного заказа</div></div>
        <div style="color:#888;font-size:13px;margin-top:6px">${S.online
          ? 'Ждите — предложение появится здесь автоматически.'
          : 'Выйдите на линию, чтобы начать смену.'}</div>
      </div>`}
    <h3 style="margin:16px 0 4px;font-size:16px">Спрос по районам</h3>
    <div class="zone-legend"><span>дешевле</span><span class="grad"></span><span>дороже</span></div>
    <div class="zone-grid">${(m.zones || []).map((z) => `
      <div class="zone-card" style="background:${esc(z.color)}">
        <b>${esc(z.zone_name)}</b>
        <small>коэффициент</small>
        <div class="zc-coef">×${Number(z.coefficient).toFixed(1)}</div>
      </div>`).join('') || '<div style="color:#888;font-size:13px">Зоны не настроены</div>'}</div>
    <button class="btn ghost block" style="margin-top:12px" onclick="showHeatmap()">Показать тепловую карту</button>`;
  const resume = $('#resume-order');
  if (resume) resume.onclick = () => openOrder(activeTask.tracking_no);
}

window.showHeatmap = () => {
  switchTab('map');
  zoneRects();
  toast('Тепловая карта: чем краснее район, тем выше коэффициент');
};

/* =============================================================== деньги === */
async function loadMoney() {
  try { return await api('/couriers/me/earnings'); } catch { return null; }
}

async function renderMoneyPage() {
  const el = $('#sheet-content');
  const [me, earn] = await Promise.all([api('/couriers/me').catch(() => null), loadMoney()]);
  if (me) S.me = me;
  const totals = earn?.totals || { gross: 0, commission: 0, net: 0 };
  const orders = earn?.orders || [];
  el.innerHTML = `
    <div class="sheet-title">Деньги</div>
    <div class="money-card">
      <div class="m-label">Чистый доход за сегодня</div>
      <div class="m-value">${money(totals.net)}</div>
      <div class="m-sub">Выручка ${money(totals.gross)} · комиссия ${money(totals.commission)}</div>
    </div>
    <div class="stat-row">
      <div class="stat"><b>${money(S.me?.courier?.balance || 0)}</b><span>баланс</span></div>
      <div class="stat"><b>${money(S.me?.today?.compensation || 0)}</b><span>компенсации</span></div>
      <div class="stat"><b>${S.me?.today?.delivered || 0}</b><span>заказов</span></div>
    </div>
    <h3 style="margin:14px 0 8px;font-size:16px">Заказы за день</h3>
    <div class="list">
      ${orders.length ? orders.map((o) => `
        <div class="list-item">
          <div class="li-main"><b>${esc(o.order_no || o.tracking_no)}</b><small>${esc(addr(o.city, o.street, o.building))} · ${timeFmt(o.delivered_at)}</small></div>
          <div class="li-right"><b>${money2(o.net_amount)}</b><small>из ${money2(o.delivery_cost)}</small></div>
        </div>`).join('') : '<div style="color:#888;font-size:13px">За сегодня выполненных заказов нет</div>'}
    </div>
    <button class="btn ghost block" style="margin-top:14px" onclick="switchTab('map')">К карте</button>`;
}

/* =============================================================== профиль === */
async function renderProfilePage() {
  const el = $('#sheet-content');
  const me = await api('/couriers/me').catch(() => null);
  if (me) S.me = me;
  const c = S.me?.courier || {};
  const tr = TRANSPORT[c.transport_mode] || TRANSPORT.FOOT;
  const docs = c.doc_status === 'PASSED'
    ? '<div class="doc-status">✓ Фотоконтроль пройден</div>'
    : '<div class="doc-status pending">⚠ Документы на проверке</div>';
  el.innerHTML = `
    <div class="profile-head">
      <div class="avatar">${esc((S.user?.full_name || 'К').split(' ').map((w) => w[0]).slice(0, 2).join(''))}</div>
      <div><b>${esc(S.user?.full_name || S.user?.login || 'Курьер')}</b><small>★ ${c.rating ? Number(c.rating).toFixed(2) : '—'} · ${esc(c.phone || '')}</small></div>
    </div>
    ${docs}
    <div class="stat-row">
      <div class="stat"><b>${S.me?.today.delivered || 0}</b><span>заказов</span></div>
      <div class="stat"><b>${money(S.me?.today.net || 0)}</b><span>доход</span></div>
      <div class="stat"><b>${money(c.balance || 0)}</b><span>баланс</span></div>
    </div>
    <div class="setting-row">Способ доставки
      <span>${tr.ico} ${tr.name} <button class="btn small" style="margin-left:8px" onclick="openTransport()">Сменить</button></span>
    </div>
    <div class="setting-row">Лимиты
      <span>до ${tr.radius} км · ${tr.weight} кг${tr.dims ? ' · ' + tr.dims : ''}</span>
    </div>
    <div class="setting-row">Коэффициент транспорта
      <span>×${tr.coef}</span>
    </div>
    <div class="setting-row">Статус линии
      <span class="switch ${S.online ? 'on' : ''}" id="sw-line"></span>
    </div>
    <div class="setting-row">Автоотправка GPS
      <span class="switch ${S.autoGps ? 'on' : ''}" id="sw-gps"></span>
    </div>
    <div class="setting-row">Смена
      <span>${S.shift ? 'открыта ' + timeFmt(S.shift.started_at) : 'закрыта'}</span>
    </div>
    <button class="btn ghost block" style="margin-top:6px" onclick="openShiftManage()">Управление сменой</button>
    <button class="btn danger block" style="margin-top:14px" onclick="logout()">Выйти</button>`;
  $('#sw-line').onclick = () => toggleLine();
  $('#sw-gps').onclick = () => toggleAutoGps();
}

/* ============================================================== линия ==== */
async function toggleLine(force) {
  const next = force == null ? !S.online : Boolean(force);
  if (S.busy) return;
  if (next && !S.pendingTransport) { openTransport(); return; }
  S.busy = true;
  try {
    const body = { online: next };
    if (next) body.transport = S.pendingTransport;
    const r = await api('/couriers/line', { method: 'POST', body });
    S.online = next;
    if (!next) S.pendingTransport = null;
    await loadMe();
    await loadShift();
    toast(next ? 'Вы на линии' : 'Вы ушли с линии');
    if (S.tab === 'map') renderSheet();
    // Если курьер вышел на линию и он подходит под заказ — предложение
    // появляется сразу, без дополнительных нажатий.
    if (next) pollOffers();
  } catch (e) { toast(e.message, true); }
  finally { S.busy = false; }
}

/* ========================================================= транспорт ==== */
window.openTransport = () => {
  $('#transport-err').hidden = true;
  $$('.transport-opt').forEach((b) => b.classList.toggle('sel', b.dataset.mode === S.pendingTransport));
  $('#transport-modal').hidden = false;
};

function bindTransport() {
  $$('.transport-opt').forEach((b) => b.onclick = async () => {
    const mode = b.dataset.mode;
    $$('.transport-opt').forEach((x) => x.classList.toggle('sel', x === b));
    S.pendingTransport = mode;
    $('#transport-modal').hidden = true;
    if (S.online) {
      // Смена транспорта на линии — сохраняем на сервере.
      try { await api('/couriers/line', { method: 'POST', body: { online: true, transport: mode } }); } catch {}
      await loadMe().catch(() => {});
      renderSheet();
    } else {
      await toggleLine(true);
    }
  });
  $('#transport-close').onclick = () => { $('#transport-modal').hidden = true; };
}

function renderTop() {
  const c = S.me?.courier || {};
  const tr = TRANSPORT[c.transport_mode] || TRANSPORT.FOOT;
  $('#online-badge').classList.toggle('on', S.online);
  $('#online-text').textContent = S.online ? `На линии · ${tr.short}` : 'Офлайн';
  $('#top-earn').textContent = money(S.me?.today.net || 0);
  $('#top-sub').textContent = S.online ? 'доход за сегодня' : 'нажмите «На линию»';
  $('#rating-chip').textContent = '★ ' + (c.rating ? Number(c.rating).toFixed(2) : '—');
  const btn = $('#btn-line');
  btn.textContent = S.online ? 'Уйти с линии' : 'На линию';
  btn.classList.toggle('on', S.online);
}

/* ================================================================ GPS ==== */
function setGps() {
  if (S.fakeGps) return; // ручная позиция активна — реальный GPS не перезаписываем
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(async (pos) => {
    S.lastPos = { lat: pos.coords.latitude, lon: pos.coords.longitude };
    try {
      await api('/gps', { method: 'POST', body: { lat: S.lastPos.lat, lon: S.lastPos.lon, accuracy: pos.coords.accuracy } });
    } catch {}
    renderMap();
    if (S.order) renderOrder();
  }, () => {}, { enableHighAccuracy: true, timeout: 10000, maximumAge: 5000 });
}

function openFakeGps() {
  const cur = S.lastPos;
  const presets = [
    { name: 'Москва, центр', lat: 55.7558, lon: 37.6173 },
    { name: 'Курьяново (юг)', lat: 55.6473, lon: 37.7005 },
    { name: 'Митино (сев-запад)', lat: 55.8366, lon: 37.3561 },
  ];
  const presetsHtml = presets.map((p, i) =>
    `<button class="btn secondary block" style="margin-bottom:6px;font-size:13px" onclick="applyFakeGpsPreset(${i})">${p.name}</button>`
  ).join('');
  modal('Задать позицию вручную', `
    <p style="font-size:13px;color:#888;margin-bottom:12px">Введите адрес или координаты — сервер получит их как настоящие GPS.</p>
    <label style="font-size:12px;color:#888">Адрес</label>
    <div style="display:flex;gap:6px;margin-top:4px;margin-bottom:4px">
      <input id="fake-addr" class="form-input" placeholder="Москва, ул. Тверская, 1" style="flex:1">
      <button class="btn primary" id="btn-geocode" onclick="geocodeFakeAddr()" style="white-space:nowrap">Найти</button>
    </div>
    <div id="fake-geo-status" style="font-size:12px;color:#888;min-height:16px;margin-bottom:8px"></div>
    <div style="border-top:1px solid #eee;padding-top:10px;margin-bottom:8px">
      <div style="font-size:12px;color:#aaa;margin-bottom:6px">Быстрые пресеты</div>
      ${presetsHtml}
    </div>
    <div style="border-top:1px solid #eee;padding-top:10px">
      <div style="font-size:12px;color:#aaa;margin-bottom:6px">Или вручную по координатам</div>
      <div style="display:flex;gap:8px">
        <div style="flex:1"><label style="font-size:12px;color:#888">Широта</label>
          <input id="fake-lat" class="form-input" type="number" step="0.0001" value="${cur ? cur.lat.toFixed(5) : '55.75000'}" style="margin-top:4px"></div>
        <div style="flex:1"><label style="font-size:12px;color:#888">Долгота</label>
          <input id="fake-lon" class="form-input" type="number" step="0.0001" value="${cur ? cur.lon.toFixed(5) : '37.61730'}" style="margin-top:4px"></div>
      </div>
    </div>
    <button class="btn primary block" style="margin-top:14px" onclick="saveFakeGps()">Применить</button>
    ${S.fakeGps ? '<button class="btn secondary block" style="margin-top:8px" onclick="clearFakeGps()">Сбросить (вернуть реальный GPS)</button>' : ''}
  `);
  // Enter в поле адреса → геокодинг
  setTimeout(() => {
    const inp = $('#fake-addr');
    if (inp) inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') geocodeFakeAddr(); });
  }, 50);
}
window.geocodeFakeAddr = async function() {
  const q = ($('#fake-addr')?.value || '').trim();
  if (!q) return;
  const status = $('#fake-geo-status');
  if (status) status.textContent = 'Поиск…';
  const btn = $('#btn-geocode');
  if (btn) btn.disabled = true;
  try {
    const r = await fetch(
      'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q),
      { headers: { 'Accept-Language': 'ru', 'User-Agent': 'skorokhod-courier/1.0' } }
    );
    const data = await r.json();
    if (!data.length) {
      if (status) status.textContent = 'Адрес не найден — попробуйте уточнить';
      return;
    }
    const { lat, lon, display_name } = data[0];
    $('#fake-lat').value = parseFloat(lat).toFixed(5);
    $('#fake-lon').value = parseFloat(lon).toFixed(5);
    if (status) status.textContent = display_name;
  } catch {
    if (status) status.textContent = 'Ошибка геокодинга — проверьте соединение';
  } finally {
    if (btn) btn.disabled = false;
  }
};
window.applyFakeGpsPreset = function(i) {
  const presets = [
    { lat: 55.7558, lon: 37.6173 },
    { lat: 55.6473, lon: 37.7005 },
    { lat: 55.8366, lon: 37.3561 },
  ];
  const p = presets[i];
  $('#fake-lat').value = p.lat;
  $('#fake-lon').value = p.lon;
  const status = $('#fake-geo-status');
  if (status) status.textContent = '';
};
window.saveFakeGps = async function() {
  const lat = parseFloat($('#fake-lat').value);
  const lon = parseFloat($('#fake-lon').value);
  if (isNaN(lat) || isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    toast('Неверные координаты', true); return;
  }
  S.fakeGps = { lat, lon };
  S.lastPos = { lat, lon };
  $('#btn-fake-gps').classList.add('active');
  closeModal();
  try { await api('/gps', { method: 'POST', body: { lat, lon, accuracy: 10 } }); } catch {}
  renderMap();
  if (S.order) renderOrder();
  toast(`Позиция: ${lat.toFixed(4)}, ${lon.toFixed(4)}`);
};
window.clearFakeGps = function() {
  S.fakeGps = null;
  $('#btn-fake-gps').classList.remove('active');
  closeModal();
  toast('Возврат к реальному GPS');
  setGps();
};
function startOrderGps() {
  stopOrderGps();
  setGps();
  S.geoTimer = setInterval(() => { if (!document.hidden) setGps(); }, 20000);
}
function stopOrderGps() {
  if (S.geoTimer) clearInterval(S.geoTimer);
  S.geoTimer = null;
}
function toggleAutoGps() {
  S.autoGps = !S.autoGps;
  localStorage.setItem('skh_m_auto', S.autoGps ? '1' : '0');
  if (S.tab === 'profile') renderProfilePage();
  toast(S.autoGps ? 'Автоотправка GPS включена' : 'Автоотправка GPS выключена');
}

/* =============================================================== таймеры == */
function startTimers() {
  stopTimers();
  S.pollTimer = setInterval(async () => {
    if (document.hidden || !S.token) return;
    try {
      await loadMe();
      if (S.online && !S.offer && !S.order) await pollOffers();
      if (S.order) { S.order = await loadOrder(S.order.tracking_no); if (S.order) renderOrder(); }
      if (S.tab === 'map' && !S.order) renderSheet();
      if (S.tab === 'support' && S.chatThread) refreshChat();
    } catch { /* сеть */ }
  }, 8000);
  S.offerPoll = setInterval(() => {
    if (!document.hidden && S.online && !S.offer && !S.order && !S.tab.match(/money|profile|support/)) pollOffers();
  }, 4000);
}
function stopTimers() {
  [S.pollTimer, S.offerPoll, S.geoTimer, S.offerTick].forEach((t) => t && clearInterval(t));
  S.pollTimer = S.offerPoll = S.geoTimer = S.offerTick = null;
}

/* ================================================================ модал === */
function modal(title, html) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  $('#modal').hidden = false;
}
function closeModal() { $('#modal').hidden = true; }

window.closeModal = closeModal;
window.switchTab = switchTab;
window.logout = logout;
window.toggleLine = toggleLine;

/* ================================================================ смена ==== */
function openShiftManage() {
  modal('Смена', `
    <p style="color:#666;font-size:13px">${S.shift ? 'Смена открыта ' + timeFmt(S.shift.started_at) + '. Закрытие доступно после сверки COD.' : 'Смена закрыта. Откройте смену, чтобы начать работу.'}</p>
    <button class="btn primary block" style="margin-top:12px" id="shift-open">Открыть смену</button>
    <button class="btn ghost block" style="margin-top:8px" id="shift-close">Закрыть смену</button>`);
  $('#shift-open').onclick = async () => {
    try { await api('/shifts/open', { method: 'POST', body: {} }); await loadShift(); closeModal(); toast('Смена открыта'); if (S.tab === 'profile') renderProfilePage(); }
    catch (e) { toast(e.message, true); }
  };
  $('#shift-close').onclick = async () => {
    if (!S.shift) return toast('Смена не открыта', true);
    if (!confirm('Закрыть смену?')) return;
    try { await api('/shifts/' + S.shift.shift_id + '/close', { method: 'POST', body: { cash: 0 } }); await loadShift(); closeModal(); toast('Смена закрыта'); if (S.tab === 'profile') renderProfilePage(); }
    catch (e) { toast(e.message, true); }
  };
}

/* ============================================================ поддержка === */
async function renderSupportPage() {
  const el = $('#sheet-content');
  el.innerHTML = '<div class="sheet-title">Поддержка</div><div class="sheet-sub">Загрузка…</div>';
  try {
    const r = await api('/support/threads');
    const rows = r.data || [];
    el.innerHTML = `
      <div class="sheet-title">Поддержка</div>
      <div class="sheet-sub">Вопросы по заказам и отменам — здесь</div>
      <div class="chat-list">
        ${rows.length ? rows.map((t) => `
          <div class="chat-item" data-thread="${t.thread_id}">
            <div style="display:flex;justify-content:space-between;gap:8px">
              <b>${esc(t.subject)}</b>
              ${t.unread_staff ? `<span class="badge">${t.unread_staff}</span>` : ''}
            </div>
            <small>${esc(t.order_no || '')} · ${esc((t.last_message || '').slice(0, 70))}</small>
            <small>${timeFmt(t.updated_at)} · ${t.status === 'OPEN' ? 'открыт' : 'закрыт'}</small>
          </div>`).join('') : '<div style="color:#888;font-size:13px">Обращений нет</div>'}
      </div>
      <button class="btn primary block" style="margin-top:14px" onclick="openNewChat()">＋ Новое обращение</button>`;
    $$('.chat-item').forEach((x) => x.onclick = () => openChat(Number(x.dataset.thread)));
  } catch (e) { el.innerHTML = `<div class="sheet-title">Поддержка</div><div class="sheet-sub">${esc(e.message)}</div>`; }
}

window.openNewChat = () => {
  modal('Новое обращение', `
    <label>Тема</label>
    <input id="nt-subject" placeholder="Например: не могу доставить заказ">
    <label>Сообщение</label>
    <textarea id="nt-body" rows="4" placeholder="Опишите ситуацию"></textarea>
    <button class="btn primary block" style="margin-top:12px" onclick="sendNewThread()">Отправить в поддержку</button>`);
};

window.sendNewThread = async () => {
  const subject = $('#nt-subject').value.trim() || 'Обращение курьера';
  const body = $('#nt-body').value.trim();
  if (!body) return toast('Введите сообщение', true);
  try {
    const r = await api('/support/threads', { method: 'POST', body: { subject, message: body } });
    closeModal();
    S.chatThread = r.thread_id;
    switchTab('support');
    openChat(r.thread_id);
  } catch (e) { toast(e.message, true); }
};

window.openSupportForOrder = async (o) => {
  modal('Поддержка по заказу', `
    <p style="color:#666;font-size:13px">Заказ ${esc(o.order_no || o.tracking_no)}. Отмена после отправки — через поддержку: вы возвращаете посылку, оплата за заказ не списывается.</p>
    <label>Сообщение</label>
    <textarea id="so-body" rows="4" placeholder="Что случилось с заказом?"></textarea>
    <button class="btn primary block" style="margin-top:12px" onclick="sendOrderSupport()">Отправить в поддержку</button>`);
  S.supportOrder = o.order_no;
};

window.sendOrderSupport = async () => {
  const body = $('#so-body').value.trim();
  if (!body) return toast('Введите сообщение', true);
  try {
    const r = await api('/support/threads', { method: 'POST', body: {
      subject: 'Вопрос по заказу ' + (S.supportOrder || ''), order_no: S.supportOrder, message: body,
    } });
    closeModal();
    toast('Обращение отправлено в поддержку');
    S.chatThread = r.thread_id;
    openChat(r.thread_id);
  } catch (e) { toast(e.message, true); }
};

async function openChat(threadId) {
  S.chatThread = threadId;
  modal('Чат с поддержкой', `
    <div class="chat-window" id="chat-window"><div style="color:#888;font-size:13px">Загрузка…</div></div>
    <div class="chat-input">
      <input id="chat-text" placeholder="Сообщение…">
      <button class="btn primary" id="chat-send">Отправить</button>
    </div>`);
  $('#chat-send').onclick = sendChat;
  $('#chat-text').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });
  await refreshChat();
}

async function refreshChat() {
  if (!S.chatThread) return;
  try {
    const r = await api('/support/threads/' + S.chatThread);
    const box = $('#chat-window');
    if (!box) return;
    box.innerHTML = (r.messages || []).map((m) => `
      <div class="chat-msg ${m.sender_role === 'courier' ? 'mine' : 'other'}">${esc(m.body)}<small>${esc(m.sender_name || m.sender_role)} · ${timeFmt(m.created_at)}</small></div>`).join('')
      || '<div style="color:#888;font-size:13px">Сообщений пока нет</div>';
    box.scrollTop = box.scrollHeight;
  } catch { /* сеть */ }
}

async function sendChat() {
  const text = $('#chat-text').value.trim();
  if (!text || !S.chatThread) return;
  $('#chat-text').value = '';
  try {
    await api('/support/threads/' + S.chatThread + '/messages', { method: 'POST', body: { body: text } });
    await refreshChat();
  } catch (e) { toast(e.message, true); }
}

/* ================================================================ boot ==== */
async function boot() {
  if (!S.token) { showLogin(); return; }
  try {
    const me = await api('/auth/me');
    if (!me.user || me.user.role !== 'courier') { logout('Мобильный клиент только для курьеров'); return; }
    S.user = me.user;
    localStorage.setItem('skh_m_user', JSON.stringify(me.user));
    $('#login').hidden = true;
    $('#app').hidden = false;
    $('#bottom-nav').hidden = false;
    await loadShift();
    await loadMe();
    initMap();
    renderMap();
    renderSheet();
    startTimers();
    setGps();
    if (S.online) pollOffers();
    if (me.user.must_change_password) toast('Временный пароль: смените его через администратора');
  } catch (e) {
    if (S.token) showLogin(e.message);
  }
}

/* ================================================================ init ==== */
function init() {
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#l-err');
    err.hidden = true;
    try {
      const r = await api('/auth/login', { method: 'POST', body: { login: $('#l-user').value.trim(), password: $('#l-pass').value } });
      if (!r.user || r.user.role !== 'courier') throw new Error('Приложение только для курьеров');
      S.token = r.token; S.user = r.user;
      localStorage.setItem('skh_m_token', r.token);
      localStorage.setItem('skh_m_user', JSON.stringify(r.user));
      await boot();
    } catch (ex) { err.hidden = false; err.textContent = ex.message; }
  });
  $('#online-badge').onclick = () => { if (S.tab !== 'map') switchTab('map'); else openShiftManage(); };
  $('#rating-chip').onclick = () => { switchTab('profile'); };
  $('#btn-line').onclick = () => toggleLine();
  $('#btn-fake-gps').onclick = () => openFakeGps();
  $('#btn-accept').onclick = acceptOffer;
  $('#btn-skip').onclick = skipOffer;
  $('#order-back').onclick = () => { if (S.order && confirm('Закрыть экран заказа? Заказ останется активным.')) closeOrder(); };
  $('#order-help').onclick = () => modal('Подсказка', '<p style="font-size:14px;line-height:1.6">Курьер проходит этапы по порядку: едет в точку А → «На месте» → «Забрал посылку» → едет в точку Б → «На месте» (не дальше 100 м от адреса) → «Заказ доставлен». Кнопки-слайдеры защищают от случайного нажатия.</p><button class="btn primary block" onclick="closeModal()">Понятно</button>');
  $('#modal-close').onclick = closeModal;
  $('#modal').onclick = (e) => { if (e.target.id === 'modal') closeModal(); };
  bindTransport();
  $$('.nav-tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.token) { setGps(); loadMe().catch(() => {}); if (S.online && !S.offer && !S.order) pollOffers(); }
  });
  boot();
}

init();
