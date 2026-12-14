/* СкороХод — веб-кабинет. Ванильный JS, без сборки. */
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v) => (v == null || v === '' ? '—' : typeof v === 'string' && /^\d+\.\d+$/.test(v) ? Number(v).toLocaleString('ru-RU', { maximumFractionDigits: 2 }) : esc(v));
const date = (v) => (v ? esc(String(v).slice(0, 16).replace('T', ' ')) : '—');
const addr = (street, building) => [street, building].filter(Boolean).join(', ') || '—';

const state = {
 token: localStorage.getItem('skh_token') || null,
 user: null, settings: null, section: localStorage.getItem('skh_section') || 'dashboard', page: 1, size: 50,
 q: '', sort: '', dir: 'asc', filters: {}, selection: new Set(),
 trackNo: localStorage.getItem('skh_track') || '', notifications: [],
};

// Обычный рабочий контур: заказы, курьеры, поддержка, справочники.
// Администратор БД (роль admin) работает в отдельном контуре «База данных»:
// он видит только состояние базы, архивацию и состояние сервера.
const SECTIONS = {
 dashboard: { title: 'Рабочий стол', icon: '◈', roles: ['operator', 'dispatcher'], group: 'Обзор' },
 orders: { title: 'Заказы', icon: '▣', roles: ['operator', 'dispatcher'], group: 'Операции', resource: 'orders' },
 shipments: { title: 'Отправления', icon: '▥', roles: ['operator', 'dispatcher'], group: 'Операции', resource: 'shipments' },
 courierBase: { title: 'База курьеров', icon: '', roles: ['operator', 'dispatcher'], group: 'Операции' },
 support: { title: 'Поддержка', icon: '', roles: ['operator', 'dispatcher', 'client'], group: 'Операции' },
 pricing: { title: 'Тарифы и зоны', icon: '▦', roles: ['operator'], group: 'Тарифы' },
 client: { title: 'Заказать доставку', icon: '', roles: ['client'], group: 'Клиент' },
 clients: { title: 'Клиенты', icon: '◉', roles: ['operator'], group: 'Справочники', resource: 'clients' },
 contracts: { title: 'Договоры', icon: '▤', roles: ['operator'], group: 'Справочники', resource: 'contracts' },
 invoices: { title: 'Счета клиентам', icon: '₽', roles: ['operator'], group: 'Справочники', resource: 'invoices' },
 cod: { title: 'Наложенные платежи', icon: '↔', roles: ['operator'], group: 'Справочники', resource: 'cod' },
 reports: { title: 'Отчёты и аналитика', icon: '▥', roles: ['operator', 'dispatcher'], group: 'Аналитика' },
 // Контур администратора БД.
 db: { title: 'Состояние базы', icon: '◈', roles: ['admin'], group: 'База данных' },
 dbArchive: { title: 'Архивация и обслуживание', icon: '⟲', roles: ['admin'], group: 'База данных' },
 dbBackups: { title: 'Резервные копии', icon: '', roles: ['admin'], group: 'База данных' },
 dbSecurity: { title: 'Учётные записи БД', icon: '', roles: ['admin'], group: 'База данных' },
 dbRoles: { title: 'Роли и права', icon: '', roles: ['admin'], group: 'База данных' },
 dbAudit: { title: 'Журнал аудита', icon: '', roles: ['admin'], group: 'База данных', resource: 'audit' },
};

const COLUMNS = {
 clients: [['client_no', 'Номер'], ['name', 'Клиент'], ['client_type', 'Тип'], ['inn', 'ИНН'], ['phone', 'Телефон'], ['status', 'Статус']],
 contracts: [['contract_no', 'Номер'], ['client_name', 'Клиент'], ['tariff_name', 'Тариф'], ['sla_hours', 'SLA, ч'], ['valid_from', 'С'], ['status', 'Статус']],
 orders: [['order_no', 'Номер'], ['client_name', 'Клиент'], ['source', 'Канал'], ['total_amount', 'Сумма'], ['payment_status', 'Оплата'], ['status', 'Статус'], ['created_at', 'Создана']],
 shipments: [['tracking_no', 'Трек-номер'], ['client_name', 'Клиент'], ['status_name', 'Статус'], ['weight_kg', 'Вес, кг'], ['cod_amount', 'COD'], ['zone_name', 'Зона'], ['sla_deadline', 'SLA']],
 tariffs: [['tariff_code', 'Код'], ['tariff_name', 'Тариф'], ['base_price', 'База'], ['price_per_kg', 'За кг'], ['urgent_coef', 'Срочность'], ['valid_from', 'Действует с'], ['status', 'Статус']],
 zones: [['zone_code', 'Код'], ['zone_name', 'Зона'], ['city', 'Город'], ['delivery_days', 'Дней'], ['active', 'Активна']],
 routes: [['route_no', 'Номер'], ['courier_name', 'Курьер'], ['plate_no', 'ТС'], ['zone_name', 'Зона'], ['route_date', 'Дата'], ['status', 'Статус'], ['total_weight_kg', 'Вес, кг']],
 couriers: [['employee_no', 'Таб. №'], ['full_name', 'ФИО'], ['phone', 'Телефон'], ['status', 'Статус'], ['rating', 'Рейтинг']],
 vehicles: [['plate_no', 'Гос. номер'], ['vehicle_type_code', 'Тип'], ['capacity_kg', 'Вместимость, кг'], ['status', 'Статус']],
 invoices: [['invoice_no', 'Номер'], ['client_name', 'Клиент'], ['amount', 'Начислено'], ['paid_amount', 'Оплачено'], ['due_date', 'Оплатить до'], ['status', 'Статус']],
 payments: [['payment_no', 'Номер'], ['invoice_no', 'Счёт'], ['payment_type', 'Тип'], ['method', 'Способ'], ['amount', 'Сумма'], ['paid_at', 'Дата']],
 cod: [['tracking_no', 'Отправление'], ['client_name', 'Клиент'], ['collected_amount', 'Собрано'], ['commission_amount', 'Комиссия'], ['settled_amount', 'Перечислено'], ['status', 'Статус']],
 claims: [['claim_no', 'Номер'], ['tracking_no', 'Отправление'], ['claim_name', 'Тип'], ['amount_claimed', 'Заявлено'], ['compensation_amount', 'Компенсация'], ['status', 'Статус']],
 users: [['login', 'Логин'], ['full_name', 'ФИО'], ['role_code', 'Роль'], ['email', 'E-mail'], ['is_active', 'Активен']],
 audit: [['occurred_at', 'Время'], ['session_user_name', 'Пользователь'], ['action', 'Действие'], ['object_name', 'Объект'], ['object_pk', 'ID'], ['ip_address', 'IP']],
 'status-history': [['changed_at', 'Время'], ['old_status', 'Было'], ['new_status', 'Стало'], ['user_name', 'Пользователь'], ['comment', 'Комментарий']],
};
const OPENABLE = new Set(['shipments', 'orders', 'clients', 'invoices', 'contracts', 'cod']);
const ID_FIELDS = {
 shipments: 'shipment_id', orders: 'order_id', clients: 'client_id',
 invoices: 'invoice_id', contracts: 'contract_id',
 tariffs: 'tariff_id', zones: 'zone_id', cod: 'settlement_id', users: 'user_id',
};
const keyFor = (res, row) => row?.[ID_FIELDS[res]] ?? '';

const FILTERS = {
 orders: [['status', 'Статус', ['NEW', 'ACCEPTED', 'IN_WORK', 'DONE', 'CANCELLED']]],
 shipments: [['status_code', 'Статус', ['NEW', 'PICKED_UP', 'IN_ROUTE', 'DELIVERED', 'FAILED', 'RETURN']]],
 invoices: [['status', 'Статус', ['DRAFT', 'ISSUED', 'PARTIAL', 'PAID', 'OVERDUE', 'CANCELLED']]],
 cod: [['status', 'Статус', ['COLLECTED', 'SETTLED']]],
};

// --------------------------------------------------------------- helpers --
async function api(path, opts = {}) {
 const token = opts.token || state.token;
 const r = await fetch('/api/v1' + path, {
 method: opts.method || 'GET',
 headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
 body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
 });
 let data;
 try { data = await r.json(); } catch { data = {}; }
 if (!r.ok) {
 if (r.status === 401 && !state._loggingOut && !path.startsWith('/auth/me')) { logout(); }
 throw new Error(data.message || `Ошибка ${r.status}`);
 }
 return data;
}
function toast(text, isErr = false) {
 const el = $('#toast'); el.textContent = text; el.className = 'toast' + (isErr ? ' err' : ''); el.hidden = false;
 clearTimeout(toast._t); toast._t = setTimeout(() => { el.hidden = true; }, 3600);
}
function modal(title, html) {
 $('#modal-title').textContent = title; $('#modal-body').innerHTML = html; $('#modal').hidden = false;
}
function closeModal() { $('#modal').hidden = true; }
function tag(v) {
 const s = String(v || '');
 const cls = /DELIVERED|PAID|COMPLETED|DONE|ACTIVE|CLOSED|FULL|APPROVED/.test(s) ? 'ok'
 : /FAILED|OVERDUE|BLOCKED|REJECTED|CANCELLED|RETURN/.test(s) ? 'err'
 : /IN_ROUTE|IN_PROGRESS|IN_WORK|INVESTIGATION|PARTIAL|NEW|UNPAID|HOLD|ISSUED/.test(s) ? 'warn' : '';
 return `<span class="tag ${cls}">${esc(s || '—')}</span>`;
}
// Вердикт состояния базы: OK — всё в норме, WARN — требует внимания, ALERT — авария.
function healthTag(v) {
 const s = String(v || '').toUpperCase();
 const cls = s === 'OK' ? 'ok' : s === 'WARN' ? 'warn' : s === 'ALERT' ? 'err' : '';
 const name = { OK: 'В норме', WARN: 'Внимание', ALERT: 'Тревога' }[s] || s || '—';
 return `<span class="tag ${cls}">${esc(name)}</span>`;
}
function csv(rows, name) {
 if (!rows.length) return toast('Нет данных для экспорта', true);
 const head = Object.keys(rows[0]);
 const text = '\uFEFF' + [head.join(';'), ...rows.map((r) => head.map((h) => JSON.stringify(r[h] ?? '')).join(';'))].join('\n');
 const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
 a.download = name + '.csv'; a.click(); URL.revokeObjectURL(a.href);
}

