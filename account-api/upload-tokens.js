// 上传凭证：给免登录的脚本上传接口（/release/publish/*、/apps/upload）加一道动态口令。
//
// 设计要点：
//   * 凭证在管理台对应页面创建（发布管理 → 当前应用上传凭证；软件管理 → 软件上传凭证），可设置有效期（天）；
//   * 凭证分 scope：'release' 只能调发布接口，'apps' 只能调软件上传接口，互相不能混用；
//   * release 凭证还绑定 app_slug，只能发布对应应用；老凭证自动归到默认的 Airhand；
//   * 上传时放在请求头 `Authorization: Bearer <凭证>`（也兼容 `X-Upload-Token: <凭证>`）；
//   * 校验顺序：局域网 192.168.* 限制保留，再加凭证校验；过期 / 删除后立刻失效；
//   * 内网自用工具，凭证明文存 SQLite，方便管理台随时复制；记录最近使用时间和次数，方便判断有没有泄露/换掉。
const crypto = require('node:crypto');

const SCOPES = { release: '应用版本发布', apps: '自研软件上传' };
const DEFAULT_APP_SLUG = 'airhand';
const MAX_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;

function cleanAppSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

/** 从请求头取凭证：优先 Authorization: Bearer，其次 X-Upload-Token */
function readToken(req) {
  const auth = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return String(req.headers['x-upload-token'] || '').trim();
}

/**
 * 注册上传凭证的管理接口和校验中间件。
 * @param {import('express').Express} app
 * @param {{ db: import('better-sqlite3').Database, authMiddleware: Function }} deps
 */
