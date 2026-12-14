// ---------------------------------------------------------------------------
//  Courier Pro API (в стиле Яндекс Про): линия, доход, этапы заказа,
//  диспетчерская доска, KPI, автодополнение адресов.
//  Подключается из server/index.js через registerCourierPro(app, deps).
// ---------------------------------------------------------------------------
'use strict';

module.exports = function registerCourierPro(app, deps) {
  const { auth, allow, tx, audit, wrap, num, courierOwnsShipment, courierOwnsRoute,
    closeRouteIfDone, offerNearestCourier, offerWaitingToCourier, haversineKm,
    forbidden, offerTtlSeconds } = deps;
  const ttlSeconds = Math.max(5, Math.min(600, Number(offerTtlSeconds || 20)));
  const TRANSPORT_RANK = { FOOT: 1, BIKE: 2, AUTO: 3 };
  const TRANSPORT_RADIUS = { FOOT: 2, BIKE: 7, AUTO: 50 };
  const COMPLETION_RADIUS_KM = 0.1;
  const normTransport = (v) => {
    const m = String(v || '').toUpperCase();
    return ['FOOT', 'BIKE', 'AUTO'].includes(m) ? m : 'FOOT';
  };

  app.get('/api/v1/offers/incoming', auth, allow('courier'), wrap(async (req, res) => {
    const courierId = req.user.role === 'courier' ? req.user.courier_id : num(req.query.courier_id);
    if (!courierId) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите курьера' });
    await tx(req, (c) => c.query('SELECT sp_expire_offers()'));
    const rows = await tx(req, (c) => c.query(`SELECT o.offer_id, o.courier_id, o.status, o.distance_km,
            o.created_at, o.expires_at,
            GREATEST(0, EXTRACT(EPOCH FROM (o.expires_at - now()))::int) AS seconds_left,
            s.tracking_no, s.weight_kg, s.delivery_cost, s.cod_amount, s.courier_type,
            s.service_level, s.length_cm, s.width_cm, s.height_cm,
            o2.order_no, o2.comment, cl.name AS client_name,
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
       WHERE o.status='OFFERED' AND o.courier_id=$1 AND o.expires_at > now()
       ORDER BY o.created_at DESC`, [courierId]).then((r) => r.rows));
    res.json({ data: rows });
  }));

  // ---------------- helper: открытая смена + онлайн-статус ----------------
  async function courierState(c, courierId) {
    const r = await c.query(`SELECT c.courier_id, c.full_name, c.phone, c.status, c.is_online,
             c.online_since, c.rating, c.doc_status, c.commission_rate, c.balance, c.transport_mode,
             (SELECT shift_id FROM courier_shifts s WHERE s.courier_id = c.courier_id
                AND s.status = 'OPEN' ORDER BY started_at DESC LIMIT 1) AS shift_id,
             (SELECT started_at FROM courier_shifts s WHERE s.courier_id = c.courier_id
                AND s.status = 'OPEN' ORDER BY started_at DESC LIMIT 1) AS shift_started
        FROM couriers c WHERE c.courier_id = $1`, [courierId]);
    const row = r.rows[0];
    if (!row) throw Object.assign(new Error('Курьер не найден'), { code: 'P0002' });
    const gps = await c.query(`SELECT lat::float8 AS lat, lon::float8 AS lon, recorded_at
        FROM gps_points WHERE courier_id = $1 ORDER BY recorded_at DESC LIMIT 1`, [courierId]);
    const stats = await c.query(`SELECT
          count(*) FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED')
            AND (s.delivered_at IS NULL OR s.delivered_at >= current_date))::int AS delivered,
          coalesce(sum(s.delivery_cost) FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED')
            AND (s.delivered_at IS NULL OR s.delivered_at >= current_date)), 0) AS gross,
          coalesce(sum(round(s.delivery_cost * (1 - $2::numeric), 2))
                   FILTER (WHERE s.status_code IN ('DELIVERED','CLOSED')
                     AND (s.delivered_at IS NULL OR s.delivered_at >= current_date)), 0) AS net
        FROM shipments s
        JOIN route_stops rs ON rs.shipment_id = s.shipment_id
        JOIN routes r ON r.route_id = rs.route_id
       WHERE r.courier_id = $1`, [courierId, row.commission_rate]);
    const comp = await c.query(`SELECT coalesce(sum(amount),0) AS amount
        FROM courier_compensations
       WHERE courier_id=$1 AND created_at >= current_date`, [courierId]);
    const active = await c.query(`SELECT rs.stop_id, s.shipment_id, s.tracking_no, s.status_code,
            rs.stop_status, s.delivery_cost, s.service_level, s.courier_type,
            s.arrived_pickup_at, s.picked_up_at, s.arrived_dropoff_at,
            ap.street AS pickup_street, ap.building AS pickup_building,
            ap.latitude::float8 AS pickup_lat, ap.longitude::float8 AS pickup_lon,
            da.street AS delivery_street, da.building AS delivery_building,
            da.latitude::float8 AS delivery_lat, da.longitude::float8 AS delivery_lon
        FROM route_stops rs JOIN shipments s USING (shipment_id)
        JOIN routes r USING (route_id)
        LEFT JOIN shipment_addresses sa ON sa.shipment_id=s.shipment_id AND sa.address_role='PICKUP'
        LEFT JOIN addresses ap ON ap.address_id=sa.address_id
        LEFT JOIN shipment_addresses sd ON sd.shipment_id=s.shipment_id AND sd.address_role='DELIVERY'
        LEFT JOIN addresses da ON da.address_id=sd.address_id
       WHERE r.courier_id = $1 AND rs.stop_status IN ('PLANNED','ARRIVED')
         AND s.status_code NOT IN ('DELIVERED','CLOSED','FAILED','RETURN')
       ORDER BY rs.sequence_no`, [courierId]);
    const zones = await c.query(`SELECT zone_id, zone_code, zone_name, coefficient,
            min_lat::float8 min_lat, max_lat::float8 max_lat,
            min_lon::float8 min_lon, max_lon::float8 max_lon,
            center_lat::float8 center_lat, center_lon::float8 center_lon
        FROM delivery_zones WHERE active AND min_lat IS NOT NULL ORDER BY zone_code`);
    const coefs = zones.rows.map((z) => Number(z.coefficient));
    const min = coefs.length ? Math.min(...coefs) : 1;
    const max = coefs.length ? Math.max(...coefs) : 1;
    const transport = normTransport(row.transport_mode);
    return {
      courier: {
        courier_id: Number(row.courier_id), full_name: row.full_name, phone: row.phone,
        status: row.status, is_online: row.is_online, online_since: row.online_since,
        rating: row.rating == null ? null : Number(row.rating),
        doc_status: row.doc_status,
        commission_rate: Number(row.commission_rate || 0),
        balance: Number(row.balance || 0),
        transport_mode: transport,
        transport_radius_km: TRANSPORT_RADIUS[transport],
        transport_rank: TRANSPORT_RANK[transport],
        shift_id: row.shift_id ? Number(row.shift_id) : null,
        shift_started: row.shift_started,
      },
      position: gps.rows[0] || null,
      today: {
        delivered: Number(stats.rows[0]?.delivered || 0),
        gross: Number(stats.rows[0]?.gross || 0) + Number(comp.rows[0]?.amount || 0),
        net: Number(stats.rows[0]?.net || 0) + Number(comp.rows[0]?.amount || 0),
        compensation: Number(comp.rows[0]?.amount || 0),
      },
      zones: zones.rows.map((z) => {
        const coef = Number(z.coefficient);
        const heat = max > min ? (coef - min) / (max - min) : 0.5;
        return { ...z, coefficient: coef, heat: Math.round(heat * 100) / 100,
          color: `hsl(${Math.round(55 - heat * 55)}, 92%, 58%)` };
      }),
      active: active.rows.map((x) => ({
        stop_id: Number(x.stop_id), shipment_id: Number(x.shipment_id),
        tracking_no: x.tracking_no, status_code: x.status_code,
        stop_status: x.stop_status, delivery_cost: Number(x.delivery_cost || 0),
        service_level: x.service_level, courier_type: x.courier_type,
        arrived_pickup_at: x.arrived_pickup_at, picked_up_at: x.picked_up_at,
        arrived_dropoff_at: x.arrived_dropoff_at,
        pickup_street: x.pickup_street, pickup_building: x.pickup_building,
        pickup_lat: x.pickup_lat, pickup_lon: x.pickup_lon,
        delivery_street: x.delivery_street, delivery_building: x.delivery_building,
        delivery_lat: x.delivery_lat, delivery_lon: x.delivery_lon,
      })),
    };
  }

  // ------------------------------------------------------ courier: line ----
  app.post('/api/v1/couriers/line', auth, allow('courier'), wrap(async (req, res) => {
    const courierId = req.user.role === 'courier' ? req.user.courier_id : num(req.body?.courier_id);
    if (!courierId) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите курьера' });
    const on = req.body?.online !== false;
    const requested = req.body?.transport || req.body?.transport_mode;
    const transport = requested ? normTransport(requested) : null;
    const result = await tx(req, async (c) => {
      if (transport) {
        await c.query('UPDATE couriers SET transport_mode=$2 WHERE courier_id=$1',
          [courierId, transport]);
      }
      if (on) {
        let shift = await c.query(`SELECT shift_id FROM courier_shifts
            WHERE courier_id=$1 AND status='OPEN' ORDER BY started_at DESC LIMIT 1`, [courierId]);
        let shiftId = shift.rows[0]?.shift_id;
        if (!shiftId) {
          const veh = await c.query(`SELECT vehicle_id FROM vehicles
              WHERE courier_id=$1 AND status='ACTIVE' ORDER BY vehicle_id LIMIT 1`, [courierId]);
          const r = await c.query('SELECT sp_shift_open($1,$2) AS shift_id',
            [courierId, veh.rows[0]?.vehicle_id || null]);
          shiftId = r.rows[0].shift_id;
        }
        await c.query(`UPDATE couriers SET is_online=true,
            online_since=coalesce(online_since, now()) WHERE courier_id=$1`, [courierId]);
        // Как только курьер вышел на линию — сразу предлагаем лучший заказ
        // (экспресс имеет приоритет, затем ближайший в пределах радиуса транспорта).
        const offer = await offerWaitingToCourier(c, courierId);
        const mode = await c.query('SELECT transport_mode FROM couriers WHERE courier_id=$1', [courierId]);
        return { online: true, shift_id: Number(shiftId),
          transport_mode: normTransport(mode.rows[0]?.transport_mode), offer };
      }
      await c.query(`UPDATE couriers SET is_online=false, online_since=NULL WHERE courier_id=$1`, [courierId]);
      return { online: false, shift_id: null, offer: null };
    });
    await audit(req, on ? 'LINE_ON' : 'LINE_OFF', 'couriers', courierId,
      transport ? { transport } : null).catch(() => {});
    res.json({ ok: true, ...result });
  }));

  app.get('/api/v1/couriers/me', auth, allow('courier'), wrap(async (req, res) => {
    const courierId = req.user.role === 'courier' ? req.user.courier_id : num(req.query.courier_id);
    if (!courierId) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите курьера' });
    res.json(await tx(req, (c) => courierState(c, courierId)));
  }));

  app.get('/api/v1/couriers/me/earnings', auth, allow('courier'), wrap(async (req, res) => {
    const courierId = req.user.role === 'courier' ? req.user.courier_id : num(req.query.courier_id);
    if (!courierId) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите курьера' });
    const date = String(req.query.date || new Date().toISOString().slice(0, 10));
    const data = await tx(req, async (c) => {
      const rows = await c.query(`SELECT s.shipment_id, s.tracking_no, s.delivery_cost,
              round(s.delivery_cost * cu.commission_rate, 2) AS commission,
              round(s.delivery_cost * (1 - cu.commission_rate), 2) AS net_amount,
              s.cod_amount, s.delivered_at, s.created_at, s.status_code,
              o.order_no, o.comment, cl.name AS client_name,
              a.city, a.street, a.building
          FROM shipments s
          JOIN route_stops rs ON rs.shipment_id = s.shipment_id
          JOIN routes r ON r.route_id = rs.route_id
          JOIN couriers cu ON cu.courier_id = r.courier_id
          JOIN orders o ON o.order_id = s.order_id
          JOIN clients cl ON cl.client_id = o.client_id
          LEFT JOIN shipment_addresses sa ON sa.shipment_id = s.shipment_id
               AND sa.address_role = 'DELIVERY'
          LEFT JOIN addresses a ON a.address_id = sa.address_id
         WHERE r.courier_id = $1 AND s.status_code IN ('DELIVERED','CLOSED')
           AND (s.delivered_at IS NULL OR s.delivered_at >= current_date)
         ORDER BY s.delivered_at DESC NULLS LAST`, [courierId]);
      const totals = rows.rows.reduce((acc, r) => {
        acc.gross += Number(r.delivery_cost || 0);
        acc.commission += Number(r.commission || 0);
        acc.net += Number(r.net_amount || 0);
        return acc;
      }, { gross: 0, commission: 0, net: 0 });
      return { date, totals, orders: rows.rows };
    });
    res.json(data);
  }));

  // --------------------------------------------- courier: order stages ----
  async function loadOrderForCourier(c, courierId, tracking) {
    const r = await c.query(`SELECT s.shipment_id, s.order_id, s.tracking_no, s.status_code,
            s.cod_amount, s.delivery_cost, s.confirmation_code, s.courier_type, s.service_level,
            s.arrived_pickup_at, s.picked_up_at, s.arrived_dropoff_at, s.zone_id,
            rs.stop_id, rs.route_id, rs.stop_status, o.comment, o.order_no,
            cl.name AS client_name,
            ap.street AS pickup_street, ap.building AS pickup_building,
            ap.latitude::float8 AS pickup_lat, ap.longitude::float8 AS pickup_lon,
            ap.contact_name AS pickup_contact, ap.contact_phone AS pickup_phone,
            da.street AS delivery_street, da.building AS delivery_building,
            da.latitude::float8 AS delivery_lat, da.longitude::float8 AS delivery_lon,
            da.contact_name AS recipient_name, da.contact_phone AS recipient_phone
        FROM shipments s
        LEFT JOIN route_stops rs ON rs.shipment_id = s.shipment_id
        LEFT JOIN orders o ON o.order_id = s.order_id
        LEFT JOIN clients cl ON cl.client_id = o.client_id
        LEFT JOIN shipment_addresses sa ON sa.shipment_id = s.shipment_id AND sa.address_role = 'PICKUP'
        LEFT JOIN addresses ap ON ap.address_id = sa.address_id
        LEFT JOIN shipment_addresses sd ON sd.shipment_id = s.shipment_id AND sd.address_role = 'DELIVERY'
        LEFT JOIN addresses da ON da.address_id = sd.address_id
       WHERE s.tracking_no = $1
       ORDER BY rs.stop_id DESC LIMIT 1`, [tracking]);
    const row = r.rows[0];
    if (!row) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
    if (courierId && !(await courierOwnsShipment(c, courierId, row.shipment_id))) {
      throw forbidden('Отправление назначено другому курьеру');
    }
    return row;
  }

  // Расстояние от курьера до точки, где он должен быть сейчас по этапу.
  async function courierDistanceTo(c, courierId, lat, lon) {
    if (lat == null || lon == null) return null;
    const g = await c.query(`SELECT lat::float8 AS lat, lon::float8 AS lon FROM gps_points
        WHERE courier_id=$1 ORDER BY recorded_at DESC LIMIT 1`, [courierId]);
    const pos = g.rows[0];
    if (!pos) return null;
    return haversineKm(pos, { lat: Number(lat), lon: Number(lon) });
  }

  app.post('/api/v1/orders/:tracking/arrive', auth, allow('courier'), wrap(async (req, res) => {
    const tracking = req.params.tracking;
    const result = await tx(req, async (c) => {
      const row = await loadOrderForCourier(c, req.user.courier_id, tracking);
      const stage = String(req.body?.stage || '').toUpperCase(); // PICKUP | DROPOFF
      if (!['PICKUP', 'DROPOFF'].includes(stage)) {
        throw Object.assign(new Error('Укажите этап: PICKUP или DROPOFF'), { code: '22023' });
      }
      if (stage === 'PICKUP') {
        if (row.status_code !== 'NEW') {
          throw Object.assign(new Error('На забор можно прибыть только по новому заказу'), { code: '22023' });
        }
        if (row.arrived_pickup_at) {
          return { ok: true, stage, tracking_no: tracking, distance_m: null, already: true };
        }
        await c.query(`UPDATE shipments SET arrived_pickup_at=now(), updated_at=now() WHERE shipment_id=$1`,
          [row.shipment_id]);
        if (row.stop_id) {
          await c.query(`UPDATE route_stops SET stop_status='ARRIVED', arrival_time=coalesce(arrival_time, now())
              WHERE stop_id=$1`, [row.stop_id]);
        }
        return { ok: true, stage, tracking_no: tracking };
      }
    if (!['PICKED_UP', 'IN_ROUTE'].includes(row.status_code)) {
      throw Object.assign(new Error('К получателю можно прибыть только после забора'), { code: '22023' });
    }
      // Геозона: подтвердить «На месте» у получателя можно только рядом с точкой Б.
      const dist = await courierDistanceTo(c, req.user.courier_id, row.delivery_lat, row.delivery_lon);
      if (dist != null && dist > COMPLETION_RADIUS_KM) {
        throw Object.assign(new Error(
          `Вы в ${Math.round(dist * 1000)} м от точки доставки. Подойдите не ближе 100 м, чтобы подтвердить прибытие.`),
        { code: '22023' });
      }
      await c.query(`UPDATE shipments SET arrived_dropoff_at=now(), updated_at=now() WHERE shipment_id=$1`,
        [row.shipment_id]);
      return { ok: true, stage, tracking_no: tracking, distance_m: dist == null ? null : Math.round(dist * 1000) };
    });
    await audit(req, 'ARRIVE', 'shipments', tracking, { stage: req.body?.stage }).catch(() => {});
    res.json(result);
  }));

  app.post('/api/v1/orders/:tracking/pickup', auth, allow('courier'), wrap(async (req, res) => {
    const tracking = req.params.tracking;
    const result = await tx(req, async (c) => {
      const row = await loadOrderForCourier(c, req.user.courier_id, tracking);
      if (row.status_code !== 'NEW') {
        throw Object.assign(new Error('Заказ уже забран'), { code: '22023' });
      }
      // Шаги нельзя перепрыгивать: сначала «На месте» у точки А.
      if (!row.arrived_pickup_at && req.user.role === 'courier') {
        throw Object.assign(new Error('Сначала подтвердите прибытие в точку А'), { code: '22023' });
      }
      await c.query('SELECT sp_change_shipment_status($1,$2,$3,$4)',
        [tracking, 'PICKED_UP', req.user.uid, req.body?.comment || 'Забран у отправителя']);
      await c.query('SELECT sp_change_shipment_status($1,$2,$3,$4)',
        [tracking, 'IN_ROUTE', req.user.uid, 'В пути к получателю']);
      await c.query(`UPDATE shipments SET picked_up_at=now(), arrived_dropoff_at=NULL, updated_at=now()
          WHERE shipment_id=$1`, [row.shipment_id]);
      if (row.stop_id) {
        await c.query(`UPDATE route_stops SET stop_status='ARRIVED', arrival_time=coalesce(arrival_time, now())
            WHERE stop_id=$1`, [row.stop_id]);
      }
      return { ok: true, tracking_no: tracking, status: 'IN_ROUTE' };
    });
    await audit(req, 'PICKUP', 'shipments', tracking).catch(() => {});
    res.json(result);
  }));

  app.post('/api/v1/orders/:tracking/complete', auth, allow('courier'), wrap(async (req, res) => {
    const tracking = req.params.tracking;
    const code = req.body?.code ? String(req.body.code).trim() : null;
    const result = await tx(req, async (c) => {
      const row = await loadOrderForCourier(c, req.user.courier_id, tracking);
      if (!row.stop_id) throw Object.assign(new Error('Отправление не в маршруте'), { code: 'P0002' });
      if (!['PICKED_UP', 'AT_WAREHOUSE', 'IN_ROUTE'].includes(row.status_code)) {
        throw Object.assign(new Error('Сначала заберите посылку'), { code: '22023' });
      }
      if (row.confirmation_code && code !== String(row.confirmation_code)) {
        throw Object.assign(new Error('Неверный код подтверждения'), { code: '22023' });
      }
      if (req.user.role === 'courier') {
        // Шаги нельзя перепрыгивать: «На месте» у точки Б, затем свайп «Заказ доставлен».
        if (!row.arrived_dropoff_at) {
          throw Object.assign(new Error('Сначала подтвердите прибытие в точку Б'), { code: '22023' });
        }
        // Геозона завершения: закрыть заказ можно только рядом с точкой доставки.
        const dist = await courierDistanceTo(c, req.user.courier_id, row.delivery_lat, row.delivery_lon);
        if (dist != null && dist > COMPLETION_RADIUS_KM) {
          throw Object.assign(new Error(
            `Заказ можно закрыть не дальше 100 м от точки доставки (сейчас ${Math.round(dist * 1000)} м).`),
          { code: '22023' });
        }
      }
      if (row.status_code === 'PICKED_UP' || row.status_code === 'AT_WAREHOUSE') {
        await c.query('SELECT sp_change_shipment_status($1,$2,$3,$4)',
          [tracking, 'IN_ROUTE', req.user.uid, 'В пути к получателю']);
      }
      await c.query('SELECT sp_change_shipment_status($1,$2,$3,$4)',
        [tracking, 'DELIVERED', req.user.uid, 'Доставлено с POD']);
      await c.query(`INSERT INTO delivery_confirmations
          (shipment_id, stop_id, confirmation_type, photo_url, recipient_name, confirmation_code, cod_collected)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [row.shipment_id, row.stop_id, req.body?.confirmation_type || 'CODE',
          req.body?.photo_url || null, req.body?.recipient_name || row.recipient_name || null,
          code, num(req.body?.cod_amount, row.cod_amount)]);
      await c.query(`UPDATE shipments SET delivered_at=coalesce(delivered_at, now()),
          current_location='Доставлено', updated_at=now() WHERE shipment_id=$1`, [row.shipment_id]);
      if (Number(req.body?.cod_amount || row.cod_amount) > 0) {
        const courierId = req.user.role === 'courier' ? req.user.courier_id
          : (await c.query('SELECT courier_id FROM routes WHERE route_id=$1', [row.route_id])).rows[0]?.courier_id;
        await c.query(`INSERT INTO cod_settlements
            (shipment_id, client_id, courier_id, collected_amount, commission_amount, status)
          SELECT $1, o.client_id, $2, $3, round($3 * 0.05, 2), 'COLLECTED'
            FROM orders o WHERE o.order_id = $4
             AND NOT EXISTS (SELECT 1 FROM cod_settlements cs
                              WHERE cs.shipment_id = $1 AND cs.status IN ('COLLECTED','SETTLED'))`,
          [row.shipment_id, courierId, num(req.body?.cod_amount, row.cod_amount), row.order_id]);
      }
      await c.query(`UPDATE route_stops SET stop_status='DONE', arrival_time=coalesce(arrival_time, now())
          WHERE stop_id=$1`, [row.stop_id]);
      await closeRouteIfDone(c, row.route_id);
      await c.query(`UPDATE orders o SET status='DONE', updated_at=now()
          WHERE o.order_id=$1 AND NOT EXISTS (
            SELECT 1 FROM shipments s WHERE s.order_id=$1
               AND s.status_code NOT IN ('DELIVERED','CLOSED','RETURN'))`, [row.order_id]);
      return { ok: true, tracking_no: tracking, status: 'DELIVERED', route_id: row.route_id };
    });
    await audit(req, 'COMPLETE', 'shipments', tracking, { code: code ? '****' : null }).catch(() => {});
    res.json(result);
  }));

  app.post('/api/v1/orders/:tracking/cancel', auth, allow('courier', 'dispatcher', 'client'), wrap(async (req, res) => {
    const tracking = req.params.tracking;
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите причину отмены' });
    const result = await tx(req, async (c) => {
      const row = await loadOrderForCourier(c, req.user.role === 'courier' ? req.user.courier_id : null, tracking);
      if (req.user.role === 'courier' && !(await courierOwnsShipment(c, req.user.courier_id, row.shipment_id))) {
        throw forbidden('Отправление назначено другому курьеру');
      }
      if (['DELIVERED', 'CLOSED'].includes(row.status_code)) {
        throw Object.assign(new Error('Доставленный заказ отменить нельзя'), { code: '22023' });
      }
      // Клиент может отменить заказ только до того, как он передан курьеру.
      if (req.user.role === 'client') {
        const own = await c.query('SELECT client_id FROM orders WHERE order_id=$1', [row.order_id]);
        if (Number(own.rows[0]?.client_id) !== Number(req.user.client_id)) {
          throw Object.assign(new Error('Заказ не найден'), { code: 'P0002' });
        }
        if (row.status_code !== 'NEW' || row.stop_id) {
          throw Object.assign(new Error(
            'Заказ уже передан курьеру. Отмена — через поддержку: курьер вернёт посылку, оплата за заказ не списывается.'),
          { code: '22023' });
        }
        // Отмена до отправки: заказ не передаётся курьеру, активные предложения снимаются.
        await c.query(`UPDATE courier_offers SET status='EXPIRED', responded_at=now()
            WHERE shipment_id=$1 AND status='OFFERED'`, [row.shipment_id]);
      }
      const courierAssigned = await c.query(`SELECT cu.courier_id FROM route_stops rs
          JOIN routes r USING (route_id) JOIN couriers cu USING (courier_id)
         WHERE rs.shipment_id=$1 AND r.status IN ('PLANNED','IN_PROGRESS')
         ORDER BY rs.stop_id DESC LIMIT 1`, [row.shipment_id]);
      const assignedCourier = courierAssigned.rows[0]?.courier_id || null;
      // Предложения по отменённому заказу больше не показываем курьерам.
      await c.query(`UPDATE courier_offers SET status='EXPIRED', responded_at=now()
          WHERE shipment_id=$1 AND status='OFFERED'`, [row.shipment_id]);
      await c.query('SELECT sp_change_shipment_status($1,$2,$3,$4)',
        [tracking, 'FAILED', req.user.uid, reason]);
      await c.query(`UPDATE shipments SET cancel_reason=$2, cancelled_at=now(), updated_at=now()
          WHERE shipment_id=$1`, [row.shipment_id, reason.slice(0, 120)]);
      if (row.stop_id) {
        const reasons = await c.query(`SELECT reason_id FROM failure_reasons
            WHERE reason_code = $1 OR reason_name = $2 ORDER BY reason_id LIMIT 1`,
          [String(req.body?.reason_code || 'NO_ANSWER').toUpperCase(), reason]);
        await c.query(`UPDATE route_stops SET stop_status='FAILED', failure_reason_id=$2,
            arrival_time=coalesce(arrival_time, now()) WHERE stop_id=$1`,
          [row.stop_id, reasons.rows[0]?.reason_id || 1]);
        await closeRouteIfDone(c, row.route_id);
      }
      // Отмена принятого заказа администратором/поддержкой: курьер возвращает
      // посылку, оплата клиента за заказ не списывается, курьер получает
      // компенсацию за работу по заказу.
      let compensation = null;
      const staff = ['admin', 'operator', 'dispatcher'].includes(req.user.role);
      const picked = ['PICKED_UP', 'IN_ROUTE', 'AT_WAREHOUSE'].includes(row.status_code);
      if (staff && assignedCourier && picked) {
        const amount = Math.max(50, Math.round(Number(row.delivery_cost || 0) * 0.5));
        const comp = await c.query(`INSERT INTO courier_compensations (shipment_id, courier_id, amount, reason)
            VALUES ($1,$2,$3,$4)
            ON CONFLICT (shipment_id) DO UPDATE SET amount=EXCLUDED.amount, reason=EXCLUDED.reason
            RETURNING compensation_id, amount`,
          [row.shipment_id, assignedCourier, amount, 'Отмена заказа поддержкой — курьер возвращает посылку']);
        compensation = { courier_id: Number(assignedCourier), amount: Number(comp.rows[0].amount) };
        await c.query('UPDATE couriers SET balance=balance+$2 WHERE courier_id=$1', [assignedCourier, amount]);
      }
      await c.query(`UPDATE orders o SET status='CANCELLED', updated_at=now()
          WHERE o.order_id=$1 AND NOT EXISTS (
            SELECT 1 FROM shipments s WHERE s.order_id=$1
               AND s.status_code NOT IN ('DELIVERED','CLOSED','FAILED','RETURN'))`, [row.order_id]);
      return { ok: true, tracking_no: tracking, status: 'FAILED', reason, compensation };
    });
    await audit(req, 'CANCEL', 'shipments', tracking, { reason, by: req.user.role }).catch(() => {});
    res.json(result);
  }));

  // ------------------------------------------------- dispatch: board ----
  app.get('/api/v1/dispatch/board', auth, allow('dispatcher'), wrap(async (req, res) => {
    const data = await tx(req, async (c) => {
      const couriers = await c.query(`SELECT c.courier_id, c.full_name, c.phone, c.rating,
              c.is_online, c.status,
              CASE
                WHEN NOT c.is_online THEN 'OFFLINE'
                WHEN EXISTS (SELECT 1 FROM route_stops rs JOIN routes r USING (route_id)
                              WHERE r.courier_id=c.courier_id AND r.status='IN_PROGRESS'
                                AND rs.stop_status IN ('PLANNED','ARRIVED')) THEN 'BUSY'
                ELSE 'FREE'
              END AS ui_status,
              g.lat::float8 AS lat, g.lon::float8 AS lon, g.recorded_at,
              (SELECT r.route_no FROM routes r WHERE r.courier_id=c.courier_id
                 AND r.status='IN_PROGRESS' ORDER BY r.route_id DESC LIMIT 1) AS route_no,
              (SELECT count(*)::int FROM route_stops rs JOIN routes r USING (route_id)
                WHERE r.courier_id=c.courier_id AND r.status='IN_PROGRESS'
                  AND rs.stop_status IN ('PLANNED','ARRIVED')) AS active_stops
          FROM couriers c
          LEFT JOIN LATERAL (SELECT lat, lon, recorded_at FROM gps_points
              WHERE courier_id=c.courier_id ORDER BY recorded_at DESC LIMIT 1) g ON true
          WHERE c.status='ACTIVE'
          ORDER BY c.full_name`);
      const orders = await c.query(`SELECT s.shipment_id, s.tracking_no, s.status_code, st.status_name,
              s.delivery_cost, s.cod_amount, s.courier_type, s.created_at, s.sla_deadline,
              o.order_no, o.comment, cl.name AS client_name,
              ap.street AS pickup_street, ap.building AS pickup_building,
              ap.latitude::float8 AS pickup_lat, ap.longitude::float8 AS pickup_lon,
              da.street AS delivery_street, da.building AS delivery_building,
              da.latitude::float8 AS delivery_lat, da.longitude::float8 AS delivery_lon,
              cu.courier_id, cu.full_name AS courier_name,
              CASE
                WHEN s.status_code IN ('DELIVERED','CLOSED') THEN 'DONE'
                WHEN s.status_code = 'NEW' AND cu.courier_id IS NULL THEN 'SEARCH'
                WHEN s.status_code = 'NEW' THEN 'TO_PICKUP'
                WHEN s.status_code = 'PICKED_UP' THEN 'TO_PICKUP'
                WHEN s.status_code IN ('IN_ROUTE','AT_WAREHOUSE') THEN 'IN_TRANSIT'
                ELSE 'OTHER'
              END AS ui_stage
          FROM shipments s
          JOIN orders o USING (order_id)
          JOIN clients cl USING (client_id)
          LEFT JOIN shipment_statuses st USING (status_code)
          LEFT JOIN shipment_addresses sap ON sap.shipment_id=s.shipment_id AND sap.address_role='PICKUP'
          LEFT JOIN addresses ap ON ap.address_id=sap.address_id
          LEFT JOIN shipment_addresses sad ON sad.shipment_id=s.shipment_id AND sad.address_role='DELIVERY'
          LEFT JOIN addresses da ON da.address_id=sad.address_id
          LEFT JOIN LATERAL (SELECT cu2.courier_id, cu2.full_name
              FROM route_stops rs2 JOIN routes r2 USING (route_id)
              JOIN couriers cu2 USING (courier_id)
             WHERE rs2.shipment_id=s.shipment_id
             ORDER BY rs2.stop_id DESC LIMIT 1) cu ON true
          WHERE s.status_code NOT IN ('CLOSED')
          ORDER BY CASE s.status_code WHEN 'NEW' THEN 0 WHEN 'IN_ROUTE' THEN 1 ELSE 2 END,
                   s.created_at DESC
          LIMIT 200`);
      const kpi = await c.query('SELECT * FROM v_dispatch_kpi');
      const zones = await c.query(`SELECT da.city, count(*)::int AS demand
          FROM shipments s
          JOIN shipment_addresses sad ON sad.shipment_id=s.shipment_id AND sad.address_role='DELIVERY'
          JOIN addresses da ON da.address_id=sad.address_id
         WHERE s.status_code IN ('NEW','IN_ROUTE','PICKED_UP')
         GROUP BY da.city ORDER BY demand DESC`);
      return { couriers: couriers.rows, orders: orders.rows, kpi: kpi.rows[0], zones: zones.rows };
    });
    res.json(data);
  }));

  app.post('/api/v1/dispatch/assign', auth, allow('dispatcher'), wrap(async (req, res) => {
    const { tracking_no, courier_id } = req.body || {};
    if (!tracking_no || !courier_id) {
      return res.status(400).json({ error: 'BAD_REQUEST', message: 'Укажите tracking_no и courier_id' });
    }
    const result = await tx(req, async (c) => {
      const ship = await c.query('SELECT shipment_id, status_code FROM shipments WHERE tracking_no=$1', [tracking_no]);
      if (!ship.rows[0]) throw Object.assign(new Error('Отправление не найдено'), { code: 'P0002' });
      const existing = await c.query(`SELECT offer_id FROM courier_offers
          WHERE shipment_id=$1 AND status='OFFERED' LIMIT 1`, [ship.rows[0].shipment_id]);
      let offerId;
      if (existing.rows[0]) {
        await c.query(`UPDATE courier_offers SET courier_id=$2, expires_at=now()+interval '${ttlSeconds} seconds'
            WHERE offer_id=$1`, [existing.rows[0].offer_id, num(courier_id)]);
        offerId = Number(existing.rows[0].offer_id);
      } else {
        const r = await c.query(`INSERT INTO courier_offers (shipment_id, courier_id, distance_km, expires_at)
            VALUES ($1,$2,NULL,now()+interval '${ttlSeconds} seconds') RETURNING offer_id`,
          [ship.rows[0].shipment_id, num(courier_id)]);
        offerId = Number(r.rows[0].offer_id);
      }
      return { offer_id: offerId, tracking_no, courier_id: Number(courier_id) };
    });
    await audit(req, 'ASSIGN', 'courier_offers', result.offer_id, { tracking_no, courier_id }).catch(() => {});
    res.json({ ok: true, ...result });
  }));

  app.get('/api/v1/dispatch/kpi', auth, allow('dispatcher'), wrap(async (req, res) => {
    const data = await tx(req, async (c) => {
      const kpi = await c.query('SELECT * FROM v_dispatch_kpi');
      const pickup = await c.query(`SELECT round(avg(extract(epoch from (s.arrived_pickup_at - s.created_at))/60)::numeric, 1) AS avg_pickup_min
          FROM shipments s WHERE s.arrived_pickup_at > now() - interval '7 days'`);
      const cancel = await c.query(`SELECT
            count(*) FILTER (WHERE status_code='FAILED')::int AS failed,
            count(*)::int AS total
          FROM shipments WHERE created_at > now() - interval '7 days'`);
      const total = Number(cancel.rows[0]?.total || 0);
      const failed = Number(cancel.rows[0]?.failed || 0);
      return {
        ...kpi.rows[0],
        avg_pickup_min: pickup.rows[0]?.avg_pickup_min,
        cancel_percent: total ? Math.round(failed / total * 1000) / 10 : 0,
      };
    });
    res.json(data);
  }));

  // ------------------------------------------------ couriers: admin table ----
  app.get('/api/v1/couriers/stats', auth, allow('dispatcher'), wrap(async (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const transport = String(req.query.transport || '').trim().toUpperCase();
    const status = String(req.query.status || '').trim().toUpperCase();
    const online = String(req.query.online || '').trim().toLowerCase();
    const where = [];
    const vals = [];
    const add = (sql, v) => { vals.push(v); where.push(sql.replace(/\?/g, '$' + vals.length)); };
    // Точный поиск без ILIKE: LIKE с учётом локали может не совпадать для кириллицы.
    const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hasQ = q.length > 0;
    const re = hasQ ? new RegExp(escRe(q), 'iu') : null;
    const lower = q.toLocaleLowerCase('ru');
    const hit = (v) => Boolean(hasQ && (re.test(String(v || '')) || String(v || '').toLocaleLowerCase('ru').includes(lower)));
    if (['FOOT', 'BIKE', 'AUTO'].includes(transport)) add('c.transport_mode = ?', transport);
    if (['ACTIVE', 'BLOCKED'].includes(status)) add('c.status = ?', status);
    if (online === 'true') add('c.is_online = ?', true);
    if (online === 'false') add('c.is_online = ?', false);
    const rows = await tx(req, (c) => c.query(`SELECT c.courier_id, c.employee_no, c.full_name, c.phone,
            c.status, c.rating, c.is_online, c.doc_status, c.commission_rate, c.balance,
            c.transport_mode,
            CASE c.transport_mode WHEN 'AUTO' THEN 'Автомобиль' WHEN 'BIKE' THEN 'Велосипед' ELSE 'Пешком' END AS transport_name,
            CASE c.transport_mode WHEN 'AUTO' THEN 50 WHEN 'BIKE' THEN 7 ELSE 2 END AS radius_km,
            CASE c.transport_mode WHEN 'AUTO' THEN 200 WHEN 'BIKE' THEN 30 ELSE 15 END AS max_weight_kg,
            CASE c.transport_mode WHEN 'AUTO' THEN '200×150×100 см' WHEN 'BIKE' THEN '50×50×50 см' ELSE '—' END AS max_dimensions,
            CASE c.transport_mode WHEN 'AUTO' THEN 5 WHEN 'BIKE' THEN 2 ELSE 1 END AS transport_coef,
            (SELECT count(*)::int FROM shipments s
               JOIN route_stops rs USING (shipment_id) JOIN routes r USING (route_id)
              WHERE r.courier_id=c.courier_id AND s.status_code='DELIVERED'
                AND s.delivered_at::date=current_date) AS delivered_today,
            (SELECT coalesce(sum(s.delivery_cost),0) FROM shipments s
               JOIN route_stops rs USING (shipment_id) JOIN routes r USING (route_id)
              WHERE r.courier_id=c.courier_id AND s.status_code='DELIVERED'
                AND s.delivered_at::date=current_date) AS revenue_today,
            g.lat::float8 AS lat, g.lon::float8 AS lon, g.recorded_at
          FROM couriers c
          LEFT JOIN LATERAL (SELECT lat, lon, recorded_at FROM gps_points
              WHERE courier_id=c.courier_id ORDER BY recorded_at DESC LIMIT 1) g ON true
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY c.full_name`, vals).then((r) => r.rows));
    res.json({ data: hasQ ? rows.filter((r) => hit(r.full_name) || hit(r.employee_no) || hit(r.phone)) : rows });
  }));

  app.patch('/api/v1/couriers/:id', auth, allow('dispatcher'), wrap(async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    const row = await tx(req, async (c) => {
      const cur = await c.query('SELECT * FROM couriers WHERE courier_id=$1', [id]);
      if (!cur.rows[0]) throw Object.assign(new Error('Курьер не найден'), { code: 'P0002' });
      const r = await c.query(`UPDATE couriers SET status=coalesce($2,status),
            commission_rate=coalesce($3,commission_rate),
            rating=coalesce($4,rating), doc_status=coalesce($5,doc_status),
            is_online=coalesce($6,is_online),
            transport_mode=coalesce($7,transport_mode)
          WHERE courier_id=$1 RETURNING *`,
        [id, b.status || null,
          b.commission_rate == null ? null : Number(b.commission_rate),
          b.rating == null ? null : Number(b.rating),
          b.doc_status || null,
          typeof b.is_online === 'boolean' ? b.is_online : null,
          b.transport_mode ? normTransport(b.transport_mode) : null]);
      if (b.status === 'BLOCKED') {
        await c.query('UPDATE couriers SET is_online=false WHERE courier_id=$1', [id]);
      }
      return r.rows[0];
    });
    await audit(req, 'UPDATE', 'couriers', id, b).catch(() => {});
    res.json(row);
  }));

  // --------------------------------------------- addresses autocomplete ----
  app.get('/api/v1/addresses/suggest', auth, wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ data: [] });
    const rows = await tx(req, (c) => c.query(`SELECT a.address_id, a.city, a.street, a.building,
            a.latitude::float8 AS lat, a.longitude::float8 AS lon,
            a.contact_name, a.contact_phone, a.client_id,
            count(*) OVER (PARTITION BY a.city, a.street, a.building)::int AS uses
          FROM addresses a
         WHERE lower(a.city || ' ' || a.street || ' ' || a.building) LIKE $1
         GROUP BY a.address_id, a.city, a.street, a.building, a.latitude, a.longitude,
                  a.contact_name, a.contact_phone, a.client_id
         ORDER BY uses DESC, a.street
         LIMIT 10`, ['%' + q.toLowerCase() + '%']).then((r) => r.rows));
    res.json({ data: rows });
  }));
};
