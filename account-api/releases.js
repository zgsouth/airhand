// 发布管理：按应用托管安装包，客户端从自己的应用空间里查新版、下包。
//
// 设计要点：
//   * 每个发布应用用 slug 隔离：版本、通道、更新策略、上传凭证互不影响；不传 app 时兼容原 Airhand；
//   * 版本比较在服务端做（按 build 号比），客户端只负责把当前版本号传上来，规则不会漂移；
//   * 下载接口支持 Range，安装包几十 MB 起步，断点续传必须有；
//   * /release/* 查询不登录也能用，/admin/* 要登录；
//   * 每个包里存 sha256，客户端下完必须校验。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const multer = require('multer');
const { DEFAULT_PLATFORMS, normalizePlatform } = require('./platforms');

const DEFAULT_APP_SLUG = 'airhand';
const DEFAULT_APP_NAME = 'Airhand';
/** 允许发布的 OS 平台（客户端平台字段和版本规则一致） */
const PLATFORMS = DEFAULT_PLATFORMS;
const CHANNELS = ['stable', 'beta'];
/** 内置发布应用：首次启动自动初始化，已有空字段会补齐，不允许在管理台误删 */
const BUILTIN_RELEASE_APPS = [
  {
    slug: DEFAULT_APP_SLUG,
    name: DEFAULT_APP_NAME,
    summary: '高性能、低延迟的远程桌面：QUIC 传输、硬件编解码、最高 120 fps。',
    description: 'Airhand 同一个程序既是被控端也是控制端，支持 Windows、macOS、Linux、Android 和 iOS。',
    bundle_id: 'app.airhand.client',
    homepage: 'https://github.com/zgsouth/airhand',
    platforms: 'windows,macos,linux,android,ios',
    default_platform: 'windows',
    version_hint: '',
  },
  {
    slug: 'rightmate',
    name: '右键助手',
    summary: '让访达右键菜单变强：新建文件、发送到、常用目录、自定义图标、校验值与隔空投送等。',
    description: '右键助手 RightMate 是 macOS 访达右键菜单增强工具，支持在终端打开目录、刷新访达、查看文件简介、创建替身和批量处理等操作。要求 macOS 13.0 及以上，当前安装包面向 Apple Silicon。',
    bundle_id: 'com.rightmate.app',
    homepage: '',
    platforms: 'macos',
    default_platform: 'macos',
    version_hint: '1.1.0',
  },
  {
    slug: 'cututils',
    name: 'CutUtils',
    summary: '原生 macOS 菜单栏截图与标注工具，支持区域、窗口和整屏截图，选区完成后原位标注。',
    description: 'CutUtils 是原生 macOS 菜单栏截图与标注工具，支持区域截图、窗口截图和当前屏幕截图。选区完成后画面在原位冻结，可用箭头、矩形、椭圆、画笔、高亮、文字和马赛克标注，并支持撤销/重做、复制图片位图或保存路径、按年月自动归档和开机自启。要求 macOS 13.0 及以上，当前安装包面向 Apple Silicon。',
    bundle_id: 'com.zgsouth.cututils',
    homepage: '',
    platforms: 'macos',
    default_platform: 'macos',
    version_hint: '1.0.0',
  },
];
const BUILTIN_APP_SLUGS = new Set(BUILTIN_RELEASE_APPS.map((app) => app.slug));

/** 应用/平台标识：小写字母、数字、- 和 _，URL 里可直接用 */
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

/** 名称里没有可用的 ASCII 字符时，用名称的短哈希当 slug，保证同名落到同一应用 */
function autoSlug(name) {
  const direct = cleanSlug(name);
  if (direct) return direct;
  return 'app-' + crypto.createHash('sha1').update(String(name || '')).digest('hex').slice(0, 8);
}

function cleanPlatform(raw) {
  return normalizePlatform(raw);
}

