const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { openDatabase } = require('./db');
const { asyncRoutes } = require('./async-routes');

// ---------- 配置 ----------
const VERSION = '0.5.3';
const PORT = Number(process.env.PORT || 8080);
const AUTH_USERNAME = process.env.AUTH_USERNAME;
const AUTH_PASSWORD = process.env.AUTH_PASSWORD;
const TOKEN_SECRET = process.env.TOKEN_SECRET;
const DEVICE_SECRET_B64 = process.env.DEVICE_SECRET;

if (!AUTH_USERNAME || !AUTH_PASSWORD || !TOKEN_SECRET || !DEVICE_SECRET_B64) {
  console.error('缺少必需的环境变量: AUTH_USERNAME / AUTH_PASSWORD / TOKEN_SECRET / DEVICE_SECRET');
  process.exit(1);
}

const DEVICE_KEY = Buffer.from(DEVICE_SECRET_B64, 'base64');
if (DEVICE_KEY.length !== 32) {
  console.error('DEVICE_SECRET 必须是 32 字节的 base64');
  process.exit(1);
}

// ---------- 去重 ----------
// device_uuid 是客户端自己生成的（桌面端和 iOS 都放在 account.json）：重装、
// 清了应用数据，同一台机器就会带着新的 uuid 再登记一次，列表里于是出现好几条同一个控制码，
// 看着像“同一台设备有好几台”。
//
// 判“是不是同一台设备”看两条，命中一条就算同一台：
//   1. 控制码相同——服务器分配的，跟着这台机器不变（被控端重启、升级都不变），最硬的那条；
//   2. 设备名相同 + 配对码相同——兜住“用户删了 [code] 让服务器重新分配、控制码变了”的情况。
//      两条要同时满足：6 位配对码是随机的，单看它会撞车（1/10^6），撞了两台机器就会互相删记录。
// 配对码本身不能当唯一键：用户可以随时更换配对码，换完还是同一台设备。
/** 这台设备（名字 + 控制码 + 明文配对码）和库里那一行是不是同一台 */
function sameDevice(me, row) {
  if (me.code && row.control_code === me.code) return true;
  if (!me.name || !me.pairing || row.device_name !== me.name) return false;
  return readPairing(row.pairing_code) === me.pairing;
}

/** 删掉和这台设备重复的其它行，返回删掉的条数（注册时走这条，老库里的脏数据顺手收掉） */
async function dropDuplicatesOf(runner, me) {
  const rows = await runner.all(
    `SELECT device_uuid, device_name, control_code, pairing_code, last_seen
     FROM ${runner.tables.devices} WHERE device_uuid <> ?`,
    [me.uuid],
  );
  let removed = 0;
  for (const row of rows) {
    if (!sameDevice(me, row)) continue;
    const result = await runner.run(
      `DELETE FROM ${runner.tables.devices} WHERE device_uuid = ?`,
      [row.device_uuid],
    );
    removed += result.changes;
  }
  return removed;
}

/** 启动时把整张表收一遍：同一台设备只留 last_seen 最新的那条 */
async function collapseDuplicates(db) {
  const rows = await db.all(
    `SELECT device_uuid, device_name, control_code, pairing_code, last_seen
     FROM ${db.tables.devices} ORDER BY last_seen DESC`,
  );
  const kept = [];
  let removed = 0;
  for (const row of rows) {
    if (kept.some((k) => sameDevice(k, row))) {
      const result = await db.run(
        `DELETE FROM ${db.tables.devices} WHERE device_uuid = ?`,
        [row.device_uuid],
      );
      removed += result.changes;
      continue;
    }
    kept.push({ name: row.device_name, code: row.control_code, pairing: readPairing(row.pairing_code) });
  }
  return removed;
}

// ---------- 配对码加解密 (AES-256-GCM) ----------
function encryptPairingCode(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', DEVICE_KEY, iv, { authTagLength: 16 });
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  // 存储格式: iv(12) + authTag(16) + ciphertext
  return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

function decryptPairingCode(blob) {
  let buf;
  if (Buffer.isBuffer(blob)) buf = blob;
  else if (blob instanceof Uint8Array) buf = Buffer.from(blob);
  else if (typeof blob === 'string') buf = Buffer.from(blob.trim(), 'base64');
  else buf = Buffer.from(blob || []);
  if (buf.length < 29) throw new Error('ciphertext too short');
  const iv = buf.subarray(0, 12);
  const authTag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', DEVICE_KEY, iv, { authTagLength: 16 });
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** 解不开就当作没有配对码（换过 DEVICE_SECRET 的老记录）：这一行只按控制码比较 */
function readPairing(blob) {
  try {
    return decryptPairingCode(blob) || '';
  } catch {
    return '';
  }
}

// ---------- Token 签发与校验（永不过期） ----------
function normalizeTokenScope(scope) {
  return scope === 'admin' ? 'admin' : 'client';
}

function signToken(scope = 'client') {
  const payload = JSON.stringify({ username: AUTH_USERNAME, iat: Date.now(), scope: normalizeTokenScope(scope) });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const hmac = crypto.createHmac('sha256', TOKEN_SECRET).update(payloadB64).digest('base64url');
  return `${payloadB64}.${hmac}`;
}

function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, hmac] = parts;
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payloadB64).digest('base64url');
  const a = Buffer.from(hmac);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return null;
  if (!crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (payload.username !== AUTH_USERNAME) return null;
    return { username: payload.username, scope: normalizeTokenScope(payload.scope) };
  } catch {
    return null;
  }
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const m = header.match(/^Bearer\s+(.+)$/);
  const auth = m ? verifyToken(m[1]) : null;
  if (!auth) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  req.auth = auth;
  next();
}

