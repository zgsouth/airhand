// 发布管理：把安装包托管在 account-api 上，客户端从这里查新版、下包。
//
// 设计要点：
//   * 版本比较在服务端做（按 build 号比），客户端只负责把当前版本号传上来，规则不会漂移；
//   * 下载接口支持 Range，安装包几十 MB 起步，断点续传必须有；
//   * /release/* 不需要登录（客户端还没登录也要能查更新），/admin/* 全要登录；
//   * 每个包里存 sha256，客户端下完必须校验。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const multer = require('multer');

/** 允许发布的平台（和客户端里的 platform 常量一致） */
const PLATFORMS = ['windows', 'android', 'macos'];
const CHANNELS = ['stable', 'beta'];

/**
 * 版本号 → 可比较的 build 号，规则和 Android 的 versionCode 一样：
 * 主版本 * 1000000 + 次版本 * 10000 + 修订号 * 100 + 后缀（rc.N → N，正式版 → 99）。
 * 只认 X.Y.Z 和 X.Y.Z-rc.N，别的写法直接报错，免得悄悄按 0 算。
 */
function buildNumber(raw) {
  const v = String(raw || '').trim().replace(/^v/i, '');
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/i);
  if (!m) return null;
  const [, major, minor, patch, rc] = m;
  // 正式版的 suffix 用 99，所以只有 rc 编号要卡在 1..98，不能把 99 也拦掉
  if (rc !== undefined && Number(rc) > 98) return null;
  const suffix = rc === undefined ? 99 : Number(rc);
  const n = Number(major) * 1_000_000 + Number(minor) * 10_000 + Number(patch) * 100 + suffix;
  return n > 0 && n < 2_147_483_647 ? n : null;
}