function parsePlatforms(raw, fallback = PLATFORMS) {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,\s]+/)
      : fallback;
  const picked = [];
  for (const value of values) {
    const platform = cleanPlatform(value);
    if (platform && !picked.includes(platform)) picked.push(platform);
  }
  return picked.length ? picked : [...fallback];
}

function platformsOf(row) {
  return parsePlatforms(row?.platforms || '', PLATFORMS);
}

function defaultPlatformOf(row) {
  const platforms = platformsOf(row);
  const wanted = cleanPlatform(row?.default_platform);
  return wanted && platforms.includes(wanted) ? wanted : platforms[0];
}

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

/** 构建 ID 只用于判断“同版本内容是否变了”，不参与版本大小排序 */
function cleanBuildId(raw) {
  return String(firstValue(raw) ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._:-]/g, '')
    .slice(0, 128);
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

const firstValue = (v) => (Array.isArray(v) ? v[0] : v);

/**
 * 注册发布相关路由。
 * @param {import('express').Express} app
 * @param {{ db: import('./db').Database, authMiddleware: Function, requireUploadToken: Function }} deps
 */
module.exports = async function registerReleases(app, { db, authMiddleware, requireUploadToken }) {
  const T = db.tables;
  const dir = process.env.RELEASES_DIR || '/data/releases';
  fs.mkdirSync(dir, { recursive: true });

  // 上传先落到临时目录，算完 sha256 再按 id 改名放正，避免半个文件被当成正式包
  const staging = path.join(dir, '.staging');
  fs.mkdirSync(staging, { recursive: true });

  const seedNow = Date.now();
  for (const app of BUILTIN_RELEASE_APPS) {
    await db.run(`
      INSERT IGNORE INTO ${T.release_apps}
        (slug, name, summary, description, bundle_id, homepage, platforms,
         default_platform, version_hint, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      app.slug,
      app.name,
      app.summary,
      app.description,
      app.bundle_id,
      app.homepage,
      app.platforms,
      app.default_platform,
      app.version_hint,
      seedNow,
      seedNow,
    ]);
    await db.run(`
      UPDATE ${T.release_apps} SET
        summary = CASE WHEN summary = '' THEN ? ELSE summary END,
        description = CASE WHEN description = '' THEN ? ELSE description END,
        bundle_id = CASE WHEN bundle_id = '' THEN ? ELSE bundle_id END,
        homepage = CASE WHEN homepage = '' THEN ? ELSE homepage END,
        platforms = CASE WHEN TRIM(platforms) = '' THEN ? ELSE platforms END,
        default_platform = CASE WHEN TRIM(default_platform) = '' THEN ? ELSE default_platform END,
        version_hint = CASE WHEN version_hint = '' THEN ? ELSE version_hint END
      WHERE slug = ?
    `, [
      app.summary,
      app.description,
      app.bundle_id,
      app.homepage,
      app.platforms,
      app.default_platform,
      app.version_hint,
      app.slug,
    ]);
  }
  const defaultApp = await db.get(
    `SELECT * FROM ${T.release_apps} WHERE slug = ?`,
    [DEFAULT_APP_SLUG],
  );
  if (!defaultApp) throw new Error('Airhand 默认发布应用初始化失败');

  const seedPolicies = async (runner, appId, platforms = PLATFORMS) => {
    const now = Date.now();
    for (const platform of platforms) {
      await runner.run(`
        INSERT IGNORE INTO ${T.release_policy}
          (app_id, platform, auto_check, interval_hours, min_version, updated_at)
        VALUES (?, ?, 1, 6, '', ?)
      `, [appId, platform, now]);
    }
  };
  for (const row of await db.all(`SELECT * FROM ${T.release_apps}`)) {
    await seedPolicies(db, row.id, platformsOf(row));
  }

  const upload = multer({
    storage: multer.diskStorage({ destination: staging }),
    limits: { fileSize: 512 * 1024 * 1024 },
  });

  const publicPath = (id) => `/release/${id}/download`;
  const absolute = (p) => (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '') + p;
  const findAppById = (id) => db.get(
    `SELECT * FROM ${T.release_apps} WHERE id = ?`,
    [id],
  );
  const findAppBySlug = (slug) => db.get(
    `SELECT * FROM ${T.release_apps} WHERE slug = ?`,
    [slug],
  );

  const appJson = (r) => ({
    id: Number(r.id),
    slug: r.slug,
    name: r.name,
    summary: r.summary || '',
    description: r.description || '',
    bundle_id: r.bundle_id || '',
    homepage: r.homepage || '',
    platforms: platformsOf(r),
    default_platform: defaultPlatformOf(r),
    version_hint: r.version_hint || '',
    is_default: r.slug === DEFAULT_APP_SLUG,
    is_builtin: BUILTIN_APP_SLUGS.has(r.slug),
    release_count: Number(r.release_count || 0),
    published_count: Number(r.published_count || 0),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  });

  const appRows = () => db.all(`
    SELECT a.*,
      (SELECT COUNT(*) FROM ${T.releases} r WHERE r.app_id = a.id) AS release_count,
      (SELECT COUNT(*) FROM ${T.releases} r WHERE r.app_id = a.id AND r.published = 1) AS published_count
    FROM ${T.release_apps} a
    ORDER BY CASE WHEN a.slug = ? THEN 0 ELSE 1 END, LOWER(a.name), a.id
  `, [DEFAULT_APP_SLUG]);

  async function resolveAppSlug(raw, fallback = DEFAULT_APP_SLUG) {
    const text = String(firstValue(raw) ?? '').trim();
    const slug = text ? cleanSlug(text) : fallback;
    if (!slug) {
      return { ok: false, status: 400, error: 'app 不合法：只能包含字母、数字、- 和 _' };
    }
    const app = await findAppBySlug(slug);
    if (!app) return { ok: false, status: 404, error: `找不到发布应用: ${slug}` };
    return { ok: true, app };
  }

  /** 请求里没带 app 时默认 Airhand，保持旧接口完全兼容 */
  function appFor(req, fallback = DEFAULT_APP_SLUG) {
    const query = firstValue(req.query?.app ?? req.query?.app_slug);
    const body = firstValue(req.body?.app ?? req.body?.app_slug);
    const raw = query !== undefined && String(query).trim() !== '' ? query : body;
    return resolveAppSlug(raw, fallback);
  }

  async function appIfProvided(req) {
    const query = firstValue(req.query?.app ?? req.query?.app_slug);
    const body = firstValue(req.body?.app ?? req.body?.app_slug);
    const raw = query !== undefined && String(query).trim() !== '' ? query : body;
    if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: true, app: null };
    return resolveAppSlug(raw, '');
  }

  const releaseSelect = `
    SELECT r.*, a.slug AS app_slug, a.name AS app_name
    FROM ${T.releases} r
    JOIN ${T.release_apps} a ON a.id = r.app_id
  `;
  const releaseById = (id) => db.get(
    `${releaseSelect} WHERE r.id = ?`,
    [id],
  );

  const rowJson = (r) => ({
    id: Number(r.id),
    app_id: Number(r.app_id),
    app_slug: r.app_slug,
    app_name: r.app_name,
    platform: r.platform,
    channel: r.channel,
    version: r.version,
    build: Number(r.build),
    build_id: r.build_id || '',
    filename: r.filename,
    size: Number(r.size),
    sha256: r.sha256,
    notes: r.notes,
    mandatory: !!Number(r.mandatory),
    published: !!Number(r.published),
    created_at: Number(r.created_at),
    published_at: r.published_at == null ? null : Number(r.published_at),
    path: publicPath(r.id),
    url: absolute(publicPath(r.id)),
  });

  // ---------- 应用 ----------
  // 公开应用目录，方便通用客户端选择自己的 app；版本和策略仍需带 app 查询。
  app.get('/release/apps', async (req, res) => {
    res.json((await appRows()).map(appJson));
  });

  app.get('/admin/release-apps', authMiddleware, async (req, res) => {
    res.json((await appRows()).map(appJson));
  });

  app.post('/admin/release-apps', authMiddleware, async (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'name 必填（应用名称）' });
    const rawSlug = String(req.body?.slug || '').trim();
    const slug = rawSlug ? cleanSlug(rawSlug) : autoSlug(name);
    if (!slug) {
      return res.status(400).json({ error: 'slug 不合法：只能包含字母、数字、- 和 _' });
    }
    if (await findAppBySlug(slug)) {
      return res.status(409).json({ error: `应用标识已存在: ${slug}` });
    }
    const summary = String(req.body?.summary ?? '').trim().slice(0, 500);
    const description = String(req.body?.description ?? '').trim().slice(0, 8000);
    const bundleId = String(req.body?.bundle_id ?? '').trim().slice(0, 120);
    const rawHomepage = String(req.body?.homepage ?? '').trim();
    const homepage = /^https?:\/\//i.test(rawHomepage) ? rawHomepage.slice(0, 500) : '';
    const platforms = parsePlatforms(req.body?.platforms, PLATFORMS);
    const requestedDefault = cleanPlatform(req.body?.default_platform);
    const defaultPlatform = platforms.includes(requestedDefault) ? requestedDefault : platforms[0];
    const versionHint = String(req.body?.version_hint ?? '').trim().slice(0, 64);
    const now = Date.now();
    let id;
    try {
      id = await db.transaction(async (tx) => {
        const info = await tx.run(`
          INSERT INTO ${T.release_apps}
            (slug, name, summary, description, bundle_id, homepage, platforms,
             default_platform, version_hint, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          slug,
          name,
          summary,
          description,
          bundleId,
          homepage,
          platforms.join(','),
          defaultPlatform,
          versionHint,
          now,
          now,
        ]);
        const newId = info.insertId;
        await seedPolicies(tx, newId, platforms);
        return newId;
      });
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: `应用标识已存在: ${slug}` });
      }
      throw e;
    }
    console.log('[release] 新增应用', name, slug);
    res.json(appJson(await findAppById(id)));
  });

  app.delete('/admin/release-apps/:id', authMiddleware, async (req, res) => {
    const id = Number(req.params.id);
    const row = await findAppById(id);
    if (!row) return res.status(404).json({ error: '发布应用不存在' });
    if (BUILTIN_APP_SLUGS.has(row.slug)) {
      return res.status(400).json({ error: '内置发布应用不能删除' });
    }
    const releases = await db.all(
      `SELECT \`stored\` FROM ${T.releases} WHERE app_id = ?`,
      [id],
    );
    await db.transaction(async (tx) => {
      await tx.run(`DELETE FROM ${T.release_policy} WHERE app_id = ?`, [id]);
      await tx.run(`DELETE FROM ${T.releases} WHERE app_id = ?`, [id]);
      await tx.run(`DELETE FROM ${T.release_apps} WHERE id = ?`, [id]);
      await tx.run(
        `DELETE FROM ${T.upload_tokens} WHERE scope = 'release' AND app_slug = ?`,
        [row.slug],
      );
    });
    for (const release of releases) {
      const file = path.join(dir, release.stored);
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } catch (e) {
        console.warn('[release] 删除应用文件失败:', release.stored, e.message);
      }
    }
    console.log('[release] 删除应用', row.name, row.slug, `版本数=${releases.length}`);
    res.json({ ok: true, deleted_releases: releases.length });
  });

  // ---------- 客户端：查最新版 ----------
  // current 传当前版本号（0.4.5 / v0.4.5 / 0.4.5-rc.1 都认），不传就返回最新的那条
  app.get('/release/latest', async (req, res) => {
    const found = await appFor(req);
    if (!found.ok) return res.status(found.status).json({ error: found.error });
    const platform = normalizePlatform(req.query.platform);
    const channel = String(req.query.channel || 'stable').toLowerCase();
    if (!platform) {
      return res.status(400).json({ error: 'platform 不合法' });
    }
    if (!CHANNELS.includes(channel)) {
      return res.status(400).json({ error: `channel 必须是 ${CHANNELS.join(' / ')}` });
    }
    const currentRaw = String(req.query.current || '').trim();
    const current = currentRaw ? buildNumber(currentRaw) : 0;
    if (currentRaw && current === null) {
      return res.status(400).json({ error: `看不懂的版本号: ${currentRaw}` });
    }
    const currentBuildId = cleanBuildId(req.query.build_id ?? req.query.buildId);
    const latest = await db.get(`
      ${releaseSelect}
      WHERE r.app_id = ? AND r.platform = ? AND r.channel = ? AND r.published = 1
      ORDER BY r.build DESC, r.published_at DESC, r.id DESC LIMIT 1
    `, [found.app.id, platform, channel]);
    const sameVersionDifferentBuild =
      !!latest && latest.build_id && latest.build_id !== currentBuildId;
    const row = latest && latest.build > current
      ? latest
      : (latest && latest.build === current && sameVersionDifferentBuild ? latest : null);
    if (!row) return res.sendStatus(204);
    res.json(rowJson(row));
  });

  // ---------- 客户端：一次拿到「策略 + 有没有新版 + 是否强制」 ----------
  // 客户端启动时调它：policy.auto_check 决定要不要自动查，force 决定要不要挡住使用。
  // 永远返回 200（release 为 null 表示已是最新），省得客户端区分 204。
  const policyOf = async (appId, platform) => {
    const row = await db.get(
      `SELECT * FROM ${T.release_policy} WHERE app_id = ? AND platform = ?`,
      [appId, platform],
    );
    if (!row) return { auto_check: true, min_version: '' };
    // 只在启动时检查，所以没有「间隔」这一项
    return { auto_check: !!row.auto_check, min_version: row.min_version || '' };
  };

  app.get('/release/check', async (req, res) => {
    const found = await appFor(req);
    if (!found.ok) return res.status(found.status).json({ error: found.error });
    const platform = normalizePlatform(req.query.platform);
    const channel = String(req.query.channel || 'stable').toLowerCase();
    if (!platform) {
      return res.status(400).json({ error: 'platform 不合法' });
    }
    if (!CHANNELS.includes(channel)) {
      return res.status(400).json({ error: `channel 必须是 ${CHANNELS.join(' / ')}` });
    }
    const currentRaw = String(req.query.current || '').trim();
    const current = currentRaw ? buildNumber(currentRaw) : 0;
    if (currentRaw && current === null) {
      return res.status(400).json({ error: `看不懂的版本号: ${currentRaw}` });
    }
    const currentBuildId = cleanBuildId(req.query.build_id ?? req.query.buildId);
    const policy = await policyOf(found.app.id, platform);
    const minBuild = policy.min_version ? buildNumber(policy.min_version) : null;
    // 这个应用 + 平台上最新的一条已发布版本（不管比不比当前新）
    const latest = await db.get(`
      ${releaseSelect}
      WHERE r.app_id = ? AND r.platform = ? AND r.channel = ? AND r.published = 1
      ORDER BY r.build DESC LIMIT 1
    `, [found.app.id, platform, channel]);
    // 只有「确实有一个够新的包能装」时才强制：否则最低版本设错了会把人锁死在门外，一个能装的都没有
    const force =
      current !== null && minBuild !== null && current < minBuild
      && !!latest && Number(latest.build) >= minBuild;
    const sameVersionDifferentBuild =
      !!latest && latest.build_id && latest.build_id !== currentBuildId;
    const newerVersion = current !== null && latest && Number(latest.build) > current;
    const sameVersionUpdate = current !== null
      && latest
      && Number(latest.build) === current
      && sameVersionDifferentBuild;
    const row = newerVersion || sameVersionUpdate ? latest : null;
    res.json({ policy, force, release: row ? rowJson(row) : null });
  });

  // ---------- 客户端：下载（支持 Range） ----------
  app.get('/release/:id/download', async (req, res) => {
    const row = await db.get(
      `${releaseSelect} WHERE r.id = ? AND r.published = 1`,
      [Number(req.params.id)],
    );
    if (!row) return res.status(404).json({ error: 'release not found' });
    if (req.query.app !== undefined || req.query.app_slug !== undefined) {
      const expected = await resolveAppSlug(req.query.app ?? req.query.app_slug, '');
      if (!expected.ok || expected.app.id !== row.app_id) {
        return res.status(404).json({ error: 'release not found' });
      }
    }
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

  // ---------- 管理：按应用列出版本 ----------
  app.get('/admin/releases', authMiddleware, async (req, res) => {
    const found = await appFor(req);
    if (!found.ok) return res.status(found.status).json({ error: found.error });
    const rows = await db.all(`
      ${releaseSelect}
      WHERE r.app_id = ?
      ORDER BY r.published_at DESC, r.build DESC, r.id DESC
    `, [found.app.id]);
    res.json(rows.map(rowJson));
  });

  // ---------- 管理：更新策略 ----------
  app.get('/admin/policy', authMiddleware, async (req, res) => {
    const found = await appFor(req);
    if (!found.ok) return res.status(found.status).json({ error: found.error });
    const platforms = platformsOf(found.app);
    await seedPolicies(db, found.app.id, platforms);
    const rows = await db.all(
      `SELECT * FROM ${T.release_policy} WHERE app_id = ?`,
      [found.app.id],
    );
    const byPlatform = new Map(rows.map((r) => [r.platform, r]));
    res.json(platforms.map((platform) => {
      const r = byPlatform.get(platform);
      return {
        app_id: found.app.id,
        app_slug: found.app.slug,
        platform,
        auto_check: r ? !!r.auto_check : true,
        min_version: r?.min_version || '',
        updated_at: r?.updated_at || 0,
      };
    }));
  });

  app.put('/admin/policy/:platform', authMiddleware, async (req, res) => {
    const found = await appFor(req);
    if (!found.ok) return res.status(found.status).json({ error: found.error });
    const platform = normalizePlatform(req.params.platform);
    if (!platform) return res.status(400).json({ error: 'platform 不合法' });
    const body = req.body || {};
    const auto = body.auto_check === undefined ? true : !!body.auto_check;
    const minVersion = String(body.min_version || '').trim().replace(/^v/i, '');
    if (minVersion && buildNumber(minVersion) === null) {
      return res.status(400).json({ error: 'min_version 必须留空或写成 X.Y.Z / X.Y.Z-rc.N' });
    }
    const now = Date.now();
    await db.transaction(async (tx) => {
      const current = platformsOf(found.app);
      if (!current.includes(platform)) {
        await tx.run(
          `UPDATE ${T.release_apps} SET platforms = ?, updated_at = ? WHERE id = ?`,
          [[...current, platform].join(','), now, found.app.id],
        );
      }
      await tx.run(`
        INSERT INTO ${T.release_policy} (app_id, platform, auto_check, min_version, updated_at)
        VALUES (?, ?, ?, ?, ?)
        AS new
        ON DUPLICATE KEY UPDATE
          auto_check = new.auto_check,
          min_version = new.min_version,
          updated_at = new.updated_at
      `, [found.app.id, platform, auto ? 1 : 0, minVersion, now]);
    });
    console.log(
      '[release] 策略',
      found.app.slug,
      platform,
      auto ? '启动时自动检查' : '仅手动',
      minVersion || '无最低版本',
    );
    res.json({
      app_id: found.app.id,
      app_slug: found.app.slug,
      platform,
      auto_check: auto,
      min_version: minVersion,
    });
  });

  /**
   * 保存上传的安装包并返回记录。
   * `forcedApp` 给固定应用的兼容接口用；`publish` 上传完直接发布；
   * `overwrite` 同一应用+平台+通道+版本号已有记录时用新包替换（保留 id，方便同一版本反复构建重发）。
   */
  async function receiveUpload(
    req,
    res,
    { forcedApp = '', forcedPlatform = '', publish = false, overwrite = false, dmgOnly = false } = {},
  ) {
    const tmp = req.file?.path;
    try {
      if (!req.file) return res.status(400).json({ error: '缺少安装包文件（字段名 file）' });
      const appFound = forcedApp
        ? await resolveAppSlug(forcedApp, '')
        : await appFor(req);
      if (!appFound.ok) return res.status(appFound.status).json({ error: appFound.error });
      const appRow = appFound.app;
      const platform = normalizePlatform(forcedPlatform || req.body.platform);
      const channel = String(req.body.channel || 'stable').toLowerCase();
      const version = String(req.body.version || '').trim().replace(/^v/i, '');
      if (!platform) return res.status(400).json({ error: 'platform 不合法' });
      if (!CHANNELS.includes(channel)) return res.status(400).json({ error: 'channel 不合法' });
      const build = buildNumber(version);
      if (build === null) {
        return res.status(400).json({ error: 'version 必须是 X.Y.Z 或 X.Y.Z-rc.N' });
      }
      const filename = req.file.originalname || `${appRow.slug}-${platform}-${version}`;
      if (dmgOnly && !/\.dmg$/i.test(filename)) {
        return res.status(400).json({ error: 'macOS 安装包必须是 .dmg 文件' });
      }
      const notes = String(req.body.notes || '').slice(0, 8000);
      const mandatory = req.body.mandatory === '1' || req.body.mandatory === 'true' ? 1 : 0;
      const buildId = cleanBuildId(req.body.build_id ?? req.body.buildId);
      const sha256 = await sha256File(tmp);
      const now = Date.now();

      const existing = await db.get(`
        SELECT * FROM ${T.releases}
        WHERE app_id = ? AND platform = ? AND channel = ? AND version = ?
      `, [appRow.id, platform, channel, version]);
      if (existing && !overwrite) {
        return res.status(409).json({
          error: '这个应用在同一平台、通道和版本号下已经有记录；请先删除旧记录，或使用发布接口覆盖',
        });
      }
      const old = overwrite ? existing : null;
      let id;
      if (old) {
        id = old.id;
        const stored = `${id}-${filename.replace(/[^\w.\-]+/g, '_')}`.slice(0, 120);
        fs.renameSync(tmp, path.join(dir, stored));
        if (old.stored && old.stored !== stored) {
          const oldFile = path.join(dir, old.stored);
          if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile);
        }
        await db.run(`
          UPDATE ${T.releases}
          SET build_id = ?, filename = ?, \`stored\` = ?, size = ?, sha256 = ?, notes = ?, mandatory = ?,
              published = ?, published_at = ?
          WHERE id = ?
        `, [
          buildId, filename, stored, req.file.size, sha256, notes, mandatory,
          publish ? 1 : old.published,
          publish ? now : old.published_at,
          id,
        ]);
      } else {
        const info = await db.run(`
          INSERT INTO ${T.releases}
            (app_id, platform, channel, version, build, build_id, filename, \`stored\`, size, sha256, notes, mandatory, published, created_at, published_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)
        `, [
          appRow.id, platform, channel, version, build, buildId, filename,
          req.file.size, sha256, notes, mandatory, publish ? 1 : 0, now, publish ? now : null,
        ]);
        id = info.insertId;
        const stored = `${id}-${filename.replace(/[^\w.\-]+/g, '_')}`.slice(0, 120);
        fs.renameSync(tmp, path.join(dir, stored));
        await db.run(
          `UPDATE ${T.releases} SET \`stored\` = ? WHERE id = ?`,
          [stored, id],
        );
      }
      const appPlatforms = platformsOf(appRow);
      if (!appPlatforms.includes(platform)) {
        await db.run(
          `UPDATE ${T.release_apps} SET platforms = ?, updated_at = ? WHERE id = ?`,
          [[...appPlatforms, platform].join(','), now, appRow.id],
        );
        await seedPolicies(db, appRow.id, [platform]);
      }
      console.log(
        '[release]',
        old ? '替换' : '上传',
        appRow.slug,
        platform,
        version,
        buildId ? `build=${buildId}` : '',
        humanSize(req.file.size),
        sha256.slice(0, 12),
        publish ? '并发布' : '',
      );
      res.json(rowJson(await releaseById(id)));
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

  // ---------- 脚本发布：上传 + 立即发布 ----------
  // build-macos.sh / CI 打包完直接调它，不用登录（脚本里没有存密码），
  // 不限制来源地址，必须带上该应用在管理台「发布管理」里创建的上传凭证。

  // 兼容 Airhand 的 macOS 脚本：不传 app，固定发布到 Airhand，同一版本重传覆盖旧记录。
  app.post(
    '/release/publish/macos',
    requireUploadToken('release', { appSlug: DEFAULT_APP_SLUG, platform: 'macos' }),
    upload.single('file'),
    (req, res) => receiveUpload(req, res, {
      forcedApp: DEFAULT_APP_SLUG,
      forcedPlatform: 'macos',
      publish: true,
      overwrite: true,
      dmgOnly: true,
    }),
  );

  // 通用脚本发布：每个应用必须使用绑定到自己的上传凭证。
  app.post(
    '/release/publish/:app/:platform',
    requireUploadToken('release', {
      appSlug: (req) => cleanSlug(req.params.app) || req.params.app,
      platform: (req) => req.params.platform,
    }),
    upload.single('file'),
    (req, res) => {
      req.body.app = req.params.app;
      req.body.platform = req.params.platform;
      return receiveUpload(req, res, { publish: true, overwrite: true });
    },
  );

  // ---------- 管理：上传 ----------
  app.post('/admin/releases', authMiddleware, upload.single('file'), (req, res) => receiveUpload(req, res));

  // ---------- 管理：发布 / 撤回 ----------
  app.post('/admin/releases/:id/publish', authMiddleware, async (req, res) => {
    const found = await appIfProvided(req);
    if (!found.ok) return res.status(found.status).json({ error: found.error });
    const id = Number(req.params.id);
    const on = req.body?.published !== false;
    const row = await releaseById(id);
    if (!row || (found.app && row.app_id !== found.app.id)) {
      return res.status(404).json({ error: 'release not found' });
    }
    await db.run(
      `UPDATE ${T.releases} SET published = ?, published_at = ? WHERE id = ?`,
      [on ? 1 : 0, on ? Date.now() : null, id],
    );
    console.log('[release]', on ? '发布' : '撤回', row.app_slug, row.platform, row.version);
    res.json(rowJson(await releaseById(id)));
  });

  // ---------- 管理：删除（连文件一起） ----------
  app.delete('/admin/releases/:id', authMiddleware, async (req, res) => {
    const found = await appIfProvided(req);
    if (!found.ok) return res.status(found.status).json({ error: found.error });
    const id = Number(req.params.id);
    const row = await releaseById(id);
    if (!row || (found.app && row.app_id !== found.app.id)) {
      return res.status(404).json({ error: 'release not found' });
    }
    await db.run(`DELETE FROM ${T.releases} WHERE id = ?`, [id]);
    const file = path.join(dir, row.stored);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    console.log('[release] 删除', row.app_slug, row.platform, row.version);
    res.json({ ok: true });
  });

  console.log(`[release] 安装包目录 ${dir}，应用 ${(await appRows()).map((a) => a.slug).join(', ')}`);
  return { dir, PLATFORMS, CHANNELS, buildNumber, DEFAULT_APP_SLUG };
};

module.exports.buildNumber = buildNumber;