// ------------------------------------------------------------------ auth --
async function login(e) {
 e?.preventDefault();
 try {
 const r = await api('/auth/login', { method: 'POST', body: { login: $('#login-user').value, password: $('#login-pass').value } });
 if (r.user.role === 'courier') {
 // Веб-кабинет для курьера не нужен — отправляем в мобильное приложение.
 state._loggingOut = true;
 toast('Курьеру — мобильное приложение СкороХод Курьер');
 window.location.href = '/m/';
 return;
 }
 state.token = r.token; state.user = r.user; state._loggingOut = false;
 state.section = defaultSection();
 localStorage.setItem('skh_token', r.token);
 localStorage.setItem('skh_section', state.section);
 await boot();
 } catch (err) {
 $('#login-error').textContent = err.message; $('#login-error').hidden = false;
 }
}
function logout() {
 const t = state.token;
 if (t) fetch('/api/v1/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t } }).catch(() => {});
 state.token = null; state.user = null; state._loggingOut = true; localStorage.removeItem('skh_token');
 $('#shell').hidden = true; $('#login').hidden = false;
}

// ------------------------------------------------------------------ shell -
function sectionAllowed(key) {
 return Boolean(state.user && SECTIONS[key]?.roles.includes(state.user.role));
}
// Стартовый экран роли: у администратора БД — «Состояние базы», у клиента —
// оформление заказа, у остальных — рабочий стол.
function defaultSection() {
 const role = state.user?.role;
 if (role === 'admin') return 'db';
 if (role === 'client') return 'client';
 return 'dashboard';
}
function goSection(key) {
 if (!sectionAllowed(key)) return;
 stopDbTimer();
 stopClientTrackTimer();
 state.section = key; state.page = 1; state.q = ''; state.filters = {}; state.selection.clear();
 localStorage.setItem('skh_section', key);
 renderNav(); render();
 const sidebar = document.querySelector('.sidebar'); if (sidebar) sidebar.classList.remove('open');
}
function renderNav() {
 const groups = {};
 for (const [key, s] of Object.entries(SECTIONS)) {
 if (!s.roles.includes(state.user.role)) continue;
 (groups[s.group] ||= []).push([key, s]);
 }
 $('#nav').innerHTML = Object.entries(groups).map(([g, items]) => `
 <div class="nav-group">${esc(g)}</div>
 ${items.map(([k, s]) => `<div class="nav-item ${state.section === k ? 'active' : ''}" data-section="${k}">
 <span class="ico">${s.icon}</span><span>${esc(s.title)}</span>${k === 'support' && state.unreadSupport ? `<span class="nav-badge">${state.unreadSupport}</span>` : ''}</div>`).join('')}`).join('');
 $$('.nav-item').forEach((el) => el.onclick = () => goSection(el.dataset.section));
}
async function boot() {
 state._loggingOut = false;
 if (!state.token) { $('#login').hidden = false; return; }
 try {
 const me = await api('/auth/me');
 if (!me || !me.user) throw new Error('Профиль не получен');
 state.user = me.user;
 if (state.user.role === 'courier') {
 // Веб-кабинет курьеру не нужен — только мобильное приложение.
 state._loggingOut = true;
 window.location.href = '/m/';
 return;
 }
 document.documentElement.dataset.theme = 'LIGHT';
 $('#user-name').textContent = state.user.full_name || state.user.login;
 $('#user-role').textContent = state.user.role_name || state.user.role;
 $('#login').hidden = true; $('#shell').hidden = false;
 if (!sectionAllowed(state.section)) state.section = defaultSection();
 renderNav(); render(); loadNotifications();
 if (!state.notifyTimer) state.notifyTimer = setInterval(loadNotifications, 30000);
 if (state.user.must_change_password) setTimeout(openPasswordChange, 300);
 } catch (e) {
 if (state._loggingOut) { $('#login').hidden = false; $('#shell').hidden = true; }
 else logout();
 }
}

// ------------------------------------------------------------- password ----
window.openPasswordChange = () => modal('Смена пароля', `
 <p class="subtitle">${state.user?.must_change_password ? 'Администратор выдал временный пароль. Задайте свой пароль: не менее 8 символов, буквы и цифры.' : 'Пароль хранится в виде bcrypt-хэша; после смены остальные сессии завершаются.'}</p>
 <div class="form-grid">
 <label>Текущий пароль<input id="pwd-current" type="password" autocomplete="current-password"></label>
 <label>Новый пароль<input id="pwd-new" type="password" autocomplete="new-password"></label>
 <label>Повтор нового пароля<input id="pwd-repeat" type="password" autocomplete="new-password"></label>
 </div>
 <div id="pwd-error" class="error" hidden></div>
 <div class="form-actions"><button class="btn primary" onclick="submitPasswordChange()">Сменить пароль</button></div>`);
window.submitPasswordChange = async () => {
 const current = $('#pwd-current').value;
 const next = $('#pwd-new').value;
 const err = $('#pwd-error');
 err.hidden = true;
 if (next !== $('#pwd-repeat').value) { err.textContent = 'Пароли не совпадают'; err.hidden = false; return; }
 try {
 await api('/auth/password', { method: 'POST', body: { current_password: current, new_password: next } });
 state.user.must_change_password = false;
 closeModal(); toast('Пароль изменён');
 } catch (e) { err.textContent = e.message; err.hidden = false; }
};

// Уведомления администратора БД — это тревоги состояния базы (нагрузка,
// соединения, кеш, зависшие запросы), а не статусы отправлений.
async function loadDbAlerts() {
 try {
 const r = await api('/admin/db/alerts');
 state.dbAlerts = r;
 const el = $('#notify-count');
 if (!el) return;
 const n = (r.alerts || []).filter((a) => a.level === 'ALERT' || a.level === 'WARN').length;
 el.textContent = n > 9 ? '9+' : String(n);
 el.hidden = n === 0;
 } catch { /* тревоги недоступны — не мешаем работе */ }
}

async function loadNotifications() {
 if (!state.token) return;
 if (state.user?.role === 'admin') return loadDbAlerts();
 try {
 const r = await api('/notifications');
 state.notifications = r.data || [];
 const el = $('#notify-count');
 if (!el) return;
 const unread = state.notifications.filter((n) => new Date(n.changed_at) > Date.now() - 24 * 3600 * 1000).length;
 el.textContent = unread > 9 ? '9+' : String(unread);
 el.hidden = unread === 0;
 } catch {}
}
window.showNotifications = () => {
 if (state.user?.role === 'admin') {
 const h = state.dbAlerts || {};
 const rows = h.alerts || [];
 return modal('Тревоги базы данных', `
 <p class="subtitle">Состояние: ${healthTag(h.status)} · индекс ${h.score ?? '—'}/100 · снимок ${date(h.captured_at)}</p>
 <div class="timeline">${rows.length ? rows.map((a) => `<div><b>${a.level === 'ALERT' ? ' Тревога' : ' Внимание'}</b> · ${esc(a.message)}</div>`).join('')
 : '<div>Тревог нет — база работает в штатном режиме.</div>'}</div>
 <p class="subtitle" style="margin-top:10px">При аварийной нагрузке письмо уходит администраторам БД, а тревога фиксируется в журнале аудита.</p>`);
 }
 const rows = state.notifications || [];
 modal('Уведомления', `<div class="timeline">${rows.map((n) => `<div><b>${esc(n.tracking_no || '')}</b> → ${esc(n.new_status)} · ${date(n.changed_at)}<br><span class="muted">${esc(n.comment || n.user_name || '')}</span></div>`).join('') || '<div>Новых уведомлений нет</div>'}</div>`);
};

// ----------------------------------------------------------------- render -
async function render() {
 const key = state.section;
 const handlers = {
 dashboard: renderDashboard, courierBase: renderCourierBase, support: renderSupport,
 reports: renderReports, client: renderClient, pricing: renderPricing,
 db: renderDbOverview, dbArchive: renderDbArchive, dbBackups: renderBackups,
 dbSecurity: renderSecurity, dbRoles: renderAccess,
 };
 const c = $('#content');
 c.innerHTML = '<div class="empty">Загрузка…</div>';
 try { await (handlers[key] || renderRegistry)(); } catch (err) { c.innerHTML = `<div class="panel"><div class="error">${esc(err.message)}</div></div>`; }
}
function head(title, subtitle, actions = '') {
 return `<div class="page-head"><div><h2>${esc(title)}</h2><div class="subtitle">${esc(subtitle || '')}</div></div><div>${actions}</div></div>`;
}

async function renderDashboard() {
 const [active, ar, couriers, orders] = await Promise.all([
 api('/reports/active'), api('/reports/ar'), api('/reports/couriers'), api('/reports/orders'),
 ]);
 const debt = ar.data.reduce((a, r) => a + Number(r.debt_amount || 0), 0);
 const late = active.data.filter((r) => r.sla_state === 'OVERDUE').length;
 const done = couriers.data.reduce((a, r) => a + Number(r.delivered || 0), 0);
 const express = (orders.data || []).filter((r) => String(r.service_level || '').toUpperCase() === 'EXPRESS').length;
 const byStatus = {};
 active.data.forEach((r) => { byStatus[r.status_name || r.status_code] = (byStatus[r.status_name || r.status_code] || 0) + 1; });
 const max = Math.max(1, ...Object.values(byStatus));
 $('#content').innerHTML = head('Рабочий стол', 'Ключевые показатели службы: маршрут А → Б, без складов',
 `<button class="btn" onclick="exportCurrent()">Экспорт CSV</button>`) + `
 <div class="cards">
 <div class="kpi"><span>Отправлений в работе</span><b>${active.data.length}</b></div>
 <div class="kpi"><span>Просрочено SLA</span><b style="color:var(--err)">${late}</b></div>
 <div class="kpi"><span>Экспресс-заказов</span><b>${express}</b></div>
 <div class="kpi"><span>Доставлено курьерами</span><b>${done}</b></div>
 <div class="kpi"><span>Дебиторская задолженность</span><b>${Math.round(debt).toLocaleString('ru-RU')} ₽</b></div>
 </div>
 <div class="panel"><h3>Отправления по статусам</h3>
 ${Object.keys(byStatus).length ? `<div class="chart">${Object.entries(byStatus).map(([k, v]) => `<div class="bar" style="height:${Math.max(4, v / max * 100)}%"><span>${v}</span></div>`).join('')}</div>
 <div class="chart-labels">${Object.keys(byStatus).map((k) => `<span title="${esc(k)}">${esc(k)}</span>`).join('')}</div>` : '<div class="empty">Нет активных отправлений</div>'}
 </div>
 <div class="panel"><h3>Последние отправления</h3>
 <table><thead><tr><th>Трек</th><th>Клиент</th><th>Статус</th><th>Курьер</th><th>SLA</th></tr></thead><tbody>
 ${active.data.slice(0, 8).map((r) => `<tr><td class="mono">${esc(r.tracking_no)}</td><td>${esc(r.client_name)}</td><td>${tag(r.status_name || r.status_code)}</td><td>${esc(r.courier_name || '—')}</td><td>${tag(r.sla_state)}</td></tr>`).join('')}
 </tbody></table>
 </div>`;
 window._currentRows = active.data;
}

async function renderRegistry() {
 const key = state.section;
 const def = SECTIONS[key];
 const res = def.resource;
 const cols = COLUMNS[res] || [];
 const filters = (FILTERS[res] || []).filter((f) => ['admin', 'operator', 'dispatcher'].includes(state.user.role) || res === 'shipments');
 const qs = new URLSearchParams({ page: state.page, size: state.size });
 if (state.q) qs.set('q', state.q);
 if (state.sort) { qs.set('sort', state.sort); qs.set('dir', state.dir); }
 Object.entries(state.filters).forEach(([k, v]) => v && qs.set(k, v));
 const data = await api('/' + res + '?' + qs);
 const rows = data.data || [];
 window._currentRows = rows;
 const canCreate = false;
 const openable = OPENABLE.has(res);
 const rowId = (r) => keyFor(res, r);
 window._openIndex = window._openIndex || {};
 rows.forEach((r) => { const id = rowId(r); if (id) window._openIndex[res + ':' + id] = r; });
 const adminActions = res === 'users' && state.user.role === 'admin'
 ? '<button class="btn primary" onclick="openUserCreate()">＋ Новый пользователь</button>' : '';
 $('#content').innerHTML = head(def.title, `Реестр «${esc(def.title.toLowerCase())}» · ${rows.length} записей на странице`,
 `${adminActions}
 ${canCreate ? '<button class="btn primary" onclick="openCreateOrder()">＋ Новая заявка</button>' : ''}
 <button class="btn" onclick="exportCurrent()">Экспорт CSV</button>`) + `
 <div class="panel">
 <div class="toolbar">
 <input id="q" placeholder="Поиск…" value="${esc(state.q)}">
 <button class="btn" onclick="applyFilter()">Найти</button>
 ${filters.map(([k, label, opts]) => `<select data-filter="${k}"><option value="">${label}: все</option>${opts.map((o) => `<option ${state.filters[k] === o ? 'selected' : ''}>${o}</option>`).join('')}</select>`).join('')}
 <span class="grow"></span>
 <select id="size">${[25, 50, 100, 200].map((n) => `<option ${state.size === n ? 'selected' : ''}>${n}</option>`).join('')}</select>
 <button class="btn" onclick="saveFilter()">Сохранить фильтр</button>
 ${localStorage.getItem('skh_filter_' + res) ? '<button class="btn" onclick="loadFilter()">Вернуть фильтр</button>' : ''}
 </div>
 <div style="overflow:auto"><table><thead><tr>
 ${cols.map(([k, label]) => `<th data-sort="${k}">${label}${state.sort === k ? (state.dir === 'asc' ? ' ↑' : ' ↓') : ''}</th>`).join('')}
 ${openable ? '<th>Действие</th>' : ''}</tr></thead><tbody>
 ${rows.length ? rows.map((r) => `<tr>${cols.map(([k]) => `<td>${/status|state|payment_status/.test(k) ? tag(r[k]) : /_at$|deadline|_date/.test(k) ? date(r[k]) : fmt(r[k])}</td>`).join('')}
 ${openable ? `<td><button class="btn small" onclick="openCard('${res}','${esc(rowId(r))}')">Открыть</button></td>` : ''}</tr>`).join('')
 : `<tr><td colspan="${cols.length + (openable ? 1 : 0)}" class="empty">Нет данных по выбранным условиям</td></tr>`}
 </tbody></table></div>
 <div class="pager">
 <button class="btn small" ${state.page <= 1 ? 'disabled' : ''} onclick="goPage(${state.page - 1})">←</button>
 <span>Страница ${state.page}</span>
 <button class="btn small" ${rows.length < state.size ? 'disabled' : ''} onclick="goPage(${state.page + 1})">→</button>
 </div>
 </div>`;
 $$('[data-sort]').forEach((th) => th.onclick = () => {
 const k = th.dataset.sort; state.dir = state.sort === k && state.dir === 'asc' ? 'desc' : 'asc'; state.sort = k; render();
 });
 $$('[data-filter]').forEach((s) => s.onchange = () => { state.filters[s.dataset.filter] = s.value; state.page = 1; render(); });
}
window.applyFilter = () => { state.q = $('#q').value; state.page = 1; render(); };
window.goPage = (p) => { state.page = p; render(); };
window.saveFilter = () => { localStorage.setItem('skh_filter_' + state.section, JSON.stringify({ q: state.q, filters: state.filters })); toast('Фильтр сохранён'); };
window.loadFilter = () => { const f = JSON.parse(localStorage.getItem('skh_filter_' + state.section)); state.q = f.q; state.filters = f.filters; render(); };
window.exportCurrent = () => csv(window._currentRows || [], state.section);
document.addEventListener('change', (e) => { if (e.target.id === 'size') { state.size = Number(e.target.value); state.page = 1; render(); } });

async function openCard(res, id) {
 if (!id) return toast('Не найден идентификатор объекта', true);
 if (res === 'shipments') {
 let row = window._openIndex?.['shipments:' + id];
 if (!row) {
 const list = await api('/shipments?size=200');
 row = list.data.find((x) => String(x.shipment_id) === String(id));
 }
 if (!row) return toast('Отправление не найдено', true);
 const card = await api('/shipments/' + encodeURIComponent(row.tracking_no));
 return modal('Отправление ' + card.tracking_no, `
 <div class="form-grid">
 <div><b>Клиент</b><div>${esc(card.client_name)}</div></div>
 <div><b>Статус</b><div>${tag(card.status_name || card.status_code)}</div></div>
 <div><b>Вес</b><div>${fmt(card.weight_kg)} кг</div></div>
 <div><b>COD</b><div>${fmt(card.cod_amount)} ₽</div></div>
 <div><b>Зона</b><div>${esc(card.zone_name || '—')}</div></div>
 <div><b>SLA</b><div>${date(card.sla_deadline)}</div></div>
 </div>
 <h3 style="margin-top:18px">История статусов</h3>
 <div class="timeline">${(card.history || []).map((h) => `<div><b>${esc(h.new_status)}</b> · ${date(h.changed_at)} · ${esc(h.user_name || '')} ${esc(h.comment || '')}</div>`).join('') || '<div>История пуста</div>'}</div>
 ${['admin', 'operator', 'dispatcher'].includes(state.user.role) ? `<div class="form-actions">
 <select id="new-status">${['PICKED_UP', 'IN_ROUTE', 'DELIVERED', 'RETURN', 'FAILED', 'CLOSED'].map((s) => `<option>${s}</option>`).join('')}</select>
 <button class="btn primary" onclick="changeStatus('${esc(card.tracking_no)}')">Сменить статус</button>
 </div>` : ''}`);
 }

 const def = SECTIONS[res] || SECTIONS[state.section] || { title: res };
 const keyOf = (x) => keyFor(res, x);
 let row = window._openIndex?.[res + ':' + id] || null;
 if (!row) {
 const list = await api('/' + res + '?size=200');
 row = (list.data || []).find((x) => String(keyOf(x)) === String(id));
 }
 if (!row) return toast('Объект не найден', true);

 if (res === 'shipments' && ['admin', 'operator', 'dispatcher'].includes(state.user.role)
 && !['DELIVERED', 'CLOSED', 'FAILED'].includes(row.status_code)) {
 const r = await api('/tracking/' + encodeURIComponent(row.tracking_no));
 return modal('Заказ ' + row.tracking_no, `
 <div class="form-grid">
 <div><b>Клиент</b><div>${esc(r.client_name || row.client_name || '—')}</div></div>
 <div><b>Статус</b><div>${tag(r.status_name || r.status_code)}</div></div>
 <div><b>Тариф</b><div>${tag(r.service_level || 'STANDARD')}</div></div>
 <div><b>Зона</b><div>${esc(r.zone_name || '—')}</div></div>
 <div><b>Курьер</b><div>${esc(r.courier_name || 'не назначен')}</div></div>
 <div><b>Сумма</b><div>${fmt(r.delivery_cost)} ₽</div></div>
 <div><b>Откуда (А)</b><div>${esc(r.from_street || '')} ${esc(r.from_building || '')}</div></div>
 <div><b>Куда (Б)</b><div>${esc(r.street || '')} ${esc(r.building || '')}</div></div>
 </div>
 <h3 style="margin-top:16px">История</h3>
 <div class="timeline">${(r.history || []).map((h) => `<div><b>${esc(h.new_status)}</b> · ${date(h.changed_at)} · ${esc(h.comment || '')}</div>`).join('') || '<div>История пуста</div>'}</div>
 <div class="form-actions">
 <button class="btn danger" onclick="cancelOrder('${esc(row.tracking_no)}')">Отменить заказ</button>
 </div>`);
 }

 if (res === 'routes') {
 return modal('Маршрут ' + row.route_no, `
 <p class="subtitle">Маршруты формируются автоматически: курьер принял заказ и сразу едет А → Б.</p>`);
 }

 if (res === 'users') {
 const u = row;
 return modal('Пользователь ' + u.login, `
 <div class="form-grid">
 <div><b>Логин</b><div class="mono">${esc(u.login)}</div></div>
 <div><b>ФИО</b><div>${esc(u.full_name)}</div></div>
 <div><b>Роль</b><div>${esc(u.role_name || u.role_code)}</div></div>
 <div><b>Активна</b><div>${u.is_active ? 'да' : 'нет'}</div></div>
 <div><b>Последний вход</b><div>${date(u.last_login_at)}</div></div>
 <div><b>Сессий</b><div>${u.active_sessions ?? 0}</div></div>
 <div><b>Неудачных попыток</b><div>${u.failed_attempts ?? 0}</div></div>
 <div><b>Блокировка до</b><div>${date(u.locked_until)}</div></div>
 </div>
 <div class="form-actions"><button class="btn primary" onclick="openUserEdit(${u.user_id})">Изменить</button></div>`);
 }

 if (res === 'cod') {
 const canSettle = row.status === 'COLLECTED' && ['admin', 'operator'].includes(state.user.role);
 return modal('Расчёт COD ' + row.tracking_no, `
 <div class="form-grid">
 <div><b>Отправление</b><div class="mono">${esc(row.tracking_no)}</div></div>
 <div><b>Клиент</b><div>${esc(row.client_name || '—')}</div></div>
 <div><b>Собрано</b><div>${fmt(row.collected_amount)} ₽</div></div>
 <div><b>Комиссия</b><div>${fmt(row.commission_amount)} ₽</div></div>
 <div><b>К перечислению</b><div>${fmt(row.settled_amount == null ? Number(row.collected_amount) - Number(row.commission_amount) : row.settled_amount)} ₽</div></div>
 <div><b>Статус</b><div>${tag(row.status)}</div></div>
 </div>
 ${canSettle ? `<div class="form-actions"><button class="btn primary" onclick="settleCod(${row.settlement_id})">Сверить и перечислить</button></div>` : ''}`);
 }

 const cols = COLUMNS[res] || Object.keys(row).filter((k) => !/_id$/.test(k)).slice(0, 12).map((k) => [k, k]);
 modal(def.title, `<div class="form-grid">${cols.map(([k, label]) => `<div><b>${esc(label)}</b><div>${/status|state|payment_status/.test(k) ? tag(row[k]) : /_at$|deadline|_date/.test(k) ? date(row[k]) : fmt(row[k])}</div></div>`).join('')}</div>`);
}
window.changeStatus = async (track) => {
 try { await api('/shipments/' + encodeURIComponent(track) + '/status', { method: 'POST', body: { status: $('#new-status').value, comment: 'Из веб-кабинета' } });
 closeModal(); toast('Статус изменён'); render(); } catch (e) { toast(e.message, true); }
};
window.cancelOrder = (tracking) => {
 modal('Отмена заказа', `
 <p class="subtitle">Заказ ${esc(tracking)}. Отмена администратором/поддержкой: курьер возвращает посылку, оплата за заказ клиенту не списывается, курьер получает компенсацию.</p>
 <label>Причина<textarea id="cancel-order-reason" rows="3" placeholder="Курьер отказался / что-то случилось с заказом"></textarea></label>
 <div class="form-actions"><button class="btn danger" onclick="submitCancelOrder('${esc(tracking)}')">Отменить заказ</button></div>`);
};
window.submitCancelOrder = async (tracking) => {
 const reason = $('#cancel-order-reason').value.trim();
 if (!reason) return toast('Укажите причину', true);
 try {
 const r = await api('/orders/' + encodeURIComponent(tracking) + '/cancel', { method: 'POST', body: { reason } });
 closeModal();
 toast(r.compensation ? `Заказ отменён, курьеру начислено ${fmt(r.compensation.amount)} ₽` : 'Заказ отменён');
 render();
 } catch (e) { toast(e.message, true); }
};
window.settleCod = async (id) => {
 try {
 await api('/cod/' + id + '/settle', { method: 'POST', body: {} });
 closeModal(); toast('Расчёт COD перечислен клиенту'); render();
 } catch (e) { toast(e.message, true); }
};

// ------------------------------------------------------------ new order --

// --------------------------------------------------------------- board --
// =====================================================================
// =====================================================================
// База курьеров: поиск, фильтры, транспорт
// =====================================================================
async function renderCourierBase() {
 const q = state.courierQ || '';
 const transport = state.courierTransport || '';
 const status = state.courierStatus || '';
 const online = state.courierOnline || '';
 const qs = new URLSearchParams();
 if (q) qs.set('q', q);
 if (transport) qs.set('transport', transport);
 if (status) qs.set('status', status);
 if (online) qs.set('online', online);
 const stats = await api('/couriers/stats?' + qs);
 const rows = stats.data || [];
 window._currentRows = rows;
 state.couriers = rows;
 const byMode = { FOOT: 0, BIKE: 0, AUTO: 0 };
 rows.forEach((r) => { byMode[r.transport_mode] = (byMode[r.transport_mode] || 0) + 1; });
 $('#content').innerHTML = head('База курьеров', 'Поиск, фильтры и способ передвижения курьера',
 '<button class="btn" onclick="exportCurrent()">Экспорт CSV</button>') + `
 <div class="kpi-row">
 <div class="kpi"><span>Курьеров на линии</span><b>${rows.filter((r) => r.is_online).length} / ${rows.length}</b></div>
 <div class="kpi"><span> Пешком</span><b>${byMode.FOOT || 0}</b></div>
 <div class="kpi"><span> Велосипед</span><b>${byMode.BIKE || 0}</b></div>
 <div class="kpi"><span> Автомобиль</span><b>${byMode.AUTO || 0}</b></div>
 </div>
 <div class="panel">
 <div class="toolbar">
 <input id="cq" placeholder="Поиск: ФИО, табельный номер, телефон" value="${esc(q)}">
 <select id="ctransport">
 <option value="">Транспорт: все</option>
 <option value="FOOT" ${transport === 'FOOT' ? 'selected' : ''}>Пешком</option>
 <option value="BIKE" ${transport === 'BIKE' ? 'selected' : ''}>Велосипед</option>
 <option value="AUTO" ${transport === 'AUTO' ? 'selected' : ''}>Автомобиль</option>
 </select>
 <select id="conline">
 <option value="">Линия: все</option>
 <option value="true" ${online === 'true' ? 'selected' : ''}>На линии</option>
 <option value="false" ${online === 'false' ? 'selected' : ''}>Оффлайн</option>
 </select>
 <select id="cstatus">
 <option value="">Статус: все</option>
 <option value="ACTIVE" ${status === 'ACTIVE' ? 'selected' : ''}>Активен</option>
 <option value="BLOCKED" ${status === 'BLOCKED' ? 'selected' : ''}>Заблокирован</option>
 </select>
 <button class="btn primary" onclick="applyCourierFilter()">Найти</button>
 <button class="btn" onclick="resetCourierFilter()">Сбросить</button>
 </div>
 <div style="overflow:auto"><table><thead><tr>
 <th>Курьер</th><th>Транспорт</th><th>Лимиты</th><th>Коэф.</th><th>Рейтинг</th><th>Баланс</th><th>Линия</th><th>Сегодня</th><th>Действия</th>
 </tr></thead><tbody>
 ${rows.map((r) => `<tr>
 <td><b>${esc(r.full_name)}</b><div class="muted mono">${esc(r.employee_no || '')} · ${esc(r.phone || '')}</div></td>
 <td><b>${r.transport_mode === 'AUTO' ? '' : r.transport_mode === 'BIKE' ? '' : ''} ${esc(r.transport_name)}</b></td>
 <td>до ${r.radius_km} км<div class="muted">${r.max_weight_kg} кг · ${esc(r.max_dimensions)}</div></td>
 <td>×${r.transport_coef}</td>
 <td> ${r.rating ? Number(r.rating).toFixed(2) : '—'}</td>
 <td>${fmt(r.balance)} ₽</td>
 <td>${r.status === 'BLOCKED' ? '<span class="tag err">заблокирован</span>' : r.is_online ? '<span class="tag ok">на линии</span>' : '<span class="tag">оффлайн</span>'}</td>
 <td>${r.delivered_today} · ${fmt(r.revenue_today)} ₽</td>
 <td><button class="btn small" onclick="editCourier(${r.courier_id})">Изменить</button></td>
 </tr>`).join('') || '<tr><td colspan="9" class="empty">Курьеры не найдены</td></tr>'}
 </tbody></table></div>
 </div>`;
}
window.applyCourierFilter = () => {
 state.courierQ = $('#cq').value.trim();
 state.courierTransport = $('#ctransport').value;
 state.courierStatus = $('#cstatus').value;
 state.courierOnline = $('#conline').value;
 render();
};
window.resetCourierFilter = () => {
 state.courierQ = ''; state.courierTransport = ''; state.courierStatus = ''; state.courierOnline = '';
 render();
};

window.editCourier = (id) => {
 const c = (state.couriers || []).find((x) => String(x.courier_id) === String(id));
 if (!c) return toast('Курьер не найден', true);
 modal('Курьер ' + c.full_name, `
 <div class="form-grid">
 <label>Способ доставки<select id="ec-transport">
 <option value="FOOT" ${c.transport_mode === 'FOOT' ? 'selected' : ''}>Пешком (до 2 км, 15 кг, ×1)</option>
 <option value="BIKE" ${c.transport_mode === 'BIKE' ? 'selected' : ''}>Велосипед (до 7 км, 30 кг, ×2)</option>
 <option value="AUTO" ${c.transport_mode === 'AUTO' ? 'selected' : ''}>Автомобиль (до 50 км, 200 кг, ×5)</option>
 </select></label>
 <label>Статус<select id="ec-status">
 <option value="ACTIVE" ${c.status === 'ACTIVE' ? 'selected' : ''}>Активен</option>
 <option value="BLOCKED" ${c.status === 'BLOCKED' ? 'selected' : ''}>Заблокирован</option>
 </select></label>
 <label>Комиссия, %<input id="ec-commission" type="number" step="1" min="0" max="50" value="${Math.round(Number(c.commission_rate || 0) * 100)}"></label>
 <label>Рейтинг<input id="ec-rating" type="number" step="0.01" min="1" max="5" value="${Number(c.rating || 4.98)}"></label>
 <label>Документы<select id="ec-doc">
 <option value="PASSED" ${c.doc_status === 'PASSED' ? 'selected' : ''}>Фотоконтроль пройден</option>
 <option value="PENDING" ${c.doc_status === 'PENDING' ? 'selected' : ''}>На проверке</option>
 <option value="REJECTED" ${c.doc_status === 'REJECTED' ? 'selected' : ''}>Отклонены</option>
 </select></label>
 </div>
 <div class="form-actions"><button class="btn primary" onclick="saveCourier(${c.courier_id})">Сохранить</button></div>`);
};

window.saveCourier = async (id) => {
 try {
 await api('/couriers/' + id, { method: 'PATCH', body: {
 status: $('#ec-status').value,
 transport_mode: $('#ec-transport').value,
 commission_rate: Number($('#ec-commission').value) / 100,
 rating: Number($('#ec-rating').value),
 doc_status: $('#ec-doc').value,
 } });
 closeModal(); toast('Данные курьера обновлены'); render();
 } catch (e) { toast(e.message, true); }
};

// =====================================================================
// Поддержка — чат вместо претензий
// =====================================================================
async function renderSupport() {
 const r = await api('/support/threads');
 const rows = r.data || [];
 const unread = rows.reduce((a, t) => a + Number(t.unread_staff || 0), 0);
 state.unreadSupport = unread;
 $('#content').innerHTML = head('Поддержка', 'Чат с клиентами и курьерами: отмены, вопросы по заказам',
 '<button class="btn" onclick="render()">Обновить</button>') + `
 <div class="support-layout">
 <div class="panel support-list">
 <h3>Обращения <span class="muted">(${rows.length})</span></h3>
 ${rows.length ? rows.map((t) => `<div class="support-item ${String(state.chatThread) === String(t.thread_id) ? 'active' : ''}" data-thread="${t.thread_id}">
 <div class="si-top"><b>${esc(t.subject)}</b>${t.unread_staff ? `<span class="nav-badge">${t.unread_staff}</span>` : ''}</div>
 <div class="muted small">${esc(t.client_name)}${t.order_no ? ' · ' + esc(t.order_no) : ''} · ${t.status === 'OPEN' ? 'открыт' : 'закрыт'}</div>
 <div class="small">${esc((t.last_message || '').slice(0, 80))}</div>
 </div>`).join('') : '<div class="empty">Обращений нет</div>'}
 </div>
 <div class="panel support-chat" id="support-chat"><div class="empty">Выберите обращение слева</div></div>
 </div>`;
 $$('.support-item').forEach((el) => el.onclick = () => openSupportChat(Number(el.dataset.thread)));
 if (state.chatThread) openSupportChat(state.chatThread);
}

async function openSupportChat(threadId) {
 state.chatThread = threadId;
 $$('.support-item').forEach((el) => el.classList.toggle('active', String(el.dataset.thread) === String(threadId)));
 const box = $('#support-chat');
 if (!box) {
 goSection('support');
 setTimeout(() => openSupportChat(threadId), 300);
 return;
 }
 try {
 const r = await api('/support/threads/' + threadId);
 const t = r.thread;
 box.innerHTML = `
 <div class="chat-head">
 <div><b>${esc(t.subject)}</b><div class="muted small">${esc(t.client_name)}${t.order_no ? ' · заказ ' + esc(t.order_no) : ''}</div></div>
 ${t.status === 'OPEN' ? `<button class="btn small danger" onclick="closeSupportThread(${t.thread_id})">Закрыть обращение</button>` : '<span class="tag">закрыто</span>'}
 </div>
 <div class="chat-window" id="chat-window">
 ${(r.messages || []).map((m) => `<div class="chat-msg ${m.sender_role === 'client' ? 'other' : 'mine'}">${esc(m.body)}<small>${esc(m.sender_name || m.sender_role)} · ${date(m.created_at)}</small></div>`).join('')}
 </div>
 ${t.status === 'OPEN' ? `<div class="chat-input">
 <input id="chat-text" placeholder="Ответить…">
 <button class="btn primary" onclick="sendSupportMessage(${t.thread_id})">Отправить</button>
 </div>` : ''}`;
 const win = $('#chat-window'); if (win) win.scrollTop = win.scrollHeight;
 const inp = $('#chat-text');
 if (inp) inp.onkeydown = (e) => { if (e.key === 'Enter') sendSupportMessage(t.thread_id); };
 } catch (e) { box.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
}
window.sendSupportMessage = async (threadId) => {
 const text = $('#chat-text').value.trim();
 if (!text) return;
 try {
 await api('/support/threads/' + threadId + '/messages', { method: 'POST', body: { body: text } });
 $('#chat-text').value = '';
 await openSupportChat(threadId);
 } catch (e) { toast(e.message, true); }
};
window.closeSupportThread = async (threadId) => {
 try { await api('/support/threads/' + threadId + '/close', { method: 'POST', body: {} }); toast('Обращение закрыто'); render(); }
 catch (e) { toast(e.message, true); }
};

// =====================================================================
// Тарифы и зоны: база, сезонные/погодные/рыночные коэффициенты, 8 зон
// =====================================================================
async function renderPricing() {
 const p = await api('/pricing');
 const s = p.settings || {};
 const cond = p.conditions || {};
 const canEdit = state.user.role === 'admin';
 const dis = canEdit ? '' : 'disabled';
 $('#content').innerHTML = head('Тарифы и зоны', 'База 1×, выходной +0.5, праздник +0.5, погода +1, спрос ±0.5; экспресс ×2') + `
 <div class="pricing-layout">
 <div class="panel">
 <h3>Надбавки</h3>
 <div class="form-grid">
 <label>Базовая цена, ₽<input id="p-base" type="number" step="1" value="${s.base_price ?? ''}" ${dis}></label>
 <label>Выходной, +<input id="p-weekend" type="number" step="0.1" value="${s.weekend_coef ?? ''}" ${dis}></label>
 <label>Праздник, +<input id="p-holiday" type="number" step="0.1" value="${s.holiday_coef ?? ''}" ${dis}></label>
 <label>Плохая погода, +<input id="p-weather" type="number" step="0.1" value="${s.bad_weather_coef ?? ''}" ${dis}></label>
 <label>Много заказов, мало курьеров, +<input id="p-high" type="number" step="0.1" value="${s.high_demand_coef ?? ''}" ${dis}></label>
 <label>Мало заказов, много курьеров, −<input id="p-low" type="number" step="0.1" value="${s.low_demand_coef ?? ''}" ${dis}></label>
 <label>Экспресс, ×<input id="p-express" type="number" step="0.1" value="${s.express_multiplier ?? ''}" ${dis}></label>
 <label>Погода сейчас<select id="p-badweather" ${dis}>
 <option value="false" ${!cond.bad_weather ? 'selected' : ''}>Хорошая</option>
 <option value="true" ${cond.bad_weather ? 'selected' : ''}>Плохая</option>
 </select></label>
 </div>
 <div class="form-actions"><button class="btn primary" onclick="savePricing()" ${canEdit ? '' : 'disabled'}>Сохранить</button></div>
 <h3 style="margin-top:18px">Транспорт курьера</h3>
 <p class="muted small" style="margin:0 0 6px">Снимок раздела для отчётных материалов:</p>
 <p style="text-align:center;margin:0 0 12px"><img src="courier_base.png" alt="База курьеров" style="max-width:100%;border:1px solid #ddd;border-radius:8px"></p>
 <table><thead><tr><th>Транспорт</th><th>Радиус</th><th>Вес</th><th>Габариты</th><th>Коэф.</th></tr></thead><tbody>
 <tr><td> Пешком</td><td>до 2 км</td><td>до 15 кг</td><td>—</td><td>×1</td></tr>
 <tr><td> Велосипед</td><td>до 7 км</td><td>до 30 кг</td><td>50×50×50 см</td><td>×2</td></tr>
 <tr><td> Автомобиль</td><td>до 50 км</td><td>до 200 кг</td><td>200×150×100 см</td><td>×5</td></tr>
 </tbody></table>
 <h3 style="margin-top:18px">Ближайшие праздники</h3>
 <div class="muted small">${(p.holidays || []).map((h) => `${date(h.holiday_date)} — ${esc(h.name)}`).join('<br>') || 'нет'}</div>
 </div>
 <div class="panel">
 <h3>Зоны Москвы (8 районов)</h3>
 <div class="zone-legend"><span>дешевле</span><span class="grad"></span><span>дороже</span></div>
 <div class="zone-grid">
 ${(p.zones || []).map((z) => {
 const coefs = (p.zones || []).map((x) => Number(x.coefficient));
 const mn = Math.min(...coefs), mx = Math.max(...coefs);
 const heat = mx > mn ? (Number(z.coefficient) - mn) / (mx - mn) : 0.5;
 const color = `hsl(${Math.round(55 - heat * 55)}, 92%, 58%)`;
 return `<div class="zone-card" style="background:${color}">
 <b>${esc(z.zone_name)}</b><small>${esc(z.zone_code)}</small>
 <div class="zc-coef">×${Number(z.coefficient).toFixed(1)}</div>
 <input type="number" step="0.1" min="0.5" max="5" value="${Number(z.coefficient).toFixed(2)}" data-zone="${z.zone_id}" ${dis} style="width:80px;margin-top:6px;padding:6px;border-radius:8px;border:0">
 </div>`;
 }).join('')}
 </div>
 <div class="muted small" style="margin-top:8px">Чем краснее зона — тем выше коэффициент (дороже и привлекательнее для курьера).</div>
 </div>
 </div>`;
}
window.savePricing = async () => {
 const num = (id) => Number($('#' + id).value);
 const zones = $$('[data-zone]').map((el) => ({ zone_id: Number(el.dataset.zone), coefficient: Number(el.value) }));
 try {
 await api('/pricing', { method: 'PUT', body: {
 base_price: num('p-base'), weekend_coef: num('p-weekend'), holiday_coef: num('p-holiday'),
 bad_weather_coef: num('p-weather'), high_demand_coef: num('p-high'), low_demand_coef: num('p-low'),
 express_multiplier: num('p-express'), bad_weather: $('#p-badweather').value === 'true', zones,
 } });
 toast('Тарифы сохранены'); render();
 } catch (e) { toast(e.message, true); }
};

// -------------------------------------------------------------- reports --
async function renderReports() {
 const [sla, ar, cour] = await Promise.all([api('/reports/sla'), api('/reports/ar'), api('/reports/couriers')]);
 const block = (title, cols, rows) => `<div class="panel"><h3>${title}</h3><div style="overflow:auto"><table><thead><tr>${cols.map((c) => `<th>${c[1]}</th>`).join('')}</tr></thead><tbody>
 ${rows.slice(0, 12).map((r) => `<tr>${cols.map((c) => `<td>${fmt(r[c[0]])}</td>`).join('')}</tr>`).join('') || '<tr><td colspan="6" class="empty">Нет данных</td></tr>'}</tbody></table></div></div>`;
 $('#content').innerHTML = head('Отчёты и аналитика', 'Управленческие и операционные отчёты, экспорт CSV') + `
 ${block('OTIF / соблюдение SLA', [['client_name', 'Клиент'], ['delivered_cnt', 'Доставлено'], ['on_time_cnt', 'В срок'], ['otif_pct', 'OTIF, %'], ['avg_hours', 'Среднее, ч'], ['overdue_cnt', 'Просрочено']], sla.data)}
 ${block('Доходы и собираемость', [['client_name', 'Клиент'], ['debt_amount', 'Долг'], ['debt_8_30', '8–30 дней'], ['debt_30_plus', '30+ дней'], ['overdue_invoices', 'Просрочено счетов']], ar.data)}
 ${block('Эффективность курьеров', [['courier_name', 'Курьер'], ['total_stops', 'Точек'], ['delivered', 'Доставлено'], ['success_pct', 'Успешность, %'], ['avg_hours', 'Среднее, ч'], ['load_kg', 'Загрузка, кг']], cour.data)}`;
}

// =====================================================================
// Личный кабинет клиента — одна кнопка «Отправить заказ»
// =====================================================================
const TARIFFS = {
 STANDARD: { name: 'Простой', desc: 'по очереди, дешевле' },
 EXPRESS: { name: 'Экспресс', desc: 'в 2 раза дороже, вперёд в очереди' },
};

// Иконка и текст статуса отправления для клиента
function clientStatusLabel(code) {
 return {
 NEW: ' Ищем курьера',
 ACCEPTED: ' Курьер назначен, едет к вам',
 PICKED_UP: ' Курьер забрал посылку, едет к получателю',
 IN_ROUTE: ' В пути к получателю',
 DELIVERED: ' Доставлено',
 CLOSED: ' Завершено',
 FAILED: ' Не удалось доставить',
 RETURN: '↩ Возврат отправителю',
 CANCELLED: ' Отменён',
 }[code] || code;
}
function isActive(code) { return !['DELIVERED','CLOSED','FAILED','RETURN','CANCELLED'].includes(code); }

let clientTrackMap = null;
let clientTrackMarker = null;
let clientTrackTimer = null;

function stopClientTrackTimer() {
 if (clientTrackTimer) { clearInterval(clientTrackTimer); clientTrackTimer = null; }
}

async function renderClient() {
 stopClientTrackTimer();
 const list = await api('/shipments?size=50&sort=shipment_id&dir=desc').catch(() => ({ data: [] }));
 const rows = list.data || [];

 // Разделить на активные и завершённые
 const active = rows.filter((s) => isActive(s.status_code));
 const done = rows.filter((s) => !isActive(s.status_code));

 $('#content').innerHTML = head('Мои заказы', 'Следите за посылкой в реальном времени',
 '<button class="btn primary big" onclick="openSendOrder()"> Отправить заказ</button>') +
 // ---- Активные заказы ----
 (active.length ? active.map((s) => clientOrderCard(s)).join('') :
 `<div class="client-hero">
 <div class="client-hero-title">Нет активных заказов</div>
 <div class="client-hero-sub">Создайте заказ — курьер заберёт посылку у вас и привезёт получателю прямо по адресу.</div>
 <button class="btn primary big" onclick="openSendOrder()">Отправить заказ</button>
 </div>`) +
 // ---- История ----
 (done.length ? `<details class="panel history-panel"><summary>История заказов (${done.length})</summary>
 <table><thead><tr><th>Трек-номер</th><th>Куда</th><th>Тариф</th><th>Сумма</th><th>Статус</th><th></th></tr></thead><tbody>
 ${done.map((s) => `<tr>
 <td class="mono">${esc(s.tracking_no)}</td>
 <td>${esc(addr(s.to_street, s.to_building))}</td>
 <td>${tag(s.service_level || 'STANDARD')}</td>
 <td>${fmt(s.delivery_cost)} ₽</td>
 <td><span class="muted">${esc(s.status_name || s.status_code)}</span></td>
 <td><button class="btn small" onclick="openClientSupport('${esc(s.tracking_no)}')">Поддержка</button></td>
 </tr>`).join('')}
 </tbody></table></details>` : '');

 // Запустить live-трекинг для всех активных заказов у которых уже есть курьер
 const inFlight = active.find((s) => ['ACCEPTED','PICKED_UP','IN_ROUTE'].includes(s.status_code) || !!s.courier_name);
 if (inFlight) {
 await initClientTrackMap(inFlight.tracking_no);
 clientTrackTimer = setInterval(() => refreshClientTrackMap(inFlight.tracking_no), 15000);
 }
}

function clientOrderCard(s) {
 const isCancelable = s.status_code === 'NEW';
 const stepIdx = TRACK_STEPS.findIndex(([k]) => k === s.status_code);
 const withCourier = ['ACCEPTED','PICKED_UP','IN_ROUTE'].includes(s.status_code) || !!s.courier_name;
 return `<div class="panel client-active-order">
 <div class="client-order-head">
 <span class="client-order-no mono">${esc(s.tracking_no)}</span>
 <span class="client-order-status">${esc(clientStatusLabel(s.status_code))}</span>
 ${isCancelable ? `<button class="btn small danger" onclick="cancelMyOrder('${esc(s.tracking_no)}')">Отменить</button>`
 : `<button class="btn small" onclick="openClientSupport('${esc(s.tracking_no)}')">Поддержка</button>`}
 </div>
 <div class="order-route">
 <div class="order-point"><span class="pin a">А</span><div><b>${esc(addr(s.from_street, s.from_building))}</b><small>отправляете вы</small></div></div>
 <div class="order-point"><span class="pin b">Б</span><div><b>${esc(addr(s.to_street, s.to_building))}</b><small>получатель</small></div></div>
 </div>
 <div class="track-steps compact">
 ${TRACK_STEPS.map(([k, label], i) => `<div class="track-step ${stepIdx > i ? 'done' : stepIdx === i ? 'current' : ''}">
 <span class="step-dot">${stepIdx > i ? '' : ''}</span><span class="step-label">${esc(label)}</span>
 </div>`).join('')}
 </div>
 ${withCourier ? `<div id="client-track-map-${esc(s.tracking_no)}" class="client-track-map"></div>
 <div id="client-track-eta-${esc(s.tracking_no)}" class="client-track-eta"></div>` : ''}
 <div class="client-order-meta">
 ${s.courier_name ? `<span>Курьер: <b>${esc(s.courier_name)}</b></span>` : ''}
 <span>${tag(s.service_level || 'STANDARD')}</span>
 <span>${fmt(s.delivery_cost)} ₽</span>
 </div>
 </div>`;
}

async function initClientTrackMap(tracking) {
 const data = await api('/tracking/' + encodeURIComponent(tracking)).catch(() => null);
 if (!data) return;
 updateClientTrackUI(tracking, data);
}

async function refreshClientTrackMap(tracking) {
 const data = await api('/tracking/' + encodeURIComponent(tracking)).catch(() => null);
 if (!data) return;
 if (!isActive(data.status_code)) { stopClientTrackTimer(); render(); return; }
 updateClientTrackUI(tracking, data);
}

function updateClientTrackUI(tracking, data) {
 const mapEl = document.getElementById('client-track-map-' + tracking);
 const etaEl = document.getElementById('client-track-eta-' + tracking);
 if (!mapEl) return;

 const gps = data.gps;
 const destLat = data.lat; // координаты точки доставки из tracking/:no
 const destLon = data.lon;
 const fromLat = data.from_lat;
 const fromLon = data.from_lon;

 // Инициализировать карту при первом показе
 if (!mapEl._leaflet_id) {
 const center = gps ? [Number(gps.lat), Number(gps.lon)]
 : destLat ? [Number(destLat), Number(destLon)]
 : [55.75, 37.61];
 const m = L.map(mapEl, { zoomControl: false, attributionControl: false }).setView(center, 14);
 L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(m);
 mapEl._lmap = m;
 mapEl._layers = L.layerGroup().addTo(m);
 }

 const m = mapEl._lmap;
 const lg = mapEl._layers;
 lg.clearLayers();

 const pts = [];
 if (fromLat) { const p = [Number(fromLat), Number(fromLon)]; pts.push(p); L.marker(p, { icon: pinIconClient('А','#111','#FCE000') }).addTo(lg).bindPopup('Точка А — отправитель'); }
 if (destLat) { const p = [Number(destLat), Number(destLon)]; pts.push(p); L.marker(p, { icon: pinIconClient('Б','#FCE000','#111') }).addTo(lg).bindPopup('Точка Б — получатель'); }
 if (gps?.lat) {
 const p = [Number(gps.lat), Number(gps.lon)]; pts.push(p);
 L.marker(p, { icon: courierIconClient() }).addTo(lg).bindPopup('Курьер');
 }
 if (pts.length > 1) m.fitBounds(L.latLngBounds(pts).pad(0.2));
 else if (pts.length) m.setView(pts[0], 15);
 setTimeout(() => m.invalidateSize(), 80);

 if (etaEl) {
 etaEl.innerHTML = data.eta_minutes
 ? ` Примерное время доставки: <b>${data.eta_minutes} мин</b>`
 : gps?.lat ? ' Курьер уже в пути'
 : ' Ожидаем данные о местоположении курьера…';
 }
}

function pinIconClient(letter, bg, fg) {
 return L.divIcon({ className: '', html: `<div style="background:${bg};color:${fg};width:28px;height:28px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;box-shadow:0 2px 6px rgba(0,0,0,.35)"><span style="transform:rotate(45deg)">${letter}</span></div>`, iconSize: [28, 28], iconAnchor: [14, 28] });
}
function courierIconClient() {
 return L.divIcon({ className: '', html: '<div style="background:#FCE000;width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:18px;box-shadow:0 2px 8px rgba(0,0,0,.4)"></div>', iconSize: [32, 32], iconAnchor: [16, 16] });
}

// ------------------------------------------------------------ геоподсказки --
// Адрес вводится текстом; под ним появляются подсказки с улицей и домом.
// Выбранная подсказка запоминает точные координаты — заказ уходит ровно на
// тот адрес, который клиент видел, а не на адрес из демо-данных.
const ADDR_FIELDS = { from: 's-from', to: 's-to' };

function addrState(side) {
 state.addr = state.addr || {};
 state.addr[side] = state.addr[side] || { timer: null, seq: 0, items: [] };
 return state.addr[side];
}
function addrBox(side) {
 return document.querySelector(`[data-addr-box="${side}"]`);
}
function setAddrCoords(side, lat, lon) {
 const latEl = $('#' + ADDR_FIELDS[side] + '-lat');
 const lonEl = $('#' + ADDR_FIELDS[side] + '-lon');
 if (latEl) latEl.value = lat == null ? '' : lat;
 if (lonEl) lonEl.value = lon == null ? '' : lon;
}
function clearAddrBox(side) {
 const box = addrBox(side);
 if (box) { box.innerHTML = ''; box.hidden = true; }
}
function addrHint(side, text, kind = '') {
 const box = addrBox(side);
 if (!box) return;
 box.hidden = false;
 box.innerHTML = `<div class="addr-hint ${kind}">${esc(text)}</div>`;
}
function renderAddrItems(side, items) {
 const box = addrBox(side);
 if (!box) return;
 const st = addrState(side);
 st.items = items;
 if (!items.length) { addrHint(side, 'Ничего не найдено — уточните улицу или дом', 'muted'); return; }
 box.hidden = false;
 box.innerHTML = items.map((x, i) => `<div class="addr-item" data-side="${side}" data-i="${i}">
 <b>${esc(x.street || x.display)}</b>${x.building ? `, ${esc(x.building)}` : ''}
 <small>${esc([x.city, x.district].filter((z) => z && z !== x.city).join(' · ') || x.city || '')}</small></div>`).join('');
 $$(`.addr-item[data-side="${side}"]`).forEach((el) => el.onclick = () => pickAddrItem(side, Number(el.dataset.i)));
}
function pickAddrItem(side, i) {
 const it = addrState(side).items[i];
 if (!it) return;
 const p = ADDR_FIELDS[side];
 if ($('#' + p + '-street')) $('#' + p + '-street').value = it.street || '';
 if ($('#' + p + '-building')) $('#' + p + '-building').value = it.building || '';
 setAddrCoords(side, it.lat, it.lon);
 addrHint(side, ` ${[it.street, it.building].filter(Boolean).join(', ')}${it.district ? ' · ' + it.district : ''}`, 'ok');
 previewClientPrice().catch(() => {});
}
function addrQuery(side) {
 const p = ADDR_FIELDS[side];
 const street = ($('#' + p + '-street')?.value || '').trim();
 const building = ($('#' + p + '-building')?.value || '').trim();
 const city = ($('#' + p + '-city')?.value || 'Москва').trim();
 // Город подставляется отдельным параметром: так «Твер» найдёт «Тверскую»,
 // а не ищется как часть строки «Москва, Твер».
 return { street, building, city, q: [street, building].filter(Boolean).join(' ') };
}

// Геопозиция клиента: адрес забора подставляется по кнопке «Моё местоположение».
function locateClient() {
 if (!navigator.geolocation) { toast('Браузер не поддерживает геолокацию', true); return; }
 const btn = $('#s-locate');
 if (btn) { btn.disabled = true; btn.textContent = 'Определяем адрес…'; }
 navigator.geolocation.getCurrentPosition(async (pos) => {
 const lat = pos.coords.latitude.toFixed(6);
 const lon = pos.coords.longitude.toFixed(6);
 try {
 const r = await api(`/geo/reverse?lat=${lat}&lon=${lon}`);
 const g = r.geo || {};
 if ($('#s-from-street') && g.street) $('#s-from-street').value = g.street;
 if ($('#s-from-building')) $('#s-from-building').value = g.building || '';
 setAddrCoords('from', g.lat ?? lat, g.lon ?? lon);
 addrHint('from', ` ${[g.street, g.building].filter(Boolean).join(', ') || 'Ваше местоположение'}${g.district ? ' · ' + g.district : ''}`, 'ok');
 previewClientPrice().catch(() => {});
 } catch (e) { toast('Не удалось определить адрес: ' + e.message, true); }
 if (btn) { btn.disabled = false; btn.textContent = ' Моё местоположение'; }
 }, (err) => {
 toast('Геолокация недоступна: ' + (err.message || 'доступ запрещён'), true);
 if (btn) { btn.disabled = false; btn.textContent = ' Моё местоположение'; }
 }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
}

// Пока клиент печатает, район и координаты уточняются по введённому адресу.
async function syncAddrPoint(side) {
 const { q, street } = addrQuery(side);
 if (!street) return;
 const st = addrState(side);
 try {
 const r = await api('/geo/suggest?q=' + encodeURIComponent(q));
 const first = (r.data || [])[0];
 if (first && first.lat != null) {
 if (!st.items.length) st.items = r.data;
 setAddrCoords(side, first.lat, first.lon);
 if (first.zone_name) addrHint(side, `Район: ${first.zone_name}`, 'muted');
 previewClientPrice().catch(() => {});
 }
 } catch { /* без интернета останется введённый текст */ }
}

function bindAddressInput(side) {
 const p = ADDR_FIELDS[side];
 const streetEl = $('#' + p + '-street');
 const buildEl = $('#' + p + '-building');
 const st = addrState(side);
 const schedule = () => {
 setAddrCoords(side, '', '');
 const { q, street } = addrQuery(side);
 clearTimeout(st.timer);
 if (street.length < 2) { clearAddrBox(side); return; }
 st.timer = setTimeout(async () => {
 const seq = ++st.seq;
 try {
 const r = await api('/geo/suggest?q=' + encodeURIComponent(q));
 if (seq !== st.seq) return;
 const items = (r.data || []).map((x) => ({ ...x }));
 st.items = items;
 if (!items.length) { addrHint(side, 'Адрес не найден — проверьте название улицы', 'muted'); return; }
 renderAddrItems(side, items);
 } catch { addrHint(side, 'Подсказки недоступны — адрес сохранится как введён', 'muted'); }
 }, 350);
 };
 if (streetEl) {
 streetEl.setAttribute('autocomplete', 'off');
 streetEl.oninput = schedule;
 streetEl.onchange = () => syncAddrPoint(side);
 streetEl.onkeydown = (e) => {
 if (e.key === 'Enter') {
 e.preventDefault();
 const first = addrState(side).items[0];
 if (first) pickAddrItem(side, 0); else syncAddrPoint(side);
 }
 };
 }
 if (buildEl) {
 buildEl.setAttribute('autocomplete', 'off');
 buildEl.oninput = schedule;
 buildEl.onchange = () => syncAddrPoint(side);
 }
}

window.openSendOrder = async () => {
 // Подсказки сразу показывают прошлые адреса клиента — они уже проверены.
 let addresses = [];
 try { addresses = (await api('/addresses?size=50')).data || []; } catch { addresses = []; }
 const v = (x) => esc(x == null ? '' : x);
 modal('Новый заказ', `
 <div class="send-steps">
 <div class="send-step"><b>1. Откуда забрать</b>
 <button type="button" class="btn small" id="s-locate" style="margin-bottom:10px" onclick="locateClient()"> Моё местоположение</button>
 <div class="form-grid">
 <label class="addr-wrap">Улица<input id="s-from-street" placeholder="начните вводить: Тверская" autocomplete="off">
 <div class="addr-drop" data-addr-box="from" hidden></div></label>
 <label>Дом<input id="s-from-building" placeholder="12" autocomplete="off"></label>
 <label>Телефон<input id="s-from-phone" value="${v(addresses[0]?.contact_phone)}" placeholder="+7..."></label>
 <label>Имя<input id="s-from-name" value="${v(addresses[0]?.contact_name)}" placeholder="Кто отдаёт"></label>
 </div>
 <input type="hidden" id="s-from-city" value="Москва">
 <input type="hidden" id="s-from-lat" value=""><input type="hidden" id="s-from-lon" value="">
 </div>
 <div class="send-step"><b>2. Куда привезти</b>
 <div class="form-grid">
 <label class="addr-wrap">Улица<input id="s-to-street" placeholder="начните вводить: Арбат" autocomplete="off">
 <div class="addr-drop" data-addr-box="to" hidden></div></label>
 <label>Дом<input id="s-to-building" placeholder="5" autocomplete="off"></label>
 <label>Телефон получателя<input id="s-to-phone" placeholder="+7..."></label>
 <label>Имя получателя<input id="s-to-name" placeholder="Имя"></label>
 </div>
 <input type="hidden" id="s-to-city" value="Москва">
 <input type="hidden" id="s-to-lat" value=""><input type="hidden" id="s-to-lon" value="">
 </div>
 <div class="send-step"><b>3. Габариты</b>
 <div class="form-grid">
 <label>Вес, кг<input id="s-weight" type="number" min="0.1" step="0.1" value="1"></label>
 <label>Длина, см<input id="s-length" type="number" min="1" value="30"></label>
 <label>Ширина, см<input id="s-width" type="number" min="1" value="20"></label>
 <label>Высота, см<input id="s-height" type="number" min="1" value="10"></label>
 </div>
 <div class="muted small">Лимиты: пешком до 15 кг, велосипед до 30 кг и 50×50×50 см, авто до 200 кг и 200×150×100 см.</div>
 </div>
 <div class="send-step"><b>4. Тариф</b>
 <div class="tariff-row">
 <label class="tariff-opt"><input type="radio" name="s-tariff" value="STANDARD" checked> <b>Простой</b><small>дешевле</small></label>
 <label class="tariff-opt"><input type="radio" name="s-tariff" value="EXPRESS"> <b>Экспресс</b><small>в 2 раза дороже, вперёд в очереди</small></label>
 </div>
 <div id="s-price" class="price-box">Стоимость рассчитается при отправке</div>
 <div id="s-zone" class="muted small"></div>
 </div>
 </div>
 <div id="s-error" class="error" hidden></div>
 <div class="form-actions"><button class="btn primary big block" id="s-send" onclick="sendOrder()">Отправить заказ</button></div>`);
 $$('input[name="s-tariff"]').forEach((r) => r.onchange = () => previewClientPrice());
 ['s-weight', 's-length', 's-width', 's-height'].forEach((id) => {
 const el = $('#' + id); if (el) el.onchange = () => previewClientPrice().catch(() => {});
 });
 bindAddressInput('from');
 bindAddressInput('to');
 // Клиент обычно отправляет посылку со своего адреса — подставляем его
 // сразу, но поле можно переписать вручную.
 const pick = addresses.find((a) => ['PICKUP', 'BOTH'].includes(a.address_type) && a.street);
 if (pick && $('#s-from-street') && !$('#s-from-street').value) {
 $('#s-from-street').value = pick.street;
 $('#s-from-building').value = pick.building || '';
 if (pick.lat != null) {
 setAddrCoords('from', pick.lat, pick.lon);
 addrHint('from', ` ${addr(pick.street, pick.building)}${pick.zone_name ? ' · ' + pick.zone_name : ''}`, 'ok');
 }
 }
 previewClientPrice().catch(() => {});
};

async function previewClientPrice() {
 const num = (id) => Number($('#' + id)?.value || 0);
 const tariff = $('input[name="s-tariff"]:checked')?.value || 'STANDARD';
 const box = $('#s-price');
 if (!box) return;
 try {
 const r = await api('/calc', { method: 'POST', body: {
 weight: num('s-weight') || 1, length: num('s-length') || null, width: num('s-width') || null,
 height: num('s-height') || null, service_level: tariff,
 lat: $('#' + 's-to-lat').value || null, lon: $('#s-to-lon').value || null,
 } });
 const base = tariff === 'EXPRESS' ? Number(r.total_amount) / 2 : Number(r.total_amount);
 const trName = { FOOT: 'пешком', BIKE: 'велосипед', AUTO: 'автомобиль' }[r.required_transport] || r.required_transport;
 const zoneEl = $('#s-zone');
 if (zoneEl) zoneEl.textContent = r.zone_name ? `${r.zone_name} · коэффициент ×${fmt(r.zone_coefficient)}` : '';
 box.innerHTML = `<b>${fmt(r.total_amount)} ₽</b> · ${TARIFFS[tariff].name} · доставка ${esc(trName)}`
 + (tariff === 'EXPRESS' ? `<div class="muted small">Простой тариф был бы ${fmt(base)} ₽</div>` : '');
 } catch { box.textContent = 'Стоимость рассчитается при отправке'; }
}

// Цены на превью пересчитываются при изменении габаритов и тарифа.
window.previewClientPrice = previewClientPrice;

window.sendOrder = async () => {
 const val = (id) => ($('#' + id)?.value || '').trim();
 const err = $('#s-error'); err.hidden = true;
 const from = { city: val('s-from-city'), street: val('s-from-street'), building: val('s-from-building'),
 contact_name: val('s-from-name'), contact_phone: val('s-from-phone'), lat: val('s-from-lat'), lon: val('s-from-lon') };
 const to = { city: val('s-to-city'), street: val('s-to-street'), building: val('s-to-building'),
 contact_name: val('s-to-name'), contact_phone: val('s-to-phone'), lat: val('s-to-lat'), lon: val('s-to-lon') };
 if (!from.street || !from.building || !to.street || !to.building) {
 err.textContent = 'Укажите улицу и дом — откуда забрать и куда привезти'; err.hidden = false; return;
 }
 const tariff = $('input[name="s-tariff"]:checked')?.value || 'STANDARD';
 const btn = $('#s-send'); btn.disabled = true;
 // Если клиент не выбирал подсказку, уточняем точку по введённому адресу,
 // чтобы район и маршрут курьера были верными.
 if (!from.lat) await syncAddrPoint('from');
 if (!to.lat) await syncAddrPoint('to');
 Object.assign(from, { lat: val('s-from-lat'), lon: val('s-from-lon') });
 Object.assign(to, { lat: val('s-to-lat'), lon: val('s-to-lon') });
 try {
 const r = await api('/orders', { method: 'POST', body: { source: 'CLIENT', items: [{
 weight: Number(val('s-weight')) || 1, length: Number(val('s-length')) || null,
 width: Number(val('s-width')) || null, height: Number(val('s-height')) || null,
 value: 0, cod: 0, service_level: tariff, services: [], pickup: from, delivery: to,
 }] } });
 const sh = r.shipment || {};
 closeModal();
 modal('Заказ отправлен', `
 <div class="order-sent">
 <div class="order-sent-title">${esc(r.order_no || 'Заказ')} · ${fmt(r.total_amount)} ₽</div>
 <div class="order-route">
 <div class="order-point"><span class="pin a">А</span><div><b>${esc(addr(sh.from_street, sh.from_building))}</b><small>забрать посылку</small></div></div>
 <div class="order-point"><span class="pin b">Б</span><div><b>${esc(addr(sh.to_street, sh.to_building))}</b><small>доставить получателю</small></div></div>
 </div>
 <div class="muted small">Район: ${esc(sh.zone_name || '—')} · тариф ${esc(TARIFFS[sh.service_level]?.name || 'Простой')}. Курьеру отправлено предложение — он приедет к точке А.</div>
 </div>
 <div class="form-actions"><button class="btn primary block" onclick="closeModal();render()">Готово</button></div>`);
 render();
 } catch (e) { err.textContent = e.message; err.hidden = false; }
 finally { if (btn) btn.disabled = false; }
};

// Публичное отслеживание: без входа в систему, по трек-номеру и телефону получателя.
const TRACK_STEPS = [
 ['NEW', ' Ищем курьера'],
 ['ACCEPTED', ' Курьер назначен'],
 ['PICKED_UP', ' Курьер забрал посылку'],
 ['IN_ROUTE', ' В пути к получателю'],
 ['DELIVERED', ' Доставлено'],
];
window.trackOrder = async () => {
 const no = ($('#track-q')?.value || '').trim().toUpperCase();
 const phone = ($('#track-phone')?.value || '').trim();
 const box = $('#track-result');
 if (!box) return;
 if (!no) { box.innerHTML = '<div class="error">Введите трек-номер</div>'; return; }
 box.innerHTML = '<div class="muted">Ищем заказ…</div>';
 try {
 const r = await fetch('/api/v1/tracking/public/' + encodeURIComponent(no) + (phone ? '?phone=' + encodeURIComponent(phone) : ''));
 const data = await r.json();
 if (!r.ok) throw new Error(data.message || 'Заказ не найден');
 const idx = TRACK_STEPS.findIndex(([k]) => k === data.status_code);
 box.innerHTML = `<div class="track-card">
 <div class="track-head"><b>${esc(data.tracking_no)}</b> ${tag(data.status_name || data.status_code)}</div>
 <div class="order-route">
 <div class="order-point"><span class="pin a">А</span><div><b>${esc(addr(data.from_street, data.from_building))}</b><small>отправитель</small></div></div>
 <div class="order-point"><span class="pin b">Б</span><div><b>${esc(addr(data.street, data.building))}</b><small>получатель</small></div></div>
 </div>
 <div class="track-steps">${TRACK_STEPS.map(([k, label], i) => `<div class="track-step ${idx >= i ? 'done' : ''}"><span>${idx >= i ? '' : i + 1}</span>${esc(label)}${k === data.status_code && data.updated_at ? `<small>${date(data.updated_at)}</small>` : ''}</div>`).join('')}</div>
 ${data.courier_name ? `<div class="muted small">Курьер: ${esc(data.courier_name)}</div>` : ''}
 </div>`;
 } catch (e) { box.innerHTML = `<div class="error">${esc(e.message)}</div>`; }
};

window.cancelMyOrder = async (tracking) => {
 if (!confirm('Отменить заказ? Отменить можно только до того, как его взял курьер.')) return;
 try {
 await api('/orders/' + encodeURIComponent(tracking) + '/cancel', { method: 'POST', body: { reason: 'Отменён клиентом до отправки курьером' } });
 toast('Заказ отменён'); render();
 } catch (e) { toast(e.message, true); }
};

window.openClientSupport = (tracking) => {
 modal('Поддержка', `
 <p class="subtitle">Отмена заказа после передачи курьеру оформляется через поддержку: курьер вернёт посылку, оплата за заказ не списывается.</p>
 <label>Заказ<input id="sup-track" value="${esc(tracking || '')}"></label>
 <label>Тема<input id="sup-subject" value="Вопрос по заказу"></label>
 <label>Сообщение<textarea id="sup-body" rows="4" placeholder="Опишите проблему"></textarea></label>
 <div id="sup-error" class="error" hidden></div>
 <div class="form-actions"><button class="btn primary" onclick="submitClientSupport()">Отправить в поддержку</button></div>`);
};
window.submitClientSupport = async () => {
 const err = $('#sup-error'); err.hidden = true;
 try {
 const r = await api('/support/threads', { method: 'POST', body: {
 subject: $('#sup-subject').value.trim() || 'Обращение в поддержку',
 order_no: $('#sup-track').value.trim() || null,
 message: $('#sup-body').value.trim(),
 } });
 closeModal(); toast('Обращение отправлено в поддержку');
 openSupportChat(r.thread_id);
 } catch (e) { err.textContent = e.message; err.hidden = false; }
};

// --------------------------------------------------------- admin: users --
function roleOptions(selected) {
 const roles = [['admin', 'Администратор БД'], ['operator', 'Оператор'], ['dispatcher', 'Диспетчер-логист'], ['courier', 'Курьер'], ['client', 'Клиент']];
 return roles.map(([c, n]) => `<option value="${c}" ${c === selected ? 'selected' : ''}>${n}</option>`).join('');
}
window.openUserCreate = () => modal('Новый пользователь', `
 <div class="form-grid">
 <label>Логин<input id="u-login" placeholder="ivanov" autocomplete="off"></label>
 <label>ФИО<input id="u-name" placeholder="Иванов Иван Иванович"></label>
 <label>Роль<select id="u-role">${roleOptions('operator')}</select></label>
 <label>Временный пароль<input id="u-pass" type="text" placeholder="не менее 8 символов, буквы и цифры"></label>
 <label>E-mail<input id="u-email" type="email"></label>
 <label>Телефон<input id="u-phone" placeholder="+7..."></label>
 <label>ID курьера (для роли «Курьер»)<input id="u-courier" type="number" min="1"></label>
 <label>ID клиента (для роли «Клиент»)<input id="u-client" type="number" min="1"></label>
 </div>
 <div id="u-error" class="error" hidden></div>
 <div class="form-actions"><button class="btn primary" onclick="submitUserCreate()">Создать</button></div>`);
window.submitUserCreate = async () => {
 const err = $('#u-error'); err.hidden = true;
 try {
 await api('/admin/users', { method: 'POST', body: {
 login: $('#u-login').value.trim(), full_name: $('#u-name').value.trim(),
 role_code: $('#u-role').value, password: $('#u-pass').value,
 email: $('#u-email').value.trim() || null, phone: $('#u-phone').value.trim() || null,
 courier_id: $('#u-courier').value ? Number($('#u-courier').value) : null,
 client_id: $('#u-client').value ? Number($('#u-client').value) : null,
 } });
 closeModal(); toast('Пользователь создан'); render();
 } catch (e) { err.textContent = e.message; err.hidden = false; }
};
window.openUserEdit = async (id) => {
 const list = await api('/admin/users');
 const u = list.data.find((x) => String(x.user_id) === String(id));
 if (!u) return toast('Пользователь не найден', true);
 modal('Пользователь ' + u.login, `
 <div class="form-grid">
 <label>Логин<input value="${esc(u.login)}" disabled></label>
 <label>ФИО<input id="eu-name" value="${esc(u.full_name)}"></label>
 <label>Роль<select id="eu-role">${roleOptions(u.role_code)}</select></label>
 <label>E-mail<input id="eu-email" value="${esc(u.email || '')}"></label>
 <label>Телефон<input id="eu-phone" value="${esc(u.phone || '')}"></label>
 <label>ID курьера<input id="eu-courier" type="number" value="${u.courier_id || ''}"></label>
 <label>ID клиента<input id="eu-client" type="number" value="${u.client_id || ''}"></label>
 <label><input type="checkbox" id="eu-active" ${u.is_active ? 'checked' : ''}> Учётная запись активна</label>
 </div>
 <div class="subtitle" style="margin-top:10px">Последний вход: ${date(u.last_login_at)} · активных сессий: ${u.active_sessions}${u.locked_until ? ' · заблокирована до ' + date(u.locked_until) : ''}</div>
 <div id="eu-error" class="error" hidden></div>
 <div class="form-actions">
 <button class="btn primary" onclick="submitUserEdit(${u.user_id})">Сохранить</button>
 <button class="btn" onclick="resetUserPassword(${u.user_id})">Сбросить пароль</button>
 ${u.locked_until ? `<button class="btn" onclick="unlockUser(${u.user_id})">Разблокировать</button>` : ''}
 <button class="btn" onclick="revokeUserSessions(${u.user_id})">Завершить сессии</button>
 </div>`);
};
window.submitUserEdit = async (id) => {
 const err = $('#eu-error'); err.hidden = true;
 try {
 await api('/admin/users/' + id, { method: 'PUT', body: {
 full_name: $('#eu-name').value.trim(), role_code: $('#eu-role').value,
 email: $('#eu-email').value.trim() || null, phone: $('#eu-phone').value.trim() || null,
 courier_id: $('#eu-courier').value ? Number($('#eu-courier').value) : null,
 client_id: $('#eu-client').value ? Number($('#eu-client').value) : null,
 is_active: $('#eu-active').checked,
 } });
 closeModal(); toast('Пользователь обновлён'); render();
 } catch (e) { err.textContent = e.message; err.hidden = false; }
};
window.resetUserPassword = async (id) => {
 const pwd = prompt('Новый временный пароль (не менее 8 символов, буквы и цифры):');
 if (!pwd) return;
 try {
 await api('/admin/users/' + id + '/reset-password', { method: 'POST', body: { new_password: pwd } });
 toast('Пароль сброшен, все сессии пользователя завершены. Пользователь сменит пароль при входе.');
 closeModal(); render();
 } catch (e) { toast(e.message, true); }
};
window.unlockUser = async (id) => {
 try { await api('/admin/users/' + id + '/unlock', { method: 'POST', body: {} }); toast('Учётная запись разблокирована'); closeModal(); render(); }
 catch (e) { toast(e.message, true); }
};
window.revokeUserSessions = async (id) => {
 try {
 const r = await api('/admin/sessions');
 const mine = (r.data || []).filter((s) => String(s.user_id) === String(id) && !s.revoked_at);
 for (const s of mine) await api('/admin/sessions/' + s.session_id + '/revoke', { method: 'POST', body: {} });
 toast(`Завершено сессий: ${mine.length}`);
 closeModal(); render();
 } catch (e) { toast(e.message, true); }
};

// -------------------------------------------------------- admin: roles ---
async function renderAccess() {
 const [roles, perms] = await Promise.all([api('/admin/roles'), api('/admin/permissions')]);
 state._roles = roles.data || [];
 state._perms = perms.data || [];
 const active = state._roleTab || state._roles[0]?.role_code || 'admin';
 state._roleTab = active;
 const role = state._roles.find((r) => r.role_code === active);
 const resources = [...new Set(state._perms.map((p) => p.resource))].sort();
 const actions = [...new Set(state._perms.map((p) => p.action))].sort();
 const has = (res, act) => state._perms.find((p) => p.resource === res && p.action === act);
 $('#content').innerHTML = head('Роли и права', 'Матрица «Роль × Объект × Действие» — хранится в БД, проверяется сервером',
 `<button class="btn" onclick="exportCurrent()">Экспорт CSV</button>`) + `
 <div class="panel"><div class="toolbar">
 ${state._roles.map((r) => `<button class="btn small ${r.role_code === active ? 'primary' : ''}" onclick="selectRole('${r.role_code}')">${esc(r.role_name)} <span class="muted">(${r.permissions_count})</span></button>`).join('')}
 </div>
 <p class="subtitle">Роль: <b>${esc(role?.role_name || '')}</b> · пользователей: ${role?.users_count || 0}. Отметьте права и сохраните — изменения сразу действуют на API.</p>
 <div style="overflow:auto"><table><thead><tr><th>Объект</th>${actions.map((a) => `<th>${esc(a)}</th>`).join('')}</tr></thead><tbody>
 ${resources.map((res) => `<tr><td class="mono">${esc(res)}</td>${actions.map((a) => {
 const p = has(res, a);
 if (!p) return '<td class="muted">—</td>';
 return `<td><input type="checkbox" data-perm="${p.permission_id}" ${p.roles.includes(active) ? 'checked' : ''}></td>`;
 }).join('')}</tr>`).join('')}
 </tbody></table></div>
 <div class="form-actions"><button class="btn primary" onclick="saveRolePermissions(${role?.role_id})">Сохранить матрицу роли</button></div></div>`;
 window._currentRows = state._perms.map((p) => ({ resource: p.resource, action: p.action, roles: (p.roles || []).join(', ') }));
}
window.selectRole = (code) => { state._roleTab = code; render(); };
window.saveRolePermissions = async (roleId) => {
 const ids = $('[data-perm]').filter((c) => c.checked).map((c) => Number(c.dataset.perm));
 try {
 await api('/admin/roles/' + roleId + '/permissions', { method: 'PUT', body: { permission_ids: ids } });
 toast('Матрица прав сохранена'); render();
 } catch (e) { toast(e.message, true); }
};

// ----------------------------------------------------- admin: security ---
async function renderSecurity() {
 const [sessions, users] = await Promise.all([api('/admin/sessions'), api('/admin/users')]);
 const rows = sessions.data || [];
 const blocked = (users.data || []).filter((u) => u.locked_until || !u.is_active);
 const active = rows.filter((s) => !s.revoked_at && new Date(s.expires_at) > new Date());
 $('#content').innerHTML = head('Сессии и блокировки', 'Активные токены, отзыв сессий, заблокированные учётные записи') + `
 <div class="cards">
 <div class="kpi"><span>Активных сессий</span><b>${active.length}</b></div>
 <div class="kpi"><span>Заблокировано учётных записей</span><b>${blocked.length}</b></div>
 <div class="kpi"><span>Всего пользователей</span><b>${(users.data || []).length}</b></div>
 </div>
 <div class="panel"><h3>Активные сессии</h3><div style="overflow:auto"><table><thead><tr><th>Пользователь</th><th>IP</th><th>Начало</th><th>Истекает</th><th>Устройство</th><th></th></tr></thead><tbody>
 ${active.map((s) => `<tr><td>${esc(s.full_name)} <span class="muted">(${esc(s.login)})</span></td><td class="mono">${esc(s.ip_address || '—')}</td><td>${date(s.created_at)}</td><td>${date(s.expires_at)}</td><td class="muted">${esc((s.user_agent || '').slice(0, 60))}</td>
 <td><button class="btn small danger" onclick="revokeSession(${s.session_id})">Завершить</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">Активных сессий нет</td></tr>'}
 </tbody></table></div></div>
 <div class="panel"><h3>Заблокированные и отключённые</h3><div style="overflow:auto"><table><thead><tr><th>Логин</th><th>ФИО</th><th>Роль</th><th>Попыток</th><th>Блокировка до</th><th>Активна</th><th></th></tr></thead><tbody>
 ${blocked.map((u) => `<tr><td class="mono">${esc(u.login)}</td><td>${esc(u.full_name)}</td><td>${esc(u.role_name)}</td><td>${u.failed_attempts}</td><td>${date(u.locked_until)}</td><td>${u.is_active ? 'да' : 'нет'}</td>
 <td>${u.locked_until ? `<button class="btn small" onclick="unlockUser(${u.user_id})">Разблокировать</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">Нет заблокированных записей</td></tr>'}
 </tbody></table></div></div>
 <div class="panel"><h3>История сессий (последние 300)</h3><div style="overflow:auto"><table><thead><tr><th>Пользователь</th><th>IP</th><th>Начало</th><th>Завершена</th><th>Причина</th></tr></thead><tbody>
 ${rows.slice(0, 40).map((s) => `<tr><td>${esc(s.login)}</td><td class="mono">${esc(s.ip_address || '—')}</td><td>${date(s.created_at)}</td><td>${date(s.revoked_at)}</td><td>${esc(s.revoke_reason || '')}</td></tr>`).join('')}
 </tbody></table></div></div>`;
}
window.revokeSession = async (id) => {
 try { await api('/admin/sessions/' + id + '/revoke', { method: 'POST', body: {} }); toast('Сессия завершена'); render(); }
 catch (e) { toast(e.message, true); }
};

// ------------------------------------------------------ admin: backups ---
async function renderBackups() {
 const [list, ov, status] = await Promise.all([
 api('/admin/backups'), api('/admin/db/overview').catch(() => null),
 api('/admin/backups/restore/status').catch(() => null),
 ]);
 const rows = list.data || [];
 const metrics = ov ? { counts: { tables: ov.objects?.tables ?? '—', sessions: ov.objects?.sessions ?? '—',
 audit: ov.live?.audit_rows ?? '—', archive: ov.archive?.audit_rows ?? '—',
 gps: ov.live?.gps_rows ?? '—' } } : null;
 state._backups = rows;
 $('#content').innerHTML = head('Резервные копии и восстановление', 'Полные копии PostgreSQL: создание, проверка и восстановление базы из копии',
 `<button class="btn" onclick="checkAllBackups()">Проверить копии</button>
 <button class="btn primary" onclick="createBackup()">＋ Создать копию</button>`) + `
 <div id="restore-box">${restoreBoxHtml(status)}</div>
 <div class="cards">
 <div class="kpi"><span>Копий в журнале</span><b>${rows.length}</b></div>
 <div class="kpi"><span>Последняя</span><b style="font-size:14px">${rows[0] ? date(rows[0].created_at) : '—'}</b></div>
 <div class="kpi"><span>Объём копий</span><b>${(rows.reduce((a, b) => a + Number(b.file_size || 0), 0) / 1048576).toFixed(1)} МБ</b></div>
 <div class="kpi"><span>Каталог</span><b style="font-size:12px;word-break:break-all">${esc(list.dir || '')}</b></div>
 </div>
 ${metrics ? `<div class="panel"><h3>Объекты базы</h3><div class="form-grid">
 <div><b>Таблиц</b><div>${metrics.counts.tables}</div></div>
 <div><b>Активных соединений</b><div>${metrics.counts.sessions}</div></div>
 <div><b>Строк журнала аудита</b><div>${metrics.counts.audit}</div></div>
 <div><b>Строк в архиве аудита</b><div>${metrics.counts.archive}</div></div>
 <div><b>GPS-точек</b><div>${metrics.counts.gps}</div></div>
 </div></div>` : ''}
 <div class="panel"><h3>Резервные копии</h3><div style="overflow:auto"><table><thead><tr><th>Файл</th><th>Размер</th><th>Создана</th><th>Автор</th><th>Статус</th><th>Действия</th></tr></thead><tbody>
 ${rows.map((b) => `<tr><td class="mono">${esc(b.file_name)}</td><td>${b.file_size ? (b.file_size / 1048576).toFixed(2) + ' МБ' : '—'}</td><td>${date(b.created_at)}</td><td>${esc(b.created_by || '—')}</td><td>${tag(b.status)}</td>
 <td class="row-actions"><button class="btn small js-check" data-id="${b.backup_id}" data-file="${esc(b.file_name)}">Проверить</button>
 <button class="btn small danger js-restore" data-id="${b.backup_id}" data-file="${esc(b.file_name)}">Восстановить</button></td></tr>`).join('') || '<tr><td colspan="6" class="empty">Копий пока нет — создайте первую</td></tr>'}
 </tbody></table></div>
 <p class="subtitle" style="margin-top:10px">Восстановление заменяет текущие данные содержимым копии. Перед восстановлением автоматически создаётся страховочная копия текущей базы, а копия-источник проверяется на целостность.</p></div>
 ${ov?.tables?.length ? `<div class="panel"><h3>Крупные таблицы</h3><div style="overflow:auto"><table><thead><tr><th>Таблица</th><th>Строк</th><th>Мёртвых</th><th>Доля мёртвых</th><th>Размер</th><th>Последний ANALYZE</th></tr></thead><tbody>
 ${ov.tables.map((t) => `<tr><td class="mono">${esc(t.schema_name)}.${esc(t.table_name)}</td><td>${Number(t.live_rows || 0).toLocaleString('ru-RU')}</td><td>${Number(t.dead_rows || 0).toLocaleString('ru-RU')}</td><td>${t.dead_pct == null ? '—' : fmt(t.dead_pct) + ' %'}</td><td>${esc(t.size || '—')}</td><td>${date(t.last_analyze)}</td></tr>`).join('')}
 </tbody></table></div></div>` : ''}`;
 $$('.js-check').forEach((btn) => { btn.onclick = () => checkBackup(Number(btn.dataset.id), btn.dataset.file); });
 $$('.js-restore').forEach((btn) => { btn.onclick = () => restoreBackup(Number(btn.dataset.id), btn.dataset.file); });
 if (status && status.running) startRestorePolling();
}

function restoreBoxHtml(status) {
 if (!status) return '';
 if (status.running) {
 return `<div class="panel restore-panel running">
 <h3>Восстановление базы выполняется…</h3>
 <p class="subtitle">Копия: <b>${esc(status.file_name || '')}</b> · начато ${date(status.started_at)}. Не закрывайте страницу.</p>
 <pre class="restore-log" id="restore-log">${esc(status.log || '')}</pre>
 <div class="progress"><span></span></div>
 </div>`;
 }
 const r = status.result;
 if (!r) return '';
 if (r.ok) {
 return `<div class="panel restore-panel ok">
 <h3> База восстановлена из копии</h3>
 <p class="subtitle">Копия: <b>${esc(status.file_name || '')}</b> · завершено ${date(r.finished_at)} · ${r.seconds} с</p>
 <div class="kv">
 <div><span>Таблиц в базе</span><b>${r.tables}</b></div>
 <div><span>Активных пользователей</span><b>${r.users}</b></div>
 <div><span>Функций и процедур</span><b>${r.functions}</b></div>
 <div><span>Страховочная копия до отката</span><b class="mono">${esc(r.safety || '—')}</b></div>
 </div>
 <details><summary>Журнал восстановления</summary><pre class="restore-log">${esc(status.log || '')}</pre></details>
 </div>`;
 }
 return `<div class="panel restore-panel fail">
 <h3> Восстановление не выполнено</h3>
 <p class="subtitle">${esc(r.error || 'Ошибка восстановления')}</p>
 <details open><summary>Журнал</summary><pre class="restore-log">${esc(status.log || '')}</pre></details>
 </div>`;
}

let restoreTimer = null;
function startRestorePolling() {
 clearInterval(restoreTimer);
 restoreTimer = setInterval(async () => {
 try {
 const st = await api('/admin/backups/restore/status', { token: state.restoreToken || undefined });
 const box = $('#restore-box');
 if (box) box.innerHTML = restoreBoxHtml(st);
 const logEl = $('#restore-log');
 if (logEl) logEl.scrollTop = logEl.scrollHeight;
 if (!st.running) {
 clearInterval(restoreTimer);
 if (st.result?.ok) {
 // Все сессии после отката удалены — просим администратора войти заново.
 state._loggingOut = true;
 state.restoreToken = null;
 state.restoreDone = { file: st.file_name, result: st.result };
 localStorage.removeItem('skh_token');
 state.token = null;
 modal('База восстановлена из копии', `
 <p>Копия <b class="mono">${esc(st.file_name || '')}</b> применена за ${st.result.seconds} с.
 Таблиц: ${st.result.tables}, пользователей: ${st.result.users}, заказов: ${st.result.orders ?? '—'}.</p>
 <p class="subtitle">Страховочная копия прежнего состояния: <span class="mono">${esc(st.result.safety || '—')}</span></p>
 <p>Все сессии завершены — войдите в систему заново.</p>
 <div class="form-actions"><button class="btn primary" onclick="closeModal();logout()">Войти заново</button></div>`);
 } else if (st.result) toast('Восстановление не выполнено: ' + (st.result.error || ''), true);
 }
 } catch (e) { /* сервер перезапускается — продолжаем опрос */ }
 }, 1500);
}

window.createBackup = async () => {
 toast('Создаём резервную копию…');
 try {
 const r = await api('/admin/backups', { method: 'POST', body: {} });
 toast('Копия создана: ' + r.file_name); render();
 } catch (e) { toast(e.message, true); }
};

window.checkBackup = async (id, fileName) => {
 toast('Проверяем копию…');
 try {
 const r = await api('/admin/backups/' + id + '/verify', { method: 'POST', body: {} });
 if (r.ok) {
 modal('Копия проверена', `<p>Файл <b class="mono">${esc(fileName)}</b> читается: объектов в архиве — <b>${r.objects}</b>, размер ${(Number(r.size || 0) / 1048576).toFixed(2)} МБ.</p>
 <p class="subtitle">Копию можно использовать для восстановления базы.</p>
 <div class="form-actions"><button class="btn primary" onclick="closeModal()">Закрыть</button></div>`);
 } else {
 modal('Копия повреждена', `<p class="error">${esc(r.error || 'Файл не читается')}</p>
 <div class="form-actions"><button class="btn" onclick="closeModal()">Закрыть</button></div>`);
 }
 } catch (e) { toast(e.message, true); }
};

window.checkAllBackups = async () => {
 const rows = state._backups || [];
 if (!rows.length) return toast('Копий пока нет', true);
 toast('Проверяем все копии…');
 const results = [];
 for (const b of rows.slice(0, 20)) {
 try { results.push({ ...(await api('/admin/backups/' + b.backup_id + '/verify', { method: 'POST', body: {} })), file: b.file_name }); }
 catch (e) { results.push({ file: b.file_name, ok: false, error: e.message }); }
 }
 const bad = results.filter((r) => !r.ok).length;
 modal('Проверка резервных копий', `<p>Проверено копий: <b>${results.length}</b>. Исправных: <b>${results.length - bad}</b>, повреждённых: <b>${bad}</b>.</p>
 <div style="overflow:auto"><table><thead><tr><th>Файл</th><th>Результат</th></tr></thead><tbody>
 ${results.map((r) => `<tr><td class="mono">${esc(r.file)}</td><td>${r.ok ? `<span class="tag ok">читается · ${r.objects} объектов</span>` : `<span class="tag err">${esc(r.error || 'ошибка')}</span>`}</td></tr>`).join('')}
 </tbody></table></div>
 <div class="form-actions"><button class="btn primary" onclick="closeModal()">Закрыть</button></div>`);
};

window.restoreBackup = async (id, fileName) => {
 const b = (state._backups || []).find((x) => Number(x.backup_id) === Number(id));
 modal('Восстановление базы из копии', `
 <p>База будет заменена содержимым копии <b class="mono">${esc(fileName)}</b>${b ? ` от ${date(b.created_at)}` : ''}.</p>
 <div class="warn-box">
 <b>Что произойдёт:</b>
 <ul>
 <li>сначала автоматически создаётся <b>страховочная копия</b> текущей базы — откат можно будет вернуть;</li>
 <li>копия-источник проверяется на целостность;</li>
 <li>все данные, появившиеся <b>после</b> этой копии (заказы, сообщения, сессии), будут потеряны;</li>
 <li>пользователи должны будут войти заново.</li>
 </ul>
 </div>
 <label>Для подтверждения введите имя файла копии
 <input id="restore-confirm" placeholder="${esc(fileName)}" autocomplete="off"></label>
 <div id="restore-error" class="error" hidden></div>
 <div class="form-actions">
 <button class="btn primary danger" id="restore-go" onclick="confirmRestore(${id}, '${esc(fileName)}')">Восстановить базу</button>
 <button class="btn" onclick="closeModal()">Отмена</button>
 </div>`);
 setTimeout(() => $('#restore-confirm')?.focus(), 50);
};

window.confirmRestore = async (id, fileName) => {
 const err = $('#restore-error');
 err.hidden = true;
 const typed = ($('#restore-confirm')?.value || '').trim();
 if (typed !== fileName) { err.textContent = 'Имя файла не совпадает — скопируйте его из подсказки'; err.hidden = false; return; }
 const btn = $('#restore-go');
 btn.disabled = true;
 try {
 const r = await api('/admin/backups/' + id + '/restore', { method: 'POST', body: { confirm: typed } });
 state.restoreToken = r.token || null;
 closeModal();
 toast('Восстановление запущено…');
 const box = $('#restore-box');
 if (box) box.innerHTML = restoreBoxHtml({ running: true, file_name: fileName, started_at: new Date().toISOString(), log: 'Восстановление запущено…\n' });
 startRestorePolling();
 } catch (e) {
 btn.disabled = false;
 err.textContent = e.message; err.hidden = false;
 }
};

// -------------------------------------------------------------- hotkeys --
window.showHelp = () => modal('Горячие клавиши', `<div class="muted" style="line-height:2.1">
 <kbd>Ctrl+K</kbd> — поиск и команды<br><kbd>?</kbd> — эта справка<br>
 <kbd>Ctrl+N</kbd> — новый заказ (клиент)<br><kbd>/</kbd> — фокус в поиск
</div>`);
function commandPalette() {
 const items = Object.entries(SECTIONS).filter(([, s]) => s.roles.includes(state.user.role));
 modal('Командная строка', `<input id="cmd-q" placeholder="Введите название раздела…" autofocus>
 <div id="cmd-list" style="margin-top:10px">${items.map(([k, s]) => `<div class="nav-item" data-go="${k}" style="color:var(--text)"><span class="ico">${s.icon}</span><span>${esc(s.title)}</span></div>`).join('')}</div>`);
 const filter = () => $$('[data-go]').forEach((el) => el.hidden = !el.textContent.toLowerCase().includes($$('#cmd-q').value.toLowerCase()));
 $('#cmd-q').oninput = filter;
 $$('[data-go]').forEach((el) => el.onclick = () => { closeModal(); goSection(el.dataset.go); });
}
document.addEventListener('keydown', (e) => {
 if (e.key === 'Escape') { closeModal(); return; }
 const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
 if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); commandPalette(); return; }
 if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n' && !typing && state.user?.role === 'client') { e.preventDefault(); openSendOrder(); return; }
 if (typing) return;
 if (e.key === '?') { showHelp(); return; }
 if (e.key === '/' ) { e.preventDefault(); $('#q')?.focus(); return; }
});

// ================================================ КОНТУР АДМИНИСТРАТОРА БД ===
// Первая страница администратора БД — состояние базы: вердикт «в норме / тревога»,
// нагрузка, соединения, кеш, объём и список активных предупреждений.
function gauge(score, status) {
 const pct = Math.max(0, Math.min(100, Number(score) || 0));
 const color = status === 'ALERT' ? '#E11D1D' : status === 'WARN' ? '#F59E0B' : '#1FAF62';
 return `<div class="gauge" style="--pct:${pct};--color:${color}">
 <div class="gauge-center"><b>${pct}</b><span>из 100</span></div></div>`;
}
function sparkline(values, color) {
 const v = (values || []).map((x) => Number(x) || 0);
 if (!v.length) return '<div class="empty">Нет истории — снимки появятся при следующем автоматическом опросе.</div>';
 const max = Math.max(...v, 1);
 const w = 100 / v.length;
 const pts = v.map((x, i) => `${(i * w).toFixed(2)},${(100 - x / max * 92).toFixed(2)}`).join(' ');
 return `<svg viewBox="0 0 100 100" preserveAspectRatio="none" class="sparkline" style="color:${color}">
 <polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>`;
}
const TASK_NAMES = { ARCHIVE: 'Архивация', ANALYZE: 'ANALYZE', VACUUM: 'VACUUM', REINDEX: 'REINDEX', SIMULATE_LOAD: 'Симуляция нагрузки' };

async function renderDbOverview() {
 const ov = await api('/admin/db/overview');
 const h = ov.health || {};
 const server = ov.server || {};
 const alerts = h.alerts || [];
 const hist = ov.history || [];
 const statusText = { OK: 'База в норме', WARN: 'Требует внимания', ALERT: 'Авария: серверу плохо' }[h.status] || '—';
 const connPct = h.connections_max ? Math.round(h.connections_used / h.connections_max * 100) : 0;
 const backupAge = ov.backups ? Number(ov.backups.age_hours) : null;
 const backupState = backupAge == null ? 'backup-none' : backupAge > 72 ? 'backup-old' : backupAge > 24 ? 'backup-warn' : 'backup-ok';
 const backupText = backupAge == null ? 'Резервных копий нет — создайте первую'
 : backupAge < 1 ? 'Резервная копия создана менее часа назад'
 : backupAge > 24 ? `Последняя копия ${Math.round(backupAge / 24)} дн. назад — пора сделать новую`
 : `Последняя копия ${Math.round(backupAge)} ч назад`;
 $('#content').innerHTML = head('Состояние базы данных', 'Мониторинг PostgreSQL: нагрузка, объём, кеш, сохранность и архивация · обновляется каждые 30 с',
 '<button class="btn" onclick="render()">↻ Обновить</button>') + `
 <div class="db-status ${String(h.status || '').toLowerCase()}">
 <div>${gauge(h.score, h.status)}</div>
 <div class="db-status-text">
 <div class="db-status-title">${esc(statusText)}</div>
 <div class="db-status-sub">Снимок ${date(h.captured_at)} · вердикт сформирован по соединениям, CPU, кешу, мёртвым строкам и долгим запросам</div>
 ${alerts.length ? `<div class="db-alerts">${alerts.map((a) => `<div class="db-alert ${a.level === 'ALERT' ? 'alert' : 'warn'}">${a.level === 'ALERT' ? '' : ''} ${esc(a.message)}</div>`).join('')}</div>`
 : '<div class="db-alerts"><div class="db-alert ok"> Активных тревог нет</div></div>'}
 </div>
 </div>
 <div class="cards">
 <div class="kpi"><span>Объём базы</span><b>${fmt(h.db_size_mb)} МБ</b></div>
 <div class="kpi"><span>Соединения</span><b>${h.connections_used} / ${h.connections_max}</b><small>${connPct} % от лимита</small></div>
 <div class="kpi"><span>Кеш попаданий</span><b>${fmt(h.cache_hit_pct)} %</b></div>
 <div class="kpi"><span>Транзакций в секунду</span><b>${fmt(h.xact_commit_per_sec)}</b></div>
 <div class="kpi"><span>Мёртвые строки</span><b>${fmt(h.dead_ratio_pct)} %</b></div>
 <div class="kpi"><span>Самый долгий запрос</span><b>${fmt(h.longest_query_sec)} с</b></div>
 </div>
 <div class="panel"><h3>Нагрузка во времени</h3>
 <div class="spark-grid">
 <div><span>Индекс здоровья</span>${sparkline(hist.map((x) => x.score), '#1FAF62')}</div>
 <div><span>Соединения</span>${sparkline(hist.map((x) => x.connections_used), '#1D4ED8')}</div>
 <div><span>Кеш, %</span>${sparkline(hist.map((x) => x.cache_hit_pct), '#7C3AED')}</div>
 <div><span>Транзакций/с</span>${sparkline(hist.map((x) => x.xact_commit_per_sec), '#D97706')}</div>
 </div>
 <div class="muted small">Точка на графике — автоматический снимок состояния (раз в минуту).</div>
 </div>
 <div class="grid-2">
 <div class="panel"><h3>Сервер приложения</h3>
 <div class="kv">
 <div><span>CPU</span><b>${server.cpu_pct == null ? '—' : fmt(server.cpu_pct) + ' %'}</b></div>
 <div><span>Загрузка load average</span><b>${server.load1 == null ? '—' : fmt(server.load1)} / ${server.load5 == null ? '—' : fmt(server.load5)}</b></div>
 <div><span>Ядер процессора</span><b>${server.cpu_count ?? '—'}</b></div>
 <div><span>Память</span><b>${fmt(ov.ram_used_pct)} % занято из ${server.ram_total_mb} МБ</b></div>
 <div><span>Uptime сервера</span><b>${server.uptime_h ?? '—'} ч</b></div>
 <div><span>Версия PostgreSQL</span><b>${esc(ov.objects?.version || '—')}</b></div>
 </div>
 </div>
 <div class="panel"><h3>Сохранность и объём</h3>
 <div class="kv">
 <div class="${backupState}"><span>Резервная копия</span><b>${esc(backupText)}</b></div>
 <div><span>Таблиц / представлений</span><b>${ov.objects?.tables ?? '—'} / ${ov.objects?.views ?? '—'}</b></div>
 <div><span>Индексов / триггеров</span><b>${ov.objects?.indexes ?? '—'} / ${ov.objects?.triggers ?? '—'}</b></div>
 <div><span>Журнал аудита</span><b>${Number(ov.live?.audit_rows || 0).toLocaleString('ru-RU')} строк · ${esc(ov.live?.audit_size || '—')}</b></div>
 <div><span>GPS-точки</span><b>${Number(ov.live?.gps_rows || 0).toLocaleString('ru-RU')} строк · ${esc(ov.live?.gps_size || '—')}</b></div>
 <div><span>В архиве</span><b>${(Number(ov.archive?.audit_rows || 0) + Number(ov.archive?.gps_rows || 0) + Number(ov.archive?.journal_rows || 0)).toLocaleString('ru-RU')} строк · ${date(ov.archive?.last_archived_at)}</b></div>
 </div>
 <div class="form-actions"><button class="btn primary" onclick="goSection('dbArchive')">Перейти к архивации</button></div>
 </div>
 </div>
 <div class="panel"><h3>Последние операции обслуживания</h3><div style="overflow:auto"><table><thead><tr><th>Время</th><th>Операция</th><th>Статус</th><th>Итог</th><th>Длительность</th><th>Автор</th></tr></thead><tbody>
 ${(ov.maintenance || []).map((m) => `<tr><td>${date(m.run_at)}</td><td>${esc(TASK_NAMES[m.task] || m.task)}</td><td>${tag(m.status)}</td>
 <td class="muted small">${m.task === 'ARCHIVE' ? `аудит ${m.details?.audit ?? 0}, GPS ${m.details?.gps ?? 0}, журнал ${m.details?.journal ?? 0}` : ''}</td>
 <td>${m.duration_ms == null ? '—' : m.duration_ms + ' мс'}</td><td>${esc(m.started_by || '—')}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">Операций обслуживания ещё не было</td></tr>'}
 </tbody></table></div></div>`;
 stopDbTimer();
 state.dbTimer = setInterval(() => {
 if (state.section === 'db' && document.getElementById('modal').hidden) render();
 }, 30000);
}
function stopDbTimer() { if (state.dbTimer) { clearInterval(state.dbTimer); state.dbTimer = null; } }

const ARCHIVE_DEFAULTS = { audit_days: 730, gps_days: 90, journal_days: 730 };
function loadArchiveCfg() {
 return { ...ARCHIVE_DEFAULTS, ...JSON.parse(localStorage.getItem('skh_archive_cfg') || '{}') };
}
function saveArchiveCfg(cfg) { localStorage.setItem('skh_archive_cfg', JSON.stringify(cfg)); }

async function renderDbArchive() {
 const ov = await api('/admin/db/overview');
 const cfg = loadArchiveCfg();
 const live = ov.live || {};
 const ar = ov.archive || {};
 $('#content').innerHTML = head('Архивация и обслуживание', 'Перенос старых записей в архив, снижение нагрузки и обслуживание таблиц',
 '<button class="btn primary" onclick="runArchive(false)">▶ Выполнить архивацию</button>') + `
 <div class="panel" style="background: linear-gradient(135deg, #FEF3C7 0%, #FDE68A 100%); border-left: 4px solid #F59E0B;">
 <h3> Демонстрация эффекта архивации</h3>
 <p class="subtitle">Для демонстрации работы архивации можно вставить старые записи (3 года назад), а затем архивировать их и увидеть снижение нагрузки.</p>
 <div class="form-actions">
 <button class="btn" onclick="simulateLoad()">Симулировать нагрузку (50k аудита, 100k GPS, 20k журнала)</button>
 </div>
 <div class="muted small">Добавит записи с датой 3 года назад — они сразу попадут под условие архивации (>730 дней).</div>
 </div>
 <div class="panel"><h3>Что будет заархивировано</h3>
 <p class="subtitle">Журнал аудита и журнал изменений быстро растут и нагружают базу. Старые записи переносятся в схему <b>archive</b>: они остаются доступными для проверки, но не участвуют в рабочих запросах. GPS-точки нужны только на время смены и разбора спорных ситуаций.</p>
 <div class="form-grid">
 <label>Журнал аудита старше, дней<input id="ar-audit" type="number" min="30" max="3650" value="${cfg.audit_days}"></label>
 <label>GPS-точки старше, дней<input id="ar-gps" type="number" min="7" max="730" value="${cfg.gps_days}"></label>
 <label>Журнал изменений старше, дней<input id="ar-journal" type="number" min="30" max="3650" value="${cfg.journal_days}"></label>
 </div>
 <div class="form-actions">
 <button class="btn" onclick="runArchive(true)">Предпросмотр (сколько записей)</button>
 <button class="btn primary" onclick="runArchive(false)">Архивировать сейчас</button>
 </div>
 <div class="muted small">Минимум: аудит и журнал изменений — 30 дней, GPS — 7 дней. После архивации выполняется ANALYZE.</div>
 </div>
 <div class="cards">
 <div class="kpi"><span>Журнал аудита в работе</span><b>${Number(live.audit_rows || 0).toLocaleString('ru-RU')}</b><small>${esc(live.audit_size || '')}</small></div>
 <div class="kpi"><span>GPS-точки в работе</span><b>${Number(live.gps_rows || 0).toLocaleString('ru-RU')}</b><small>${esc(live.gps_size || '')}</small></div>
 <div class="kpi"><span>Журнал изменений в работе</span><b>${Number(live.journal_rows || 0).toLocaleString('ru-RU')}</b><small>${esc(live.journal_size || '')}</small></div>
 <div class="kpi"><span>В архиве всего</span><b>${(Number(ar.audit_rows || 0) + Number(ar.gps_rows || 0) + Number(ar.journal_rows || 0)).toLocaleString('ru-RU')}</b><small>последняя ${date(ar.last_archived_at)}</small></div>
 </div>
 <div class="grid-2">
 <div class="panel"><h3>Архив</h3><div class="kv">
 <div><span>Журнал аудита</span><b>${Number(ar.audit_rows || 0).toLocaleString('ru-RU')} записей</b></div>
 <div><span>GPS-точки</span><b>${Number(ar.gps_rows || 0).toLocaleString('ru-RU')} записей</b></div>
 <div><span>Журнал изменений</span><b>${Number(ar.journal_rows || 0).toLocaleString('ru-RU')} записей</b></div>
 <div><span>Последняя архивация</span><b>${date(ar.last_archived_at)}</b></div>
 </div></div>
 <div class="panel"><h3>Обслуживание таблиц</h3>
 <p class="subtitle">ANALYZE обновляет статистику планировщика, VACUUM освобождает место от удалённых строк. Запускайте после большой архивации.</p>
 <div class="form-actions">
 <button class="btn" onclick="runMaintenance('ANALYZE')">ANALYZE</button>
 <button class="btn" onclick="runMaintenance('VACUUM')">VACUUM</button>
 </div>
 </div>
 </div>
 <div class="panel"><h3>Крупные таблицы</h3><div style="overflow:auto"><table><thead><tr><th>Таблица</th><th>Строк</th><th>Мёртвых</th><th>Доля мёртвых</th><th>Размер</th><th>Последний ANALYZE</th></tr></thead><tbody>
 ${(ov.tables || []).map((t) => `<tr><td class="mono">${esc(t.schema_name)}.${esc(t.table_name)}</td><td>${Number(t.live_rows || 0).toLocaleString('ru-RU')}</td><td>${Number(t.dead_rows || 0).toLocaleString('ru-RU')}</td><td>${t.dead_pct == null ? '—' : fmt(t.dead_pct) + ' %'}</td><td>${esc(t.size || '—')}</td><td>${date(t.last_analyze)}</td></tr>`).join('')}
 </tbody></table></div></div>
 <div class="panel"><h3>История обслуживания</h3><div style="overflow:auto"><table><thead><tr><th>Время</th><th>Операция</th><th>Статус</th><th>Итог</th><th>Длительность</th><th>Автор</th></tr></thead><tbody>
 ${(ov.maintenance || []).map((m) => `<tr><td>${date(m.run_at)}</td><td>${esc(TASK_NAMES[m.task] || m.task)}</td><td>${tag(m.status)}</td>
 <td class="muted small">${m.task === 'ARCHIVE' ? `аудит ${m.details?.audit ?? 0}, GPS ${m.details?.gps ?? 0}, журнал ${m.details?.journal ?? 0}` : m.task === 'SIMULATE_LOAD' ? `аудит +${m.details?.inserted_audit ?? 0}, GPS +${m.details?.inserted_gps ?? 0}, журнал +${m.details?.inserted_journal ?? 0}` : ''}</td>
 <td>${m.duration_ms == null ? '—' : m.duration_ms + ' мс'}</td><td>${esc(m.started_by || '—')}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">Операций обслуживания ещё не было</td></tr>'}
 </tbody></table></div></div>`;
}

window.runArchive = async (dry) => {
 const cfg = {
 audit_days: Number($('#ar-audit').value) || ARCHIVE_DEFAULTS.audit_days,
 gps_days: Number($('#ar-gps').value) || ARCHIVE_DEFAULTS.gps_days,
 journal_days: Number($('#ar-journal').value) || ARCHIVE_DEFAULTS.journal_days,
 };
 saveArchiveCfg(cfg);
 if (dry) {
 try {
 const r = await api('/admin/db/archive', { method: 'POST', body: { ...cfg, dry_run: true } });
 return modal('Предпросмотр архивации', `<p>Будет перенесено в архив:</p>
 <div class="kv">
 <div><span>Журнал аудита</span><b>${Number(r.audit).toLocaleString('ru-RU')} записей</b></div>
 <div><span>GPS-точки</span><b>${Number(r.gps).toLocaleString('ru-RU')} записей</b></div>
 <div><span>Журнал изменений</span><b>${Number(r.journal).toLocaleString('ru-RU')} записей</b></div>
 </div>
 <div class="form-actions"><button class="btn primary" onclick="closeModal();runArchive(false)">Архивировать</button>
 <button class="btn" onclick="closeModal()">Отмена</button></div>`);
 } catch (e) { toast(e.message, true); return; }
 }
 if (!confirm('Перенести старые записи в архив? Данные останутся доступны в схеме archive.')) return;
 toast('Архивация выполняется…');
 try {
 const r = await api('/admin/db/archive', { method: 'POST', body: cfg });
 toast(`Архивация завершена: аудит ${r.archived_audit}, GPS ${r.archived_gps}, журнал ${r.archived_journal}`);
 render();
 } catch (e) { toast(e.message, true); }
};

window.runMaintenance = async (task) => {
 if (task === 'VACUUM' && !confirm('Запустить VACUUM? Нагрузка на диск может кратко вырасти.')) return;
 toast(task + ' выполняется…');
 try {
 const r = await api('/admin/db/maintenance', { method: 'POST', body: { task } });
 toast(`${task} завершён за ${r.duration_ms} мс`);
 render();
 } catch (e) { toast(e.message, true); }
};

window.simulateLoad = async () => {
 if (!confirm('Вставить 50 000 записей аудита, 100 000 GPS-точек и 20 000 журнала изменений (дата: 3 года назад)?\n\nЭто демонстрационная функция для показа эффекта архивации.')) return;
 const before = await api('/admin/db/overview');
 const beforeAudit = Number(before.live?.audit_rows || 0);
 const beforeGps = Number(before.live?.gps_rows || 0);
 const beforeJournal = Number(before.live?.journal_rows || 0);
 toast('Генерация записей…');
 try {
 const r = await api('/admin/db/simulate-load', { method: 'POST', body: {} });
 const after = await api('/admin/db/overview');
 const afterAudit = Number(after.live?.audit_rows || 0);
 const afterGps = Number(after.live?.gps_rows || 0);
 const afterJournal = Number(after.live?.journal_rows || 0);
 const auditGrowth = afterAudit - beforeAudit;
 const gpsGrowth = afterGps - beforeGps;
 const journalGrowth = afterJournal - beforeJournal;
 modal('Нагрузка добавлена', `
 <p>Старые записи вставлены за ${r.duration_ms} мс:</p>
 <div class="kv">
 <div><span>Журнал аудита</span><b>+${auditGrowth.toLocaleString('ru-RU')} записей</b><small>было ${beforeAudit.toLocaleString('ru-RU')} → стало ${afterAudit.toLocaleString('ru-RU')}</small></div>
 <div><span>GPS-точки</span><b>+${gpsGrowth.toLocaleString('ru-RU')} записей</b><small>было ${beforeGps.toLocaleString('ru-RU')} → стало ${afterGps.toLocaleString('ru-RU')}</small></div>
 <div><span>Журнал изменений</span><b>+${journalGrowth.toLocaleString('ru-RU')} записей</b><small>было ${beforeJournal.toLocaleString('ru-RU')} → стало ${afterJournal.toLocaleString('ru-RU')}</small></div>
 </div>
 <div class="panel" style="background: #FEF3C7; margin-top: 16px; padding: 12px; border-left: 4px solid #F59E0B;">
 <p style="margin: 0"><b>Теперь архивируйте:</b> все вставленные записи старше 730 дней (3 года) — они попадут под условие архивации.</p>
 </div>
 <div class="form-actions"><button class="btn primary" onclick="closeModal();render()">Готово</button></div>
 `);
 } catch (e) { toast(e.message, true); }
};

// ------------------------------------------------------------------ init --
$('#login-form').addEventListener('submit', login);
$('#logout').onclick = logout;
$('#cmd-trigger').onclick = commandPalette;
$('#help-btn').onclick = showHelp;
$('#notify-btn').onclick = showNotifications;
$('#modal-close').onclick = closeModal;
$('#modal').onclick = (e) => { if (e.target.id === 'modal') closeModal(); };
$('#menu-btn').onclick = () => $('#sidebar').classList.toggle('open');
// sidebar нужен id
$('#shell').querySelector('.sidebar').id = 'sidebar';
boot();