module.exports = function registerUploadTokens(app, { db, authMiddleware }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS upload_tokens (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT NOT NULL,
      scope        TEXT NOT NULL,
      token        TEXT NOT NULL UNIQUE,
      expires_at   INTEGER NOT NULL,
      created_at   INTEGER NOT NULL,
      last_used_at INTEGER,
      used_count   INTEGER NOT NULL DEFAULT 0,
      app_slug     TEXT NOT NULL DEFAULT ''
    );
  `);
  const tokenColumns = db.prepare('PRAGMA table_info(upload_tokens)').all().map((col) => col.name);
  if (!tokenColumns.includes('app_slug')) {
    db.exec("ALTER TABLE upload_tokens ADD COLUMN app_slug TEXT NOT NULL DEFAULT ''");
  }
  // 旧发布凭证都只用于 Airhand；迁移后自动绑定到默认应用。
  db.prepare(`
    UPDATE upload_tokens
    SET app_slug = ?
    WHERE scope = 'release' AND TRIM(app_slug) = ''
  `).run(DEFAULT_APP_SLUG);
  db.exec('CREATE INDEX IF NOT EXISTS upload_tokens_scope ON upload_tokens (scope, id DESC)');
  db.exec(`
    CREATE INDEX IF NOT EXISTS upload_tokens_scope_app
    ON upload_tokens (scope, app_slug, id DESC)
  `);

  const rowJson = (r, now = Date.now()) => ({
    id: r.id,
    name: r.name,
    scope: r.scope,
    scope_label: SCOPES[r.scope] || r.scope,
    app_slug: r.app_slug || (r.scope === 'release' ? DEFAULT_APP_SLUG : ''),
    token: r.token,
    expires_at: r.expires_at,
    expired: r.expires_at <= now,
    created_at: r.created_at,
    last_used_at: r.last_used_at || null,
    used_count: r.used_count || 0,
  });

  const newToken = (scope) => `${scope === 'release' ? 'ahr' : 'aha'}_${crypto.randomBytes(24).toString('base64url')}`;

  // ---------- 管理接口（Bearer 登录） ----------
  app.get('/admin/upload-tokens', authMiddleware, (req, res) => {
    const scope = String(req.query.scope || '').trim();
    const appInput = String(req.query.app ?? req.query.app_slug ?? '').trim();
    const appSlug = appInput ? cleanAppSlug(appInput) : '';
    if (scope === 'release' && appInput && !appSlug) {
      return res.status(400).json({ error: 'app 不合法：只能包含字母、数字、- 和 _' });
    }
    const now = Date.now();
    let rows;
    if (scope === 'release' && appSlug) {
      rows = db.prepare(`
        SELECT * FROM upload_tokens
        WHERE scope = 'release' AND COALESCE(NULLIF(app_slug, ''), ?) = ?
        ORDER BY id DESC
      `).all(DEFAULT_APP_SLUG, appSlug);
    } else if (scope) {
      rows = db.prepare('SELECT * FROM upload_tokens WHERE scope = ? ORDER BY id DESC').all(scope);
    } else {
      rows = db.prepare('SELECT * FROM upload_tokens ORDER BY id DESC').all();
    }
    res.json(rows.map((r) => rowJson(r, now)));
  });

  // 创建凭证：{ name?, scope: 'release'|'apps', app?, days? (1-3650，默认 30) } 或 { expires_at: 毫秒时间戳 }
  app.post('/admin/upload-tokens', authMiddleware, (req, res) => {
    const body = req.body || {};
    const scope = String(body.scope || '').trim();
    if (!SCOPES[scope]) return res.status(400).json({ error: 'scope 只能是 release 或 apps' });
    let appSlug = '';
    if (scope === 'release') {
      const rawApp = String(body.app ?? body.app_slug ?? '').trim();
      appSlug = rawApp ? cleanAppSlug(rawApp) : DEFAULT_APP_SLUG;
      if (!appSlug) return res.status(400).json({ error: 'app 不合法：只能包含字母、数字、- 和 _' });
      const releaseTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'release_apps'")
        .get();
      const exists = releaseTable
        ? !!db.prepare('SELECT 1 FROM release_apps WHERE slug = ?').get(appSlug)
        : appSlug === DEFAULT_APP_SLUG;
      if (!exists) return res.status(404).json({ error: `找不到发布应用: ${appSlug}` });
    }
    const defaultName = scope === 'release' ? `${appSlug} 发布凭证` : '软件上传凭证';
    const name = String(body.name || '').trim().slice(0, 60) || defaultName;
    const now = Date.now();
    let expiresAt;
    if (body.expires_at !== undefined && body.expires_at !== null && body.expires_at !== '') {
      expiresAt = Number(body.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        return res.status(400).json({ error: '有效期必须晚于当前时间' });
      }
      if (expiresAt - now > MAX_DAYS * DAY_MS) {
        return res.status(400).json({ error: `有效期最长 ${MAX_DAYS} 天（10 年）` });
      }
    } else {
      const rawDays = body.days === undefined || body.days === null || body.days === '' ? 30 : Number(body.days);
      if (!Number.isFinite(rawDays) || rawDays <= 0) return res.status(400).json({ error: '有效期天数必须是正数' });
      const days = Math.min(Math.round(rawDays), MAX_DAYS);
      expiresAt = now + days * DAY_MS;
    }
    const token = newToken(scope);
    const info = db
      .prepare(
        'INSERT INTO upload_tokens (name, scope, app_slug, token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(name, scope, appSlug, token, expiresAt, now);
    const row = db.prepare('SELECT * FROM upload_tokens WHERE id = ?').get(Number(info.lastInsertRowid));
    console.log(
      '[upload-token] 创建凭证',
      scope,
      appSlug || '-',
      name,
      `有效期至 ${new Date(expiresAt).toISOString()}`,
    );
    res.json(rowJson(row, now));
  });

  app.delete('/admin/upload-tokens/:id', authMiddleware, (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM upload_tokens WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'upload token not found' });
    db.prepare('DELETE FROM upload_tokens WHERE id = ?').run(id);
    console.log('[upload-token] 删除凭证', row.scope, row.name);
    res.json({ ok: true });
  });

  // ---------- 上传接口用的校验中间件 ----------
  // options.appSlug：发布接口要发布到哪个应用（字符串或从 req 读取的函数）；不传按 Airhand 兼容处理。
  const requireUploadToken = (scope, options = {}) => (req, res, next) => {
    const raw = readToken(req);
    const need = scope === 'release' ? '应用版本发布' : '软件上传';
    if (!raw) {
      return res.status(401).json({
        error: `缺少上传凭证（${need}）：请在管理台创建凭证，并在请求头带 Authorization: Bearer <凭证>`,
      });
    }
    const row = db.prepare('SELECT * FROM upload_tokens WHERE token = ?').get(raw);
    if (!row) {
      return res.status(401).json({ error: '上传凭证无效（可能已被删除，或复制不完整）' });
    }
    if (row.scope !== scope) {
      return res.status(403).json({
        error: `这个凭证是「${SCOPES[row.scope] || row.scope}」用的，不能用于「${need}」，请在对应管理页重新创建`,
      });
    }
    if (scope === 'release') {
      const targetRaw =
        typeof options.appSlug === 'function'
          ? options.appSlug(req)
          : options.appSlug ?? req.query?.app ?? req.query?.app_slug ?? DEFAULT_APP_SLUG;
      const target = cleanAppSlug(targetRaw) || DEFAULT_APP_SLUG;
      const actual = cleanAppSlug(row.app_slug) || DEFAULT_APP_SLUG;
      if (actual !== target) {
        return res.status(403).json({
          error: `这个凭证属于发布应用「${actual}」，不能用于发布应用「${target}」`,
        });
      }
    }
    const now = Date.now();
    if (row.expires_at <= now) {
      return res.status(401).json({ error: '上传凭证已过期，请在管理台重新创建' });
    }
    db.prepare('UPDATE upload_tokens SET last_used_at = ?, used_count = used_count + 1 WHERE id = ?').run(now, row.id);
    req.uploadToken = row;
    next();
  };

  console.log('[upload-token] 上传凭证表就绪');
  return { requireUploadToken };
};
