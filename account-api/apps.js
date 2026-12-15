// 自研 macOS 软件管理：托管自己的软件安装包，生成可分享的下载页/下载直链。
//
// 和 Airhand 更新机制（releases.js）互不相干，只是共用同一个 account-api、同一份 SQLite 和 /data 卷：
//   * 一份软件一条 apps 记录（名称、slug、简介、详细介绍、官网），可以挂多个版本的安装包（app_files）；
//     description 存 Markdown，公开下载页渲染成 HTML（支持标题/列表/代码块/图片，图片可用 base64 data URL）；
//   * 管理台「软件管理」里上传 / 编辑 / 删除，上传时相同 slug（或同名）会更新简介并追加版本；
//   * POST /apps/upload 是给脚本直接调的上传接口：multipart 一次带上所有信息，和 macOS 发布接口一样
//     只允许 192.168.* 局域网来源、不需要登录，但必须带管理台「软件管理」里创建的上传凭证
//     （请求头 Authorization: Bearer <凭证>，或 X-Upload-Token）；
//   * 公开下载页 GET /app/:slug（HTML），下载直链 GET /app/:slug/download（最新版）或
//     /app/:slug/download/:fileId（指定版本），支持 Range；JSON 列表 GET /apps、GET /apps/:slug。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const multer = require('multer');
const MarkdownIt = require('markdown-it');

// 详细介绍按 Markdown 渲染（下载页展示），禁止原始 HTML（html:false，标签会被转义），
// 链接/图片协议由 markdown-it 校验：http(s)、站内相对路径、data:image/(png|jpeg|gif|webp) 放行，
// javascript: / data:image/svg+xml 等会被丢弃，所以可以放心贴 base64 图片。
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
const defaultLinkOpen =
  md.renderer.rules.link_open || ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx].attrSet('target', '_blank');
  tokens[idx].attrSet('rel', 'noopener noreferrer');
  return defaultLinkOpen(tokens, idx, options, env, self);
};

