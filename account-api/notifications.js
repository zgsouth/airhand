const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_TITLE = 80;
const MAX_BODY = 1000;
const MAX_TARGETS = 500;

function isDesktop(device) {
  const os = String(device.os || '').trim().toLowerCase();
  return os !== 'android' && os !== 'ios';
}

module.exports = async function registerNotifications(app, { db, authMiddleware, requireAdmin }) {
  const T = db.tables;
  const marks = (count) => Array.from({ length: count }, () => '?').join(',');

  async function takePending(deviceUuid, now) {
    return db.transaction(async (tx) => {
      const rows = await tx.all(`
        SELECT n.id, n.title, n.body, n.created_at, n.expires_at
        FROM ${T.notification_deliveries} d
        JOIN ${T.notifications} n ON n.id = d.notification_id
        WHERE d.device_uuid = ?
          AND d.delivered_at IS NULL
          AND d.acked_at IS NULL
          AND n.expires_at > ?
        ORDER BY n.id
        FOR UPDATE
      `, [deviceUuid, now]);
      if (rows.length) {
        await tx.run(`
          UPDATE ${T.notification_deliveries}
          SET delivered_at = ?
          WHERE device_uuid = ? AND delivered_at IS NULL
            AND notification_id IN (${marks(rows.length)})
        `, [now, deviceUuid, ...rows.map((row) => row.id)]);
      }
      return rows.map((row) => ({
        ...row,
        id: Number(row.id),
        created_at: Number(row.created_at),
        expires_at: Number(row.expires_at),
      }));
    });
  }

  async function ackAll(deviceUuid, ids, now) {
    const result = await db.run(`
      UPDATE ${T.notification_deliveries}
      SET delivered_at = COALESCE(delivered_at, ?), acked_at = COALESCE(acked_at, ?)
      WHERE device_uuid = ? AND notification_id IN (${marks(ids.length)})
    `, [now, now, deviceUuid, ...ids]);
    return result.changes;
  }

  async function createNotification(title, body, now, expiresAt, targets) {
    return db.transaction(async (tx) => {
      const info = await tx.run(`
        INSERT INTO ${T.notifications} (title, body, created_at, expires_at)
        VALUES (?, ?, ?, ?)
      `, [title, body, now, expiresAt]);
      const id = info.insertId;
      if (targets.length) {
        await tx.run(`
          INSERT INTO ${T.notification_deliveries}
            (notification_id, device_uuid, created_at)
          VALUES ${targets.map(() => '(?, ?, ?)').join(', ')}
        `, targets.flatMap((target) => [id, target.device_uuid, now]));
      }
      return id;
    });
  }

  async function listNotifications() {
    const rows = await db.all(`
      SELECT n.id, n.title, n.body, n.created_at, n.expires_at,
        COUNT(d.device_uuid) AS total,
        COALESCE(SUM(CASE WHEN d.delivered_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS delivered,
        COALESCE(SUM(CASE WHEN d.acked_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS acked
      FROM ${T.notifications} n
      LEFT JOIN ${T.notification_deliveries} d ON d.notification_id = n.id
      GROUP BY n.id, n.title, n.body, n.created_at, n.expires_at
      ORDER BY n.id DESC
      LIMIT 200
    `);
    return rows.map((row) => ({
      ...row,
      id: Number(row.id),
      created_at: Number(row.created_at),
      expires_at: Number(row.expires_at),
      total: Number(row.total),
      delivered: Number(row.delivered),
      acked: Number(row.acked),
    }));
  }

  async function removeNotification(id) {
    return db.transaction(async (tx) => {
      await tx.run(
        `DELETE FROM ${T.notification_deliveries} WHERE notification_id = ?`,
        [id],
      );
      const result = await tx.run(
        `DELETE FROM ${T.notifications} WHERE id = ?`,
        [id],
      );
      return result.changes;
    });
  }

  async function notificationTargets(requested) {
    const all = await db.all(
      `SELECT device_uuid, device_name, os FROM ${T.devices}`,
    );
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

  app.get('/notification/pending', authMiddleware, async (req, res) => {
    const deviceUuid = String(req.query.device_uuid || '').trim();
    if (!deviceUuid) return res.status(400).json({ error: 'device_uuid required' });
    const now = Date.now();
    res.json({ notifications: await takePending(deviceUuid, now) });
  });

  app.post('/notification/ack', authMiddleware, async (req, res) => {
    const { device_uuid: deviceUuid, ids: rawIds, id } = req.body || {};
    if (!deviceUuid) return res.status(400).json({ error: 'device_uuid required' });
    const input = Array.isArray(rawIds) ? rawIds : id !== undefined ? [id] : [];
    const ids = [...new Set(input.map(Number).filter((value) => Number.isInteger(value) && value > 0))];
    if (!ids.length) return res.status(400).json({ error: 'ids required' });
    const acked = await ackAll(String(deviceUuid), ids.slice(0, 200), Date.now());
    res.json({ ok: true, acked });
  });

  app.get('/admin/notifications', authMiddleware, requireAdmin, async (req, res) => {
    res.json(await listNotifications());
  });

  app.post('/admin/notifications', authMiddleware, requireAdmin, async (req, res) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (!title || !body) return res.status(400).json({ error: 'title and body required' });
    if (title.length > MAX_TITLE) return res.status(400).json({ error: `title is limited to ${MAX_TITLE} characters` });
    if (body.length > MAX_BODY) return res.status(400).json({ error: `body is limited to ${MAX_BODY} characters` });

    const selected = await notificationTargets(req.body?.device_uuids);
    if (selected.error) return res.status(400).json({ error: selected.error });
    if (!selected.targets.length) return res.status(400).json({ error: 'no desktop devices' });

    let ttl = DEFAULT_TTL_MS;
    if (req.body?.expires_in_seconds !== undefined) {
      const seconds = Number(req.body.expires_in_seconds);
      if (!Number.isFinite(seconds) || seconds < 60) return res.status(400).json({ error: 'expires_in_seconds must be at least 60' });
      ttl = Math.min(seconds * 1000, MAX_TTL_MS);
    }

    const now = Date.now();
    const id = await createNotification(title, body, now, now + ttl, selected.targets);
    console.log('[notification] create', id, `targets=${selected.targets.length}`);
    res.json({ ok: true, id, deliveries: selected.targets.length });
  });

  app.delete('/admin/notifications/:id', authMiddleware, requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'invalid id' });
    res.json({ ok: true, deleted: await removeNotification(id) });
  });
};