function requireAdmin(req, res, next) {
  if (req.auth?.scope !== 'admin') return res.status(403).json({ error: 'admin token required' });
  next();
}

// ---------- Express ----------
const app = express();

// CORS：客户端是 Tauri 窗口（macOS 上是 tauri://localhost，Windows 上是 http://tauri.localhost），
// 是跨源请求，没有这几个头 WebView 会直接拦掉——表现是"网络错误"，服务端日志里什么都没有。
// 只用 token 鉴权、不用 cookie，所以放开 * 是安全的；要收窄就把它换成固定的来源。
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// 管理台编辑软件介绍时 description 可能是带 base64 图片的 Markdown（几百 KB 到几 MB）
app.use(express.json({ limit: '8mb' }));

const routes = asyncRoutes(app);

async function main() {
  const db = await openDatabase();
  const T = db.tables;

  const collapsed = await collapseDuplicates(db);
  if (collapsed > 0) console.log(`[device] 去重：删掉 ${collapsed} 条重复的设备记录`);

  // 登录：固定账号密码，成功返回永不过期 token
  routes.post('/auth/login', (req, res) => {
    const { username, password, scope } = req.body || {};
    if (username !== AUTH_USERNAME || password !== AUTH_PASSWORD) {
      console.log('[auth] login failed');
      return res.status(401).json({ error: 'invalid credentials' });
    }
    console.log('[auth] login ok');
    res.json({ token: signToken(scope) });
  });

  // 设备注册/更新：收到明文 pairing_code，加密后落库
  routes.post('/device/register', authMiddleware, async (req, res) => {
    const { device_uuid, device_name, control_code, pairing_code, os, app_version } = req.body || {};
    if (!device_uuid || !control_code || !pairing_code) {
      return res.status(400).json({ error: 'device_uuid / control_code / pairing_code required' });
    }
    // 平台只是个提示（决定列表里哪些连接方式可用），不校验具体取值，只收干净的短字符串
    const platform = String(os || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32);
    const appVersion = String(app_version ?? '').trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64);
    const encrypted = encryptPairingCode(pairing_code);
    const now = Date.now();
    // 先删掉这台设备留下的旧记录（换了 uuid 的那几条），再写自己这一条
    const removed = await db.transaction(async (tx) => {
      const deduped = await dropDuplicatesOf(tx, {
        uuid: device_uuid,
        name: device_name || '',
        code: control_code,
        pairing: pairing_code,
      });
      await tx.run(`
        INSERT INTO ${T.devices}
          (device_uuid, device_name, control_code, pairing_code, last_seen, os, app_version)
        VALUES (?, ?, ?, ?, ?, ?, ?) AS new
        ON DUPLICATE KEY UPDATE
          device_name  = new.device_name,
          control_code = new.control_code,
          pairing_code = new.pairing_code,
          last_seen    = new.last_seen,
          os           = new.os,
          app_version  = IF(new.app_version = '', ${T.devices}.app_version, new.app_version)
      `, [device_uuid, device_name || '', control_code, encrypted, now, platform, appVersion]);
      return deduped;
    });
    // 日志只记 uuid 和控制码，绝不打印配对码
    console.log(
      '[device] register',
      device_uuid,
      control_code,
      platform || '(no os)',
      appVersion ? `v${appVersion}` : '(no app_version)',
      removed ? `(dedupe -${removed})` : '',
    );
    res.json({ ok: true, deduped: removed });
  });

  // 心跳：只更新 last_seen
  routes.post('/device/heartbeat', authMiddleware, async (req, res) => {
    const { device_uuid } = req.body || {};
    if (!device_uuid) return res.status(400).json({ error: 'device_uuid required' });
    const info = await db.run(
      `UPDATE ${T.devices} SET last_seen = ? WHERE device_uuid = ?`,
      [Date.now(), device_uuid],
    );
    if (info.changes === 0) return res.status(404).json({ error: 'device not found' });
    res.json({ ok: true });
  });

  // 设备列表：不返回 pairing_code。也不报"在线"：登记是客户端每 45 秒一次的更新，
  // 只有控制台/App 活着的时候才发得出来，拿它推在线状态必然失真（关掉窗口就是"离线"，
  // 可被控端还在跑、照样连得上）。连不上就等对方上线，这件事中转服务器自己会处理。
  routes.get('/device/list', authMiddleware, async (req, res) => {
    const rows = await db.all(`
      SELECT device_uuid, device_name, control_code, last_seen, remark, os, app_version
      FROM ${T.devices} ORDER BY device_name
    `);
    res.json(rows.map((r) => ({
      device_uuid: r.device_uuid,
      device_name: r.device_name,
      control_code: r.control_code,
      last_seen: Number(r.last_seen),
      remark: r.remark || '',
      os: r.os || '',
      app_version: r.app_version || '',
    })));
  });

  // 凭据：按需返回解密后的 pairing_code
  routes.get('/device/credential', authMiddleware, async (req, res) => {
    const { device_uuid } = req.query;
    if (!device_uuid) return res.status(400).json({ error: 'device_uuid required' });
    const row = await db.get(
      `SELECT pairing_code FROM ${T.devices} WHERE device_uuid = ?`,
      [device_uuid],
    );
    if (!row) return res.status(404).json({ error: 'device not found' });
    try {
      res.json({ pairing_code: decryptPairingCode(row.pairing_code) });
    } catch (e) {
      console.error('[credential] decrypt failed for', device_uuid);
      res.status(500).json({ error: 'credential decrypt failed' });
    }
  });

  // 备注名：管理台里给设备起个好认的名字，客户端列表会优先显示它
  routes.put('/device/remark', authMiddleware, async (req, res) => {
    const { device_uuid, remark } = req.body || {};
    if (!device_uuid) return res.status(400).json({ error: 'device_uuid required' });
    const text = String(remark ?? '').trim().slice(0, 40);
    const info = await db.run(
      `UPDATE ${T.devices} SET remark = ? WHERE device_uuid = ?`,
      [text, device_uuid],
    );
    if (info.changes === 0) return res.status(404).json({ error: 'device not found' });
    console.log('[device] remark', device_uuid, text || '(清空)');
    res.json({ ok: true, remark: text });
  });

  // 设备删除（方便客户端解绑/清理脏数据，可选）
  routes.delete('/device', authMiddleware, async (req, res) => {
    const { device_uuid } = req.query;
    if (!device_uuid) return res.status(400).json({ error: 'device_uuid required' });
    const info = await db.run(
      `DELETE FROM ${T.devices} WHERE device_uuid = ?`,
      [device_uuid],
    );
    res.json({ ok: true, deleted: info.changes });
  });

  // 健康检查（顺便报版本：升级后 curl 一下就知道新镜像起没起来）
  routes.get('/healthz', (req, res) => res.json({ ok: true, version: VERSION }));

  // ---------- 上传凭证（脚本上传接口的限时口令） ----------
  // 发布管理 / 软件管理里创建，/release/publish/* 和 /apps/upload 必须带上。
  const { requireUploadToken } = await require('./upload-tokens')(routes, { db, authMiddleware });

  // ---------- 发布管理（按应用隔离的自建更新机制） ----------
  // 安装包托管在这台服务上，客户端按 app 查最新版；不传 app 时兼容 Airhand。
  // /release/* 查询不鉴权（还没登录的客户端也要能查更新）；/admin/* 全部要登录。
  await require('./releases')(routes, { db, authMiddleware, requireUploadToken });

  // ---------- 自研 macOS 软件托管 ----------
  // 和 Airhand 的更新机制无关：管理台上传、生成下载页/直链，POST /apps/upload 给脚本一次传完所有信息。
  await require('./apps')(routes, { db, authMiddleware, requireUploadToken });

  // ---------- 手动通知（管理台下发，桌面端只接收/确认） ----------
  await require('./notifications')(routes, { db, authMiddleware, requireAdmin });

  // 管理台：Vue 3 SPA（源码在 ui/，Docker 构建输出到 admin-dist/）
  const adminDist = path.join(__dirname, 'admin-dist');
  const adminIndex = path.join(adminDist, 'index.html');
  const sendAdmin = (req, res) => {
    if (!fs.existsSync(adminIndex)) {
      return res.status(503).type('text').send('管理台尚未构建，请先运行 npm run build:ui');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(adminIndex);
  };
  routes.get('/admin', sendAdmin);
  routes.get('/admin/', sendAdmin);
  app.use('/admin', express.static(adminDist, {
    index: false,
    setHeaders(res, file) {
      if (file.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-store');
      }
    },
  }));

  // 根路径直接进管理台，少记一个地址
  routes.get('/', (req, res) => res.redirect('/admin/'));

  app.use((error, req, res, next) => {
    console.error('[account-api] request failed:', error);
    if (res.headersSent) return next(error);
    res.status(500).json({ error: 'internal server error' });
  });

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `account-api ${VERSION} listening on :${PORT}, mysql=${db.config.host}:${db.config.port}/${db.config.database}, prefix=${db.config.prefix}`,
    );
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.close(async () => {
      await db.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((error) => {
  console.error('account-api 启动失败:', error.message || error);
  process.exit(1);
});