const MAX_TEXT = 4 * 1024 * 1024; // 详细介绍：Markdown，允许内嵌 base64 图片，放宽到约 400 万字
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function humanSize(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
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

/** 只允许 192.168.* 局域网直连（和 releases.js 的 macOS 发布接口同一规则，不看 X-Forwarded-For） */
function isLan192(addr) {
  const m = String(addr || '').match(/^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  return o.every((n) => n >= 0 && n <= 255) && o[0] === 192 && o[1] === 168;
}

/** slug：小写字母、数字、- 和 _，转成 URL 里能直接用的短横线形式 */
function cleanSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

/** 名称里没有可用的 ASCII 字符（例如纯中文）时，用名称的短哈希当 slug，保证同名每次落到同一条记录 */
function autoSlug(name) {
  const direct = cleanSlug(name);
  if (direct) return direct;
  return 'app-' + crypto.createHash('sha1').update(String(name || '')).digest('hex').slice(0, 8);
}

/** 只放行 http(s) 链接（首页地址会渲染成 <a href>） */
function safeHomepage(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s.slice(0, 500);
  return '';
}

function safeFilename(raw, fallback) {
  const base = path.basename(String(raw || '').replace(/\\/g, '/')).trim();
  return (base || fallback).slice(0, 160);
}

function fmtDate(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 注册软件管理相关路由。
 * @param {import('express').Express} app
 * @param {{ db: import('better-sqlite3').Database, authMiddleware: Function }} deps
 */
module.exports = function registerApps(app, { db, authMiddleware, requireUploadToken }) {
  const dir = process.env.APPS_DIR || '/data/apps';
  fs.mkdirSync(dir, { recursive: true });
  const staging = path.join(dir, '.staging');
  fs.mkdirSync(staging, { recursive: true });

  db.exec(`
    CREATE TABLE IF NOT EXISTS apps (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      slug        TEXT NOT NULL UNIQUE,
      name        TEXT NOT NULL,
      summary     TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      homepage    TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_files (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      app_id     INTEGER NOT NULL,
      version    TEXT NOT NULL DEFAULT '',
      filename   TEXT NOT NULL,
      stored     TEXT NOT NULL,
      size       INTEGER NOT NULL,
      sha256     TEXT NOT NULL,
      notes      TEXT NOT NULL DEFAULT '',
      downloads  INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `);
  db.exec('CREATE INDEX IF NOT EXISTS app_files_app ON app_files (app_id, created_at DESC, id DESC)');

  const upload = multer({
    storage: multer.diskStorage({ destination: staging }),
    limits: { fileSize: 1024 * 1024 * 1024, fieldSize: 8 * 1024 * 1024 }, // 软件包放宽到 1 GB；description 可能带 base64 图片
  });

  const baseUrl = () => (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  // 配了 PUBLIC_BASE_URL 就用它（反代/域名）；没配就用这次请求的 Host，管理台复制出去的链接直接能用
  const originOf = (req) => baseUrl() || `${req.protocol}://${req.get('host')}`;

  const fileJson = (slug, f, origin) => {
    const downloadPath = `/app/${encodeURIComponent(slug)}/download/${f.id}`;
    return {
      id: f.id,
      version: f.version || '',
      filename: f.filename,
      size: f.size,
      sha256: f.sha256,
      notes: f.notes || '',
      downloads: f.downloads || 0,
      created_at: f.created_at,
      download_path: downloadPath,
      download_url: origin + downloadPath,
    };
  };

  const appFiles = (appId) =>
    db.prepare('SELECT * FROM app_files WHERE app_id = ? ORDER BY created_at DESC, id DESC').all(appId);

  const appJson = (row, origin) => {
    const files = appFiles(row.id);
    const latest = files[0] || null;
    const pagePath = `/app/${encodeURIComponent(row.slug)}`;
    const latestPath = latest ? `${pagePath}/download` : null;
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      summary: row.summary || '',
      description: row.description || '',
      homepage: row.homepage || '',
      created_at: row.created_at,
      updated_at: row.updated_at,
      page_path: pagePath,
      page_url: origin + pagePath,
      download_path: latestPath,
      download_url: latestPath ? origin + latestPath : null,
      latest: latest
        ? { ...fileJson(row.slug, latest, origin), download_path: latestPath, download_url: origin + latestPath }
        : null,
      files: files.map((f) => fileJson(row.slug, f, origin)),
    };
  };

  // 管理台用：额外带上服务端渲染好的 Markdown HTML，列表里直接展示完整预览（和下载页同一套渲染/过滤规则）
  const adminJson = (row, origin) => ({
    ...appJson(row, origin),
    description_html: md.render(row.description || ''),
  });

  const findApp = (where, value) => db.prepare(`SELECT * FROM apps WHERE ${where} = ?`).get(value);

  /** 校验/修正 slug：用户填了就用它（必须能清洗出字符），没填按名称自动生成 */
  function resolveSlug(raw, name) {
    const rawText = String(raw || '').trim();
    if (!rawText) return { ok: true, slug: autoSlug(name) };
    const slug = cleanSlug(rawText);
    if (!slug) return { ok: false, error: 'slug 只能包含字母、数字、- 和 _' };
    return { ok: true, slug };
  }

  function pruneFile(stored) {
    if (!stored) return;
    const file = path.join(dir, stored);
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch (e) {
      console.warn('[apps] 删除旧文件失败:', stored, e.message);
    }
  }

  // ---------- 上传（管理台和脚本接口共用） ----------
  async function receiveUpload(req, res) {
    const tmp = req.file?.path;
    try {
      if (!req.file) return res.status(400).json({ error: '缺少安装包文件（字段名 file）' });
      const body = req.body || {};
      const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
      const nameInput = String(body.name || '').trim().slice(0, 120);
      const slugRes = resolveSlug(body.slug, nameInput || req.file.originalname);
      if (!slugRes.ok) return res.status(400).json({ error: slugRes.error });
      const slug = slugRes.slug;

      let row = findApp('slug', slug);
      const now = Date.now();
      if (!row) {
        if (!nameInput) return res.status(400).json({ error: '新软件必须填 name（软件名称）' });
        const info = db
          .prepare(
            `INSERT INTO apps (slug, name, summary, description, homepage, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            slug,
            nameInput,
            String(body.summary ?? '').slice(0, 500),
            String(body.description ?? '').slice(0, MAX_TEXT),
            safeHomepage(body.homepage),
            now,
            now,
          );
        row = findApp('id', Number(info.lastInsertRowid));
      } else {
        // 同一 slug 再传：JSON 里的字段传了才改，没传的保持原样；name 为空也保留原名
        const next = {
          name: nameInput || row.name,
          summary: has('summary') ? String(body.summary ?? '').slice(0, 500) : row.summary,
          description: has('description') ? String(body.description ?? '').slice(0, MAX_TEXT) : row.description,
          homepage: has('homepage') ? safeHomepage(body.homepage) : row.homepage,
          updated_at: now,
        };
        db.prepare('UPDATE apps SET name = ?, summary = ?, description = ?, homepage = ?, updated_at = ? WHERE id = ?').run(
          next.name,
          next.summary,
          next.description,
          next.homepage,
          next.updated_at,
          row.id,
        );
        row = findApp('id', row.id);
      }

      const version = String(body.version || '').trim().replace(/^v/i, '').slice(0, 64);
      const notes = String(body.notes || '').slice(0, 8000);
      const filename = safeFilename(req.file.originalname, `${slug}-${version || 'file'}`);
      const sha256 = await sha256File(tmp);

      // 同一软件 + 同一版本号已经传过：替换旧记录和旧文件（改完东西没升版本号也能重传）
      const old = version
        ? db.prepare('SELECT * FROM app_files WHERE app_id = ? AND version = ? ORDER BY id LIMIT 1').get(row.id, version)
        : null;
      let fileId;
      if (old) {
        fileId = old.id;
        const stored = `${fileId}-${filename.replace(/[^\w.\-]+/g, '_')}`.slice(0, 160);
        fs.renameSync(tmp, path.join(dir, stored));
        if (old.stored && old.stored !== stored) pruneFile(old.stored);
        db.prepare(
          'UPDATE app_files SET filename = ?, stored = ?, size = ?, sha256 = ?, notes = ?, created_at = ? WHERE id = ?',
        ).run(filename, stored, req.file.size, sha256, notes, now, fileId);
      } else {
        const info = db
          .prepare(
            `INSERT INTO app_files (app_id, version, filename, stored, size, sha256, notes, created_at)
             VALUES (?, ?, ?, '', ?, ?, ?, ?)`,
          )
          .run(row.id, version, filename, req.file.size, sha256, notes, now);
        fileId = Number(info.lastInsertRowid);
        const stored = `${fileId}-${filename.replace(/[^\w.\-]+/g, '_')}`.slice(0, 160);
        fs.renameSync(tmp, path.join(dir, stored));
        db.prepare('UPDATE app_files SET stored = ? WHERE id = ?').run(stored, fileId);
      }

      console.log(
        '[apps]',
        old ? '替换' : '上传',
        `${row.name}(${row.slug})`,
        version || '(无版本号)',
        filename,
        humanSize(req.file.size),
        sha256.slice(0, 12),
      );
      res.json(appJson(findApp('id', row.id), originOf(req)));
    } catch (e) {
      console.error('[apps] 上传失败', e);
      if (!res.headersSent) res.status(500).json({ error: String(e.message || e) });
    } finally {
      if (tmp && fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* 已经 rename 走了 */
        }
      }
    }
  }

  // ---------- 公开接口：JSON ----------
  app.get('/apps', (req, res) => {
    const rows = db.prepare('SELECT * FROM apps ORDER BY updated_at DESC, id DESC').all();
    const origin = originOf(req);
    res.json(rows.map((r) => appJson(r, origin)));
  });

  app.get('/apps/:slug', (req, res) => {
    const row = findApp('slug', cleanSlug(req.params.slug) || String(req.params.slug || ''));
    if (!row) return res.status(404).json({ error: 'app not found' });
    res.json(appJson(row, originOf(req)));
  });

  // ---------- 公开接口：下载 ----------
  function sendDownload(req, res, row, file) {
    if (!file) return res.status(404).json({ error: 'file not found' });
    const abs = path.join(dir, file.stored);
    if (!fs.existsSync(abs)) {
      console.error('[apps] 文件不见了:', file.stored);
      return res.status(410).json({ error: 'file missing' });
    }
    const size = fs.statSync(abs).size;
    if (req.method === 'GET') {
      db.prepare('UPDATE app_files SET downloads = downloads + 1 WHERE id = ?').run(file.id);
    }
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m) return res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
      let start = m[1] === '' ? null : Number(m[1]);
      let end = m[2] === '' ? null : Number(m[2]);
      if (start === null && end === null) return res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
      if (start === null) {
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
      res.setHeader('Content-Length', end - start + 1);
      fs.createReadStream(abs, { start, end }).pipe(res);
      return;
    }
    res.setHeader('Content-Length', size);
    fs.createReadStream(abs).pipe(res);
  }

  app.get('/app/:slug/download', (req, res) => {
    const row = findApp('slug', String(req.params.slug || ''));
    if (!row) return res.status(404).json({ error: 'app not found' });
    const files = appFiles(row.id);
    sendDownload(req, res, row, files[0]);
  });

  app.get('/app/:slug/download/:fileId', (req, res) => {
    const row = findApp('slug', String(req.params.slug || ''));
    if (!row) return res.status(404).json({ error: 'app not found' });
    const file = db.prepare('SELECT * FROM app_files WHERE id = ? AND app_id = ?').get(Number(req.params.fileId), row.id);
    sendDownload(req, res, row, file);
  });

  // ---------- 公开下载页（HTML） ----------
  app.get('/app/:slug', (req, res) => {
    const row = findApp('slug', String(req.params.slug || ''));
    if (!row) {
      res.status(404).type('html').send(`<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><title>未找到软件</title><body style="font:16px -apple-system,'Segoe UI','Microsoft YaHei',sans-serif;padding:48px;text-align:center;color:#1b2333"><h1>未找到这个软件</h1><p><a href="/apps">查看全部软件</a></p></body></html>`);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(renderPage(appJson(row, originOf(req))));
  });

  // ---------- 管理接口（Bearer 登录） ----------
  app.get('/admin/apps', authMiddleware, (req, res) => {
    const rows = db.prepare('SELECT * FROM apps ORDER BY updated_at DESC, id DESC').all();
    const origin = originOf(req);
    res.json(rows.map((r) => adminJson(r, origin)));
  });

  // 管理台编辑详细介绍时的实时预览：Markdown → HTML，渲染和过滤规则与公开下载页完全一致
  app.post('/admin/markdown', authMiddleware, (req, res) => {
    const text = String((req.body || {}).text ?? '').slice(0, MAX_TEXT);
    res.json({ html: md.render(text) });
  });

  // 管理台上传：和脚本接口走同一套逻辑，不限制来源（已经过 Bearer 鉴权）
  app.post('/admin/apps', authMiddleware, upload.single('file'), receiveUpload);

  app.put('/admin/apps/:id', authMiddleware, (req, res) => {
    const id = Number(req.params.id);
    const row = findApp('id', id);
    if (!row) return res.status(404).json({ error: 'app not found' });
    const body = req.body || {};
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    const name = has('name') ? String(body.name || '').trim().slice(0, 120) : row.name;
    if (!name) return res.status(400).json({ error: 'name 不能为空' });
    const slugRes = resolveSlug(has('slug') ? body.slug : row.slug, name);
    if (!slugRes.ok) return res.status(400).json({ error: slugRes.error });
    const clash = findApp('slug', slugRes.slug);
    if (clash && clash.id !== id) return res.status(409).json({ error: `slug「${slugRes.slug}」已被其它软件使用` });
    db.prepare('UPDATE apps SET slug = ?, name = ?, summary = ?, description = ?, homepage = ?, updated_at = ? WHERE id = ?').run(
      slugRes.slug,
      name,
      has('summary') ? String(body.summary ?? '').slice(0, 500) : row.summary,
      has('description') ? String(body.description ?? '').slice(0, MAX_TEXT) : row.description,
      has('homepage') ? safeHomepage(body.homepage) : row.homepage,
      Date.now(),
      id,
    );
    res.json(adminJson(findApp('id', id), originOf(req)));
  });

  app.delete('/admin/apps/:id', authMiddleware, (req, res) => {
    const id = Number(req.params.id);
    const row = findApp('id', id);
    if (!row) return res.status(404).json({ error: 'app not found' });
    const files = db.prepare('SELECT stored FROM app_files WHERE app_id = ?').all(id);
    db.prepare('DELETE FROM app_files WHERE app_id = ?').run(id);
    db.prepare('DELETE FROM apps WHERE id = ?').run(id);
    for (const f of files) pruneFile(f.stored);
    console.log('[apps] 删除软件', row.name, row.slug);
    res.json({ ok: true });
  });

  app.delete('/admin/apps/:id/files/:fileId', authMiddleware, (req, res) => {
    const id = Number(req.params.id);
    const fileId = Number(req.params.fileId);
    const row = findApp('id', id);
    if (!row) return res.status(404).json({ error: 'app not found' });
    const file = db.prepare('SELECT * FROM app_files WHERE id = ? AND app_id = ?').get(fileId, id);
    if (!file) return res.status(404).json({ error: 'file not found' });
    db.prepare('DELETE FROM app_files WHERE id = ?').run(fileId);
    db.prepare('UPDATE apps SET updated_at = ? WHERE id = ?').run(Date.now(), id);
    pruneFile(file.stored);
    console.log('[apps] 删除版本', row.name, file.version || file.filename);
    res.json(appJson(findApp('id', id), originOf(req)));
  });

  // ---------- 脚本上传接口：一次带上所有信息 ----------
  // 和 macOS 发布接口一样：不登录（脚本里没有密码），两道校验：
  //   1. 只允许 192.168.* 局域网直连；
  //   2. 必须带管理台「软件管理」里创建的上传凭证：Authorization: Bearer <凭证>（或 X-Upload-Token）。
  // multipart 字段：file（必填）、name、slug、version、summary、description、homepage、notes。
  // slug 相同会更新信息并追加版本；同一版本号重传则替换旧文件。
  app.post(
    '/apps/upload',
    (req, res, next) => {
      const addr = req.socket.remoteAddress || '';
      if (!isLan192(addr)) {
        console.warn('[apps] 拒绝非 192.168 地址的上传请求:', addr);
        return res.status(403).json({ error: '这个接口只允许 192.168.* 局域网地址调用' });
      }
      next();
    },
    requireUploadToken('apps'),
    upload.single('file'),
    receiveUpload,
  );

  console.log(`[apps] 软件目录 ${dir}`);
  return { dir };
};

// ---------- 公开下载页模板 ----------
function renderPage(app) {
  const latest = app.latest;
  const files = app.files || [];
  const safeHref = /^https?:\/\//i.test(app.homepage || '') ? app.homepage : '';
  const rows = files
    .map((f) => {
      const ver = f.version ? `v${esc(f.version)}` : '未标版本';
      const notes = f.notes ? `<div class="notes">${esc(f.notes)}</div>` : '';
      return `<tr>
        <td><strong>${ver}</strong>${notes}</td>
        <td class="nowrap">${esc(f.filename)}</td>
        <td class="nowrap">${humanSize(f.size)}</td>
        <td class="nowrap">${esc(fmtDate(f.created_at))}</td>
        <td class="nowrap"><a class="small-link" href="/app/${encodeURIComponent(app.slug)}/download/${f.id}">下载</a></td>
      </tr>`;
    })
    .join('');

  const versionBadge = latest && latest.version ? `<span class="badge">v${esc(latest.version)}</span>` : '';
  const downloadBtn = latest
    ? `<a class="btn" href="/app/${encodeURIComponent(app.slug)}/download">下载安装包</a>
       <span class="meta">${humanSize(latest.size)} · ${esc(latest.filename)}</span>`
    : `<span class="meta">暂未上传安装包</span>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(app.name)}</title>
<style>
  :root { color-scheme: light; --line:#e4e8f0; --ink:#1b2333; --dim:#6b7688; --brand:#2f6ee6; --bg:#f6f8fb; }
  * { box-sizing: border-box; }
  body { margin:0; padding:0 18px 64px; background:var(--bg); color:var(--ink);
    font:15px/1.65 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 820px; margin: 0 auto; }
  .hero { display:flex; align-items:center; gap:16px; padding:36px 0 20px; }
  .icon { width:64px; height:64px; border-radius:16px; background:#fff; border:1px solid var(--line);
    display:grid; place-items:center; font-size:30px; flex:none; box-shadow:0 4px 16px rgba(30,50,90,.06); }
  h1 { margin:0; font-size:26px; letter-spacing:.2px; }
  .summary { margin:4px 0 0; color:var(--dim); font-size:15px; }
  .card { background:#fff; border:1px solid var(--line); border-radius:14px; padding:20px 22px; margin-top:16px;
    box-shadow:0 4px 18px rgba(30,50,90,.04); }
  .download-row { display:flex; flex-wrap:wrap; align-items:center; gap:14px; }
  .btn { display:inline-block; padding:11px 22px; border-radius:10px; background:var(--brand); color:#fff;
    text-decoration:none; font-weight:600; font-size:15px; }
  .btn:hover { filter:brightness(1.06); }
  .meta { color:var(--dim); font-size:13px; }
  .badge { display:inline-block; margin-left:8px; padding:1px 8px; border-radius:999px; background:#eef3ff;
    color:var(--brand); font-size:12px; vertical-align:middle; }
  h2 { font-size:15px; margin:0 0 10px; }
  .md { color:#2b3446; word-break:break-word; overflow-wrap:anywhere; }
  .md > :first-child { margin-top:0; }
  .md > :last-child { margin-bottom:0; }
  .md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { margin:18px 0 8px; line-height:1.35; color:var(--ink); }
  .md h1 { font-size:21px; } .md h2 { font-size:18px; } .md h3 { font-size:16px; } .md h4, .md h5, .md h6 { font-size:15px; }
  .md p { margin:10px 0; }
  .md ul, .md ol { margin:10px 0; padding-left:22px; }
  .md li { margin:4px 0; }
  .md a { color:var(--brand); text-decoration:none; }
  .md a:hover { text-decoration:underline; }
  .md img { max-width:100%; height:auto; border-radius:10px; border:1px solid var(--line); display:block; margin:12px 0; }
  .md code { font:12.5px/1.5 ui-monospace, Consolas, monospace; background:#f2f5fa; padding:1px 5px; border-radius:5px; }
  .md pre { background:#f6f8fc; border:1px solid var(--line); border-radius:10px; padding:12px 14px; overflow-x:auto; margin:12px 0; }
  .md pre code { background:none; padding:0; font-size:12.5px; }
  .md blockquote { margin:12px 0; padding:6px 14px; border-left:3px solid #c9d6ee; background:#f8faff; color:#4a5568; border-radius:0 8px 8px 0; }
  .md table { margin:12px 0; border:1px solid #e8edf5; }
  .md th, .md td { border:1px solid #e8edf5; padding:7px 10px; }
  .md hr { border:0; border-top:1px solid var(--line); margin:18px 0; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:9px 8px; border-bottom:1px solid #f0f3f8; vertical-align:top; }
  th { color:var(--dim); font-weight:500; white-space:nowrap; }
  tr:last-child td { border-bottom:0; }
  .nowrap { white-space:nowrap; }
  .small-link { color:var(--brand); text-decoration:none; }
  .small-link:hover { text-decoration:underline; }
  .notes { color:var(--dim); font-size:12px; white-space:pre-wrap; margin-top:2px; }
  code.sha { font:12px/1.5 ui-monospace, Consolas, monospace; color:var(--dim); word-break:break-all; }
  footer { margin-top:26px; color:var(--dim); font-size:12px; text-align:center; }
  a.home { color:var(--brand); text-decoration:none; }
  @media (max-width: 560px) { .hero { padding-top:24px; } h1 { font-size:22px; } .card { padding:16px; } }
</style>
</head>
<body>
<main>
  <div class="hero">
    <div class="icon">&#63743;</div>
    <div>
      <h1>${esc(app.name)}${versionBadge}</h1>
      ${app.summary ? `<p class="summary">${esc(app.summary)}</p>` : ''}
    </div>
  </div>

  <div class="card">
    <div class="download-row">
      ${downloadBtn}
    </div>
    ${latest && latest.sha256 ? `<p class="meta" style="margin:12px 0 0">SHA-256：<code class="sha">${esc(latest.sha256)}</code></p>` : ''}
    ${safeHref ? `<p class="meta" style="margin:8px 0 0">官网：<a class="home" href="${esc(safeHref)}" target="_blank" rel="noopener noreferrer">${esc(safeHref)}</a></p>` : ''}
  </div>

  ${app.description ? `<div class="card"><h2>软件介绍</h2><div class="md">${md.render(app.description)}</div></div>` : ''}

  ${files.length ? `<div class="card">
    <h2>所有版本</h2>
    <table>
      <thead><tr><th>版本</th><th>文件</th><th>大小</th><th>上传时间</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>` : ''}

  <footer>macOS 软件下载 · 由自建服务提供</footer>
</main>
</body>
</html>`;
}
