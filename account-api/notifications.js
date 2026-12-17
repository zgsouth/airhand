const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_TITLE = 80;
const MAX_BODY = 1000;
const MAX_TARGETS = 500;

function isDesktop(device) {
  const os = String(device.os || '').trim().toLowerCase();
  return os !== 'android' && os !== 'ios';
}

module.exports = function registerNotifications(app, { db, authMiddleware, requireAdmin }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      title      TEXT NOT NULL,
      body       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_deliveries (
      notification_id INTEGER NOT NULL,
      device_uuid     TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      delivered_at    INTEGER,
      acked_at        INTEGER,
      PRIMARY KEY (notification_id, device_uuid)
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS notification_deliveries_device_pending
    ON notification_deliveries (device_uuid, delivered_at, acked_at)
  `);

  const pendingRows = db.prepare(`
    SELECT n.id, n.title, n.body, n.created_at, n.expires_at
    FROM notification_deliveries d
    JOIN notifications n ON n.id = d.notification_id
    WHERE d.device_uuid = ?
      AND d.delivered_at IS NULL
      AND d.acked_at IS NULL
      AND n.expires_at > ?
    ORDER BY n.id
  `);
  const markDelivered = db.prepare(`
    UPDATE notification_deliveries
    SET delivered_at = ?
    WHERE notification_id = ? AND device_uuid = ? AND delivered_at IS NULL
  `);
  const takePending = db.transaction((deviceUuid, now) => {
    const rows = pendingRows.all(deviceUuid, now);
    for (const row of rows) markDelivered.run(now, row.id, deviceUuid);
    return rows;
  });

  const ackRow = db.prepare(`
    UPDATE notification_deliveries
    SET delivered_at = COALESCE(delivered_at, ?), acked_at = COALESCE(acked_at, ?)
    WHERE notification_id = ? AND device_uuid = ?
  `);
  const ackAll = db.transaction((deviceUuid, ids, now) => {
    let acked = 0;
    for (const id of ids) acked += ackRow.run(now, now, id, deviceUuid).changes;
    return acked;
  });

  const insertNotification = db.prepare(`
    INSERT INTO notifications (title, body, created_at, expires_at)
    VALUES (?, ?, ?, ?)
  `);
  const insertDelivery = db.prepare(`
    INSERT INTO notification_deliveries (notification_id, device_uuid, created_at)
    VALUES (?, ?, ?)
  `);
  const createNotification = db.transaction((title, body, now, expiresAt, targets) => {
    const info = insertNotification.run(title, body, now, expiresAt);
    const id = Number(info.lastInsertRowid);
    for (const target of targets) insertDelivery.run(id, target.device_uuid, now);
    return id;
  });

  const listNotifications = db.prepare(`
    SELECT n.id, n.title, n.body, n.created_at, n.expires_at,
      COUNT(d.device_uuid) AS total,
      COALESCE(SUM(CASE WHEN d.delivered_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS delivered,
      COALESCE(SUM(CASE WHEN d.acked_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS acked
    FROM notifications n
    LEFT JOIN notification_deliveries d ON d.notification_id = n.id
    GROUP BY n.id
    ORDER BY n.id DESC
    LIMIT 200
  `);
  const deleteDeliveries = db.prepare('DELETE FROM notification_deliveries WHERE notification_id = ?');
  const deleteNotification = db.prepare('DELETE FROM notifications WHERE id = ?');
  const removeNotification = db.transaction((id) => {
    deleteDeliveries.run(id);
    return deleteNotification.run(id).changes;
  });

  function notificationTargets(requested) {
    const all = db.prepare('SELECT device_uuid, device_name, os FROM devices').all();
    const desktop = all.filter(isDesktop);
    if (requested === undefined || requested === null) return { targets: desktop };
    if (!Array.isArray(requested)) return { error: 'device_uuids must be an array' };

    const ids = [...new Set(requested.map((value) => String(value || '').trim()).filter(Boolean))];
    if (!ids.length) return { error: 'device_uuids required' };
    if (ids.length > MAX_TARGETS) return { error: `at most ${MAX_TARGETS} devices per notification` };

    const byId = new Map(all.map((device) => [device.device_uuid, device]));
    const unknown = ids.filter((id) => !byId.has(id));
    if (unknown.length) return { error: `unknown devices: ${unknown.join(', ')}` };
    const mobile = ids.filter((id) => !isDesktop(byId.get(id)));
    if (mobile.length) return { error: 'notifications are only supported on desktop devices' };
    return { targets: ids.map((id) => byId.get(id)) };
  }

  app.get('/notification/pending', authMiddleware, (req, res) => {
    const deviceUuid = String(req.query.device_uuid || '').trim();
    if (!deviceUuid) return res.status(400).json({ error: 'device_uuid required' });
    const now = Date.now();
    res.json({ notifications: takePending(deviceUuid, now) });
  });

  app.post('/notification/ack', authMiddleware, (req, res) => {
    const { device_uuid: deviceUuid, ids: rawIds, id } = req.body || {};
    if (!deviceUuid) return res.status(400).json({ error: 'device_uuid required' });
    const input = Array.isArray(rawIds) ? rawIds : id !== undefined ? [id] : [];
    const ids = [...new Set(input.map(Number).filter((value) => Number.isInteger(value) && value > 0))];
    if (!ids.length) return res.status(400).json({ error: 'ids required' });
    const acked = ackAll(String(deviceUuid), ids.slice(0, 200), Date.now());
    res.json({ ok: true, acked });
  });

  app.get('/admin/notifications', authMiddleware, requireAdmin, (req, res) => {
    res.json(listNotifications.all());
  });

  app.post('/admin/notifications', authMiddleware, requireAdmin, (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (!title || !body) return res.status(400).json({ error: 'title and body required' });
    if (title.length > MAX_TITLE) return res.status(400).json({ error: `title is limited to ${MAX_TITLE} characters` });
    if (body.length > MAX_BODY) return res.status(400).json({ error: `body is limited to ${MAX_BODY} characters` });

    const selected = notificationTargets(req.body?.device_uuids);
    if (selected.error) return res.status(400).json({ error: selected.error });
    if (!selected.targets.length) return res.status(400).json({ error: 'no desktop devices' });

    let ttl = DEFAULT_TTL_MS;
    if (req.body?.expires_in_seconds !== undefined) {
      const seconds = Number(req.body.expires_in_seconds);
      if (!Number.isFinite(seconds) || seconds < 60) return res.status(400).json({ error: 'expires_in_seconds must be at least 60' });
      ttl = Math.min(seconds * 1000, MAX_TTL_MS);
    }

    const now = Date.now();
    const id = createNotification(title, body, now, now + ttl, selected.targets);
    console.log('[notification] create', id, `targets=${selected.targets.length}`);
    res.json({ ok: true, id, deliveries: selected.targets.length });
  });

  app.delete('/admin/notifications/:id', authMiddleware, requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'invalid id' });
    res.json({ ok: true, deleted: removeNotification(id) });
  });
};
