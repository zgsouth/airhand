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
module.exports = function registerReleases(app, { db, authMiddleware, requireUploadToken }) {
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

  // 更新策略：每个平台一行，客户端启动时读它决定「要不要自动查」「是不是被强制」
  db.exec(`
    CREATE TABLE IF NOT EXISTS release_policy (
      platform       TEXT PRIMARY KEY,
      auto_check     INTEGER NOT NULL DEFAULT 1,
      -- 老字段：现在只在启动时检查，已经不用了，留着不删表
      interval_hours INTEGER NOT NULL DEFAULT 6,
      min_version    TEXT NOT NULL DEFAULT '',
      updated_at     INTEGER NOT NULL DEFAULT 0
    );
  `);
  for (const p of PLATFORMS) {
    db.prepare('INSERT OR IGNORE INTO release_policy (platform, auto_check, interval_hours, min_version) VALUES (?, 1, 6, \'\')').run(p);
  }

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

  // ---------- 客户端：一次拿到「策略 + 有没有新版 + 是否强制」 ----------
  // 客户端启动时调它：policy.auto_check 决定要不要自动查，force 决定要不要挡住使用。
  // 永远返回 200（release 为 null 表示已是最新），省得客户端区分 204。
  const policyOf = (platform) => {
    const row = db.prepare('SELECT * FROM release_policy WHERE platform = ?').get(platform);
    if (!row) return { auto_check: true, min_version: '' };
    // 只在启动时检查，所以没有「间隔」这一项
    return { auto_check: !!row.auto_check, min_version: row.min_version || '' };
  };

  app.get('/release/check', (req, res) => {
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
    const policy = policyOf(platform);
    const minBuild = policy.min_version ? buildNumber(policy.min_version) : null;
    // 这个平台上最新的一条已发布版本（不管比不比当前新）
    const latest = db.prepare(`
      SELECT * FROM releases
      WHERE platform = ? AND channel = ? AND published = 1
      ORDER BY build DESC LIMIT 1
    `).get(platform, channel);
    // 只有「确实有一个够新的包能装」时才强制：否则最低版本设错了会把人锁死在门外，一个能装的都没有
    const force =
      current !== null && minBuild !== null && current < minBuild && !!latest && latest.build >= minBuild;
    const row = current !== null && latest && latest.build > current ? latest : null;
    res.json({ policy, force, release: row ? rowJson(row) : null });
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

  // ---------- 管理：更新策略 ----------
  app.get('/admin/policy', authMiddleware, (req, res) => {
    const rows = db.prepare('SELECT * FROM release_policy ORDER BY platform').all();
    res.json(rows.map((r) => ({
      platform: r.platform,
      auto_check: !!r.auto_check,
      min_version: r.min_version || '',
      updated_at: r.updated_at,
    })));
  });

  app.put('/admin/policy/:platform', authMiddleware, (req, res) => {
    const platform = String(req.params.platform || '').toLowerCase();
    if (!PLATFORMS.includes(platform)) return res.status(400).json({ error: 'platform 不合法' });
    const body = req.body || {};
    const auto = body.auto_check === undefined ? true : !!body.auto_check;
    const minVersion = String(body.min_version || '').trim().replace(/^v/i, '');
    if (minVersion && buildNumber(minVersion) === null) {
      return res.status(400).json({ error: 'min_version 必须留空或写成 X.Y.Z / X.Y.Z-rc.N' });
    }
    db.prepare(`
      INSERT INTO release_policy (platform, auto_check, min_version, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(platform) DO UPDATE SET
        auto_check = excluded.auto_check,
        min_version = excluded.min_version,
        updated_at = excluded.updated_at
    `).run(platform, auto ? 1 : 0, minVersion, Date.now());
    console.log('[release] 策略', platform, auto ? '启动时自动检查' : '仅手动', minVersion || '无最低版本');
    res.json({ platform, auto_check: auto, min_version: minVersion });
  });

  /**
   * 保存上传的安装包并返回记录。
   * `forcedPlatform` 给固定平台的接口用；`publish` 上传完直接发布；
   * `overwrite` 同一平台+通道+版本号已有记录时用新包替换（保留 id，方便同一版本反复构建重发）。
   */
  async function receiveUpload(req, res, { forcedPlatform = '', publish = false, overwrite = false, dmgOnly = false } = {}) {
    const tmp = req.file?.path;
    try {
      if (!req.file) return res.status(400).json({ error: '缺少安装包文件（字段名 file）' });
      const platform = forcedPlatform || String(req.body.platform || '').toLowerCase();
      const channel = String(req.body.channel || 'stable').toLowerCase();
      const version = String(req.body.version || '').trim().replace(/^v/i, '');
      if (!PLATFORMS.includes(platform)) return res.status(400).json({ error: 'platform 不合法' });
      if (!CHANNELS.includes(channel)) return res.status(400).json({ error: 'channel 不合法' });
      const build = buildNumber(version);
      if (build === null) {
        return res.status(400).json({ error: 'version 必须是 X.Y.Z 或 X.Y.Z-rc.N' });
      }
      const filename = req.file.originalname || `${platform}-${version}`;
      if (dmgOnly && !/\.dmg$/i.test(filename)) {
        return res.status(400).json({ error: 'macOS 安装包必须是 .dmg 文件' });
      }
      const notes = String(req.body.notes || '').slice(0, 8000);
      const mandatory = req.body.mandatory === '1' || req.body.mandatory === 'true' ? 1 : 0;
      const sha256 = await sha256File(tmp);
      const now = Date.now();

      const old = overwrite
        ? db.prepare('SELECT * FROM releases WHERE platform = ? AND channel = ? AND version = ?').get(platform, channel, version)
        : null;
      let id;
      if (old) {
        id = old.id;
        const stored = `${id}-${filename.replace(/[^\w.\-]+/g, '_')}`.slice(0, 120);
        fs.renameSync(tmp, path.join(dir, stored));
        if (old.stored && old.stored !== stored) {
          const oldFile = path.join(dir, old.stored);
          if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile);
        }
        db.prepare(`
          UPDATE releases
          SET filename = ?, stored = ?, size = ?, sha256 = ?, notes = ?, mandatory = ?,
              published = ?, published_at = ?
          WHERE id = ?
        `).run(
          filename, stored, req.file.size, sha256, notes, mandatory,
          publish ? 1 : old.published,
          publish ? now : old.published_at,
          id,
        );
      } else {
        const info = db.prepare(`
          INSERT INTO releases (platform, channel, version, build, filename, stored, size, sha256, notes, mandatory, published, created_at, published_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(platform, channel, version, build, filename, '', req.file.size, sha256, notes, mandatory, publish ? 1 : 0, now, publish ? now : null);
        id = Number(info.lastInsertRowid);
        const stored = `${id}-${filename.replace(/[^\w.\-]+/g, '_')}`.slice(0, 120);
        fs.renameSync(tmp, path.join(dir, stored));
        db.prepare('UPDATE releases SET stored = ? WHERE id = ?').run(stored, id);
      }
      console.log('[release]', old ? '替换' : '上传', platform, version, humanSize(req.file.size), sha256.slice(0, 12), publish ? '并发布' : '');
      res.json(rowJson(db.prepare('SELECT * FROM releases WHERE id = ?').get(id)));
    } catch (e) {
      console.error('[release] 上传失败', e);
      if (!res.headersSent) res.status(500).json({ error: String(e.message || e) });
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
  }

  // ---------- 局域网发布：macOS dmg（上传 + 立即发布） ----------
  // build-macos.sh 打包完直接调它，不用登录（构建脚本里没有存密码），所以两道校验：
  //   1. 只认 TCP 对端地址在 192.168.* 的局域网请求；不看 X-Forwarded-For（请求头可以伪造）；
  //   2. 必须带上管理台「发布管理」里创建的上传凭证：Authorization: Bearer <凭证>（或 X-Upload-Token）。
  // 同一版本号重复上传会覆盖旧记录，方便没改版本号时反复构建重发。
  const isLan192 = (addr) => {
    const m = String(addr || '').match(/^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
    if (!m) return false;
    const o = m.slice(1).map(Number);
    return o.every((n) => n >= 0 && n <= 255) && o[0] === 192 && o[1] === 168;
  };
  app.post(
    '/release/publish/macos',
    (req, res, next) => {
      const addr = req.socket.remoteAddress || '';
      if (!isLan192(addr)) {
        console.warn('[release] 拒绝非 192.168 地址的 macOS 发布请求:', addr);
        return res.status(403).json({ error: '这个接口只允许 192.168.* 局域网地址调用' });
      }
      next();
    },
    requireUploadToken('release'),
    upload.single('file'),
    (req, res) => receiveUpload(req, res, { forcedPlatform: 'macos', publish: true, overwrite: true, dmgOnly: true }),
  );

  // ---------- 管理：上传 ----------
  app.post('/admin/releases', authMiddleware, upload.single('file'), (req, res) => receiveUpload(req, res));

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