function humanSize(n) {
  if (n > 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n > 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => h.update(chunk))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

/**
 * 注册发布相关路由。
 * @param {import('express').Express} app
 * @param {{ db: import('better-sqlite3').Database, authMiddleware: Function }} deps
 */
module.exports = function registerReleases(app, { db, authMiddleware }) {
  const dir = process.env.RELEASES_DIR || '/data/releases';
  fs.mkdirSync(dir, { recursive: true });

  // 上传先落到临时目录，算完 sha256 再按 id 改名放正，避免半个文件被当成正式包
  const staging = path.join(dir, '.staging');
  fs.mkdirSync(staging, { recursive: true });

  db.exec(`
    CREATE TABLE IF NOT EXISTS releases (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      platform     TEXT NOT NULL,
      channel      TEXT NOT NULL DEFAULT 'stable',
      version      TEXT NOT NULL,
      build        INTEGER NOT NULL,
      filename     TEXT NOT NULL,
      stored       TEXT NOT NULL,
      size         INTEGER NOT NULL,
      sha256       TEXT NOT NULL,
      notes        TEXT NOT NULL DEFAULT '',
      mandatory    INTEGER NOT NULL DEFAULT 0,
      published    INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      published_at INTEGER
    );
  `);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS releases_platform_version ON releases (platform, channel, version)');

  const upload = multer({
    storage: multer.diskStorage({ destination: staging }),
    limits: { fileSize: 512 * 1024 * 1024 },
  });

  const publicPath = (id, filename) => `/release/${id}/download`;
  const absolute = (p) => (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '') + p;

  const rowJson = (r) => ({
    id: r.id,
    platform: r.platform,
    channel: r.channel,
    version: r.version,
    build: r.build,
    filename: r.filename,
    size: r.size,
    sha256: r.sha256,
    notes: r.notes,
    mandatory: !!r.mandatory,
    published: !!r.published,
    created_at: r.created_at,
    published_at: r.published_at,
    path: publicPath(r.id, r.filename),
    url: absolute(publicPath(r.id, r.filename)),
  });

  // ---------- 客户端：查最新版 ----------
  // current 传当前版本号（0.4.5 / v0.4.5 / 0.4.5-rc.1 都认），不传就返回最新的那条
  app.get('/release/latest', (req, res) => {
    const platform = String(req.query.platform || '').toLowerCase();
    const channel = String(req.query.channel || 'stable').toLowerCase();
    if (!PLATFORMS.includes(platform)) {
      return res.status(400).json({ error: `platform 必须是 ${PLATFORMS.join(' / ')}` });
    }
    if (!CHANNELS.includes(channel)) {
      return res.status(400).json({ error: `channel 必须是 ${CHANNELS.join(' / ')}` });
    }
    const currentRaw = String(req.query.current || '').trim();
    const current = currentRaw ? buildNumber(currentRaw) : 0;
    if (currentRaw && current === null) {
      return res.status(400).json({ error: `看不懂的版本号: ${currentRaw}` });
    }
    const row = db.prepare(`
      SELECT * FROM releases
      WHERE platform = ? AND channel = ? AND published = 1 AND build > ?
      ORDER BY build DESC LIMIT 1
    `).get(platform, channel, current);
    if (!row) return res.sendStatus(204);
    res.json(rowJson(row));
  });

  // ---------- 客户端：下载（支持 Range） ----------
  app.get('/release/:id/download', (req, res) => {
    const row = db.prepare('SELECT * FROM releases WHERE id = ? AND published = 1').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'release not found' });
    const file = path.join(dir, row.stored);
    if (!fs.existsSync(file)) {
      console.error('[release] 文件不见了:', row.stored);
      return res.status(410).json({ error: 'file missing' });
    }
    const size = fs.statSync(file).size;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'application/octet-stream');
    // 让浏览器/客户端按文件名存，Windows 的 setup.exe 和 Android 的 .apk 都靠这个
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
    );

    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m) return res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
      let start = m[1] === '' ? null : Number(m[1]);
      let end = m[2] === '' ? null : Number(m[2]);
      if (start === null && end === null) {
        return res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
      }
      if (start === null) {
        // bytes=-500：最后 500 字节
        start = Math.max(0, size - end);
        end = size - 1;
      } else if (end === null || end >= size) {
        end = size - 1;
      }
      if (start > end || start >= size) {
        return res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      res.setHeader('Content-Length', String(end - start + 1));
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.setHeader('Content-Length', String(size));
    fs.createReadStream(file).pipe(res);
  });

  // ---------- 管理：列表 ----------
  app.get('/admin/releases', authMiddleware, (req, res) => {
    const rows = db.prepare('SELECT * FROM releases ORDER BY published_at DESC, build DESC, id DESC').all();
    res.json(rows.map(rowJson));
  });

  // ---------- 管理：上传 ----------
  app.post('/admin/releases', authMiddleware, upload.single('file'), async (req, res) => {
    const tmp = req.file?.path;
    try {
      if (!req.file) return res.status(400).json({ error: '缺少安装包文件（字段名 file）' });
      const platform = String(req.body.platform || '').toLowerCase();
      const channel = String(req.body.channel || 'stable').toLowerCase();
      const version = String(req.body.version || '').trim().replace(/^v/i, '');
      if (!PLATFORMS.includes(platform)) return res.status(400).json({ error: 'platform 不合法' });
      if (!CHANNELS.includes(channel)) return res.status(400).json({ error: 'channel 不合法' });
      const build = buildNumber(version);
      if (build === null) {
        return res.status(400).json({ error: 'version 必须是 X.Y.Z 或 X.Y.Z-rc.N' });
      }
      const filename = req.file.originalname || `${platform}-${version}`;
      const notes = String(req.body.notes || '').slice(0, 8000);
      const mandatory = req.body.mandatory === '1' || req.body.mandatory === 'true' ? 1 : 0;
      const sha256 = await sha256File(tmp);

      const info = db.prepare(`
        INSERT INTO releases (platform, channel, version, build, filename, stored, size, sha256, notes, mandatory, published, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(platform, channel, version, build, filename, '', req.file.size, sha256, notes, mandatory, Date.now());
      const id = Number(info.lastInsertRowid);
      const stored = `${id}-${filename.replace(/[^\w.\-]+/g, '_')}`.slice(0, 120);
      fs.renameSync(tmp, path.join(dir, stored));
      db.prepare('UPDATE releases SET stored = ? WHERE id = ?').run(stored, id);
      console.log('[release] 上传', platform, version, humanSize(req.file.size), sha256.slice(0, 12));
      res.json(rowJson(db.prepare('SELECT * FROM releases WHERE id = ?').get(id)));
    } catch (e) {
      console.error('[release] 上传失败', e);
      res.status(500).json({ error: String(e.message || e) });
    } finally {
      // 出错时把临时文件清掉，别把 staging 塞满
      if (tmp && fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* 已经 rename 走了 */
        }
      }
    }
  });

  // ---------- 管理：发布 / 撤回 ----------
  app.post('/admin/releases/:id/publish', authMiddleware, (req, res) => {
    const id = Number(req.params.id);
    const on = req.body?.published !== false;
    const row = db.prepare('SELECT * FROM releases WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'release not found' });
    db.prepare('UPDATE releases SET published = ?, published_at = ? WHERE id = ?')
      .run(on ? 1 : 0, on ? Date.now() : null, id);
    console.log('[release]', on ? '发布' : '撤回', row.platform, row.version);
    res.json(rowJson(db.prepare('SELECT * FROM releases WHERE id = ?').get(id)));
  });

  // ---------- 管理：删除（连文件一起） ----------
  app.delete('/admin/releases/:id', authMiddleware, (req, res) => {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM releases WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ error: 'release not found' });
    db.prepare('DELETE FROM releases WHERE id = ?').run(id);
    const file = path.join(dir, row.stored);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    console.log('[release] 删除', row.platform, row.version);
    res.json({ ok: true });
  });

  console.log(`[release] 安装包目录 ${dir}`);
  return { dir, PLATFORMS, CHANNELS, buildNumber };
};

module.exports.buildNumber = buildNumber;
