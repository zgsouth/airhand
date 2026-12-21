const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const Database = require('better-sqlite3');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForServer(base, child, output) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`account-api exited early:\n${output.join('')}`);
    try {
      const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(500) });
      if (res.ok) return;
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`account-api did not start:\n${output.join('')}`);
}

async function request(base, route, { method = 'GET', token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + route, { method, headers, body: payload });
  const type = res.headers.get('content-type') || '';
  const parsed = type.includes('application/json')
    ? await res.json()
    : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body: parsed, headers: res.headers };
}

async function login(base) {
  const result = await request(base, '/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'test-password', scope: 'admin' },
  });
  assert.equal(result.status, 200);
  return result.body.token;
}

function upload(base, token, fields, filename, bytes) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
  form.append('file', new Blob([bytes]), filename);
  return request(base, '/admin/releases', { method: 'POST', token, form });
}

async function startAccountApi(t, { dir, prepare } = {}) {
  const root = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'airhand-account-releases-'));
  if (prepare) prepare(root);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const output = [];
  const child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: path.join(root, 'account.db'),
      RELEASES_DIR: path.join(root, 'releases'),
      APPS_DIR: path.join(root, 'apps'),
      AUTH_USERNAME: 'admin',
      AUTH_PASSWORD: 'test-password',
      TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
      DEVICE_SECRET: crypto.randomBytes(32).toString('base64'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => output.push(chunk.toString()));
  child.stderr.on('data', (chunk) => output.push(chunk.toString()));
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  await waitForServer(base, child, output);
  return { base, root };
}

test('release apps isolate versions, policies, downloads and upload tokens', async (t) => {
  const { base } = await startAccountApi(t);
  const token = await login(base);

  const adminPage = await request(base, '/admin');
  assert.equal(adminPage.status, 200);
  assert.match(adminPage.body.toString(), /id="releaseApp"/);
  assert.match(adminPage.body.toString(), /id="policyApp" class="app-tabs"/);
  assert.ok(
    adminPage.body.toString().indexOf('id="newReleaseAppName"')
      < adminPage.body.toString().indexOf('id="releaseApp"'),
  );

  const publicApps = await request(base, '/release/apps');
  assert.equal(publicApps.status, 200);
  assert.deepEqual(publicApps.body.map((app) => app.slug), ['airhand', 'cututils', 'rightmate']);

  const initialApps = await request(base, '/admin/release-apps', { token });
  assert.equal(initialApps.status, 200);
  assert.deepEqual(initialApps.body.map((app) => app.slug), ['airhand', 'cututils', 'rightmate']);
  const cututils = initialApps.body.find((app) => app.slug === 'cututils');
  assert.equal(cututils.name, 'CutUtils');
  assert.equal(cututils.bundle_id, 'com.zgsouth.cututils');
  assert.equal(cututils.version_hint, '1.0.0');
  assert.deepEqual(cututils.platforms, ['macos']);
  assert.equal(cututils.default_platform, 'macos');
  assert.match(cututils.summary, /原位标注/);
  assert.equal(cututils.is_builtin, true);

  const cututilsPolicies = await request(base, '/admin/policy?app=cututils', { token });
  assert.equal(cututilsPolicies.status, 200);
  assert.deepEqual(cututilsPolicies.body.map((row) => row.platform), ['macos']);

  const rightmate = initialApps.body.find((app) => app.slug === 'rightmate');
  assert.equal(rightmate.name, '右键助手');
  assert.equal(rightmate.bundle_id, 'com.rightmate.app');
  assert.equal(rightmate.version_hint, '1.1.0');
  assert.deepEqual(rightmate.platforms, ['macos']);
  assert.equal(rightmate.default_platform, 'macos');
  assert.match(rightmate.summary, /访达右键菜单/);
  assert.equal(rightmate.is_builtin, true);

  const rightmatePolicies = await request(base, '/admin/policy?app=rightmate', { token });
  assert.equal(rightmatePolicies.status, 200);
  assert.deepEqual(rightmatePolicies.body.map((row) => row.platform), ['macos']);

  const unsupportedPlatform = await upload(base, token, {
    app: 'rightmate',
    platform: 'windows',
    channel: 'stable',
    version: '1.1.1',
  }, 'RightMate.exe', Buffer.from('wrong-platform'));
  assert.equal(unsupportedPlatform.status, 400);

  const createdApp = await request(base, '/admin/release-apps', {
    method: 'POST',
    token,
    body: { name: 'My Tool', slug: 'my-tool' },
  });
  assert.equal(createdApp.status, 200);
  assert.equal(createdApp.body.slug, 'my-tool');

  const duplicateApp = await request(base, '/admin/release-apps', {
    method: 'POST',
    token,
    body: { name: 'My Tool Again', slug: 'my-tool' },
  });
  assert.equal(duplicateApp.status, 409);

  const airhandBytes = Buffer.from('airhand-1.0.0');
  const airhandRelease = await upload(base, token, {
    platform: 'macos',
    channel: 'stable',
    version: '1.0.0',
    notes: 'Airhand release',
    mandatory: '0',
  }, 'Airhand-1.0.0.dmg', airhandBytes);
  assert.equal(airhandRelease.status, 200);
  assert.equal(airhandRelease.body.app_slug, 'airhand');
  assert.equal(airhandRelease.body.published, false);

  const myToolBytes = Buffer.from('mytool-1.0.0');
  const myToolRelease = await upload(base, token, {
    app: 'my-tool',
    platform: 'macos',
    channel: 'stable',
    version: '1.0.0',
    notes: 'MyTool release',
    mandatory: '0',
  }, 'MyTool-1.0.0.dmg', myToolBytes);
  assert.equal(myToolRelease.status, 200);
  assert.equal(myToolRelease.body.app_slug, 'my-tool');
  assert.notEqual(myToolRelease.body.id, airhandRelease.body.id);

  const duplicateRelease = await upload(base, token, {
    app: 'my-tool',
    platform: 'macos',
    channel: 'stable',
    version: '1.0.0',
  }, 'MyTool-again.dmg', Buffer.from('again'));
  assert.equal(duplicateRelease.status, 409);

  const myToolList = await request(base, '/admin/releases?app=my-tool', { token });
  assert.equal(myToolList.status, 200);
  assert.deepEqual(myToolList.body.map((release) => release.app_slug), ['my-tool']);
  const airhandList = await request(base, '/admin/releases', { token });
  assert.deepEqual(airhandList.body.map((release) => release.app_slug), ['airhand']);

  const wrongAppPublish = await request(
    base,
    `/admin/releases/${myToolRelease.body.id}/publish?app=airhand`,
    { method: 'POST', token, body: { published: true } },
  );
  assert.equal(wrongAppPublish.status, 404);

  const publishedMyTool = await request(
    base,
    `/admin/releases/${myToolRelease.body.id}/publish?app=my-tool`,
    { method: 'POST', token, body: { published: true } },
  );
  assert.equal(publishedMyTool.status, 200);
  assert.equal(publishedMyTool.body.published, true);

  const publishedAirhand = await request(
    base,
    `/admin/releases/${airhandRelease.body.id}/publish`,
    { method: 'POST', token, body: { published: true } },
  );
  assert.equal(publishedAirhand.status, 200);

  const myToolCheck = await request(
    base,
    '/release/check?app=my-tool&platform=macos&channel=stable&current=0.9.0',
  );
  assert.equal(myToolCheck.status, 200);
  assert.equal(myToolCheck.body.release.app_slug, 'my-tool');
  assert.equal(myToolCheck.body.policy.auto_check, true);
  assert.equal(myToolCheck.body.force, false);

  const airhandCheck = await request(
    base,
    '/release/check?platform=macos&channel=stable&current=0.9.0',
  );
  assert.equal(airhandCheck.status, 200);
  assert.equal(airhandCheck.body.release.app_slug, 'airhand');

  const latestMyTool = await request(
    base,
    '/release/latest?app=my-tool&platform=macos&current=1.0.0',
  );
  assert.equal(latestMyTool.status, 204);

  const download = await request(base, myToolRelease.body.path);
  assert.equal(download.status, 200);
  assert.deepEqual(download.body, myToolBytes);
  const wrongAppDownload = await request(base, `${myToolRelease.body.path}?app=airhand`);
  assert.equal(wrongAppDownload.status, 404);

  const updatedPolicy = await request(base, '/admin/policy/macos?app=my-tool', {
    method: 'PUT',
    token,
    body: { auto_check: false, min_version: '1.0.0' },
  });
  assert.equal(updatedPolicy.status, 200);
  assert.equal(updatedPolicy.body.app_slug, 'my-tool');

  const myToolPolicies = await request(base, '/admin/policy?app=my-tool', { token });
  assert.equal(myToolPolicies.body.length, 5);
  const myToolMac = myToolPolicies.body.find((row) => row.platform === 'macos');
  assert.equal(myToolMac.auto_check, false);
  assert.equal(myToolMac.min_version, '1.0.0');

  const airhandPolicies = await request(base, '/admin/policy', { token });
  const airhandMac = airhandPolicies.body.find((row) => row.platform === 'macos');
  assert.equal(airhandMac.auto_check, true);
  assert.equal(airhandMac.min_version, '');

  const forcedMyTool = await request(
    base,
    '/release/check?app=my-tool&platform=macos&channel=stable&current=0.9.0',
  );
  assert.equal(forcedMyTool.body.force, true);
  assert.equal(forcedMyTool.body.policy.auto_check, false);

  const notForcedAirhand = await request(
    base,
    '/release/check?platform=macos&channel=stable&current=0.9.0',
  );
  assert.equal(notForcedAirhand.body.force, false);
  assert.equal(notForcedAirhand.body.policy.auto_check, true);

  const myToolToken = await request(base, '/admin/upload-tokens', {
    method: 'POST',
    token,
    body: { scope: 'release', app: 'my-tool', name: 'MyTool CI', days: 30 },
  });
  assert.equal(myToolToken.status, 200);
  assert.equal(myToolToken.body.app_slug, 'my-tool');
  assert.match(myToolToken.body.token, /^ahr_/);

  const airhandToken = await request(base, '/admin/upload-tokens', {
    method: 'POST',
    token,
    body: { scope: 'release', name: 'Airhand CI', days: 30 },
  });
  assert.equal(airhandToken.status, 200);
  assert.equal(airhandToken.body.app_slug, 'airhand');

  const missingAppToken = await request(base, '/admin/upload-tokens', {
    method: 'POST',
    token,
    body: { scope: 'release', app: 'does-not-exist', days: 30 },
  });
  assert.equal(missingAppToken.status, 404);

  const myToolTokens = await request(base, '/admin/upload-tokens?scope=release&app=my-tool', { token });
  assert.deepEqual(myToolTokens.body.map((row) => row.app_slug), ['my-tool']);
  const airhandTokens = await request(base, '/admin/upload-tokens?scope=release&app=airhand', { token });
  assert.deepEqual(airhandTokens.body.map((row) => row.app_slug), ['airhand']);

  const protectedDelete = await request(
    base,
    `/admin/release-apps/${initialApps.body[0].id}`,
    { method: 'DELETE', token },
  );
  assert.equal(protectedDelete.status, 400);
  const protectedRightmate = await request(
    base,
    `/admin/release-apps/${rightmate.id}`,
    { method: 'DELETE', token },
  );
  assert.equal(protectedRightmate.status, 400);
  const protectedCututils = await request(
    base,
    `/admin/release-apps/${cututils.id}`,
    { method: 'DELETE', token },
  );
  assert.equal(protectedCututils.status, 400);

  const deletedApp = await request(
    base,
    `/admin/release-apps/${createdApp.body.id}`,
    { method: 'DELETE', token },
  );
  assert.equal(deletedApp.status, 200);
  assert.equal(deletedApp.body.deleted_releases, 1);

  const goneApp = await request(base, '/admin/releases?app=my-tool', { token });
  assert.equal(goneApp.status, 404);
  const airhandStillThere = await request(base, '/admin/releases', { token });
  assert.equal(airhandStillThere.body.length, 1);
  assert.equal(airhandStillThere.body[0].app_slug, 'airhand');
});

test('release upload tokens are bound to their application', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const now = Date.now();
  db.exec(`
    CREATE TABLE release_apps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  db.prepare('INSERT INTO release_apps (slug, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('airhand', 'Airhand', now, now);
  db.prepare('INSERT INTO release_apps (slug, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('my-tool', 'My Tool', now, now);

  const app = express();
  app.use(express.json());
  const allow = (req, res, next) => {
    req.auth = { username: 'admin', scope: 'admin' };
    next();
  };
  const { requireUploadToken } = require('./upload-tokens')(app, { db, authMiddleware: allow });
  app.post(
    '/publish/:app',
    requireUploadToken('release', { appSlug: (req) => req.params.app }),
    (req, res) => res.json({ ok: true, app_slug: req.uploadToken.app_slug }),
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const createToken = async (body) => {
    const result = await request(base, '/admin/upload-tokens', { method: 'POST', body });
    assert.equal(result.status, 200);
    return result.body.token;
  };

  const myToolToken = await createToken({ scope: 'release', app: 'my-tool' });
  const myToolPublish = await request(base, '/publish/my-tool', { method: 'POST', token: myToolToken });
  assert.equal(myToolPublish.status, 200);
  const crossAppPublish = await request(base, '/publish/airhand', { method: 'POST', token: myToolToken });
  assert.equal(crossAppPublish.status, 403);

  const airhandToken = await createToken({ scope: 'release' });
  const airhandPublish = await request(base, '/publish/airhand', { method: 'POST', token: airhandToken });
  assert.equal(airhandPublish.status, 200);
  const crossAppPublish2 = await request(base, '/publish/my-tool', { method: 'POST', token: airhandToken });
  assert.equal(crossAppPublish2.status, 403);

  const appsToken = await createToken({ scope: 'apps' });
  const wrongScope = await request(base, '/publish/my-tool', { method: 'POST', token: appsToken });
  assert.equal(wrongScope.status, 403);
});

test('legacy Airhand releases, policies and upload tokens migrate into the default app', async (t) => {
  const { base } = await startAccountApi(t, {
    prepare(root) {
      const db = new Database(path.join(root, 'account.db'));
      db.exec(`
        CREATE TABLE releases (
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
        CREATE UNIQUE INDEX releases_platform_version
          ON releases (platform, channel, version);
        CREATE TABLE release_policy (
          platform       TEXT PRIMARY KEY,
          auto_check     INTEGER NOT NULL DEFAULT 1,
          interval_hours INTEGER NOT NULL DEFAULT 6,
          min_version    TEXT NOT NULL DEFAULT '',
          updated_at     INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE upload_tokens (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          name         TEXT NOT NULL,
          scope        TEXT NOT NULL,
          token        TEXT NOT NULL UNIQUE,
          expires_at   INTEGER NOT NULL,
          created_at   INTEGER NOT NULL,
          last_used_at INTEGER,
          used_count   INTEGER NOT NULL DEFAULT 0
        );
      `);
      const releasesDir = path.join(root, 'releases');
      fs.mkdirSync(releasesDir, { recursive: true });
      const data = Buffer.from('legacy-airhand-1.2.0');
      fs.writeFileSync(path.join(releasesDir, '7-Airhand-1.2.0.dmg'), data);
      const now = Date.now();
      db.prepare(`
        INSERT INTO releases
          (id, platform, channel, version, build, filename, stored, size, sha256, notes, mandatory, published, created_at, published_at)
        VALUES (7, 'macos', 'stable', '1.2.0', 1020099, 'Airhand-1.2.0.dmg', '7-Airhand-1.2.0.dmg', ?, ?, 'legacy', 0, 1, ?, ?)
      `).run(
        data.length,
        crypto.createHash('sha256').update(data).digest('hex'),
        now,
        now,
      );
      db.prepare(`
        INSERT INTO release_policy (platform, auto_check, interval_hours, min_version, updated_at)
        VALUES ('macos', 0, 6, '1.2.0', ?)
      `).run(now);
      db.prepare(`
        INSERT INTO upload_tokens (name, scope, token, expires_at, created_at)
        VALUES ('legacy token', 'release', 'ahr_legacy_token', ?, ?)
      `).run(now + 86_400_000, now);
      db.close();
    },
  });

  const token = await login(base);
  const apps = await request(base, '/admin/release-apps', { token });
  assert.equal(apps.status, 200);
  assert.equal(apps.body[0].slug, 'airhand');
  assert.equal(apps.body[0].release_count, 1);
  assert.ok(apps.body.some((app) => app.slug === 'cututils'));
  assert.ok(apps.body.some((app) => app.slug === 'rightmate'));

  const check = await request(
    base,
    '/release/check?platform=macos&channel=stable&current=1.1.0',
  );
  assert.equal(check.status, 200);
  assert.equal(check.body.release.id, 7);
  assert.equal(check.body.release.app_slug, 'airhand');
  assert.equal(check.body.policy.auto_check, false);
  assert.equal(check.body.policy.min_version, '1.2.0');
  assert.equal(check.body.force, true);

  const tokens = await request(base, '/admin/upload-tokens?scope=release&app=airhand', { token });
  assert.equal(tokens.status, 200);
  assert.equal(tokens.body.length, 1);
  assert.equal(tokens.body[0].token, 'ahr_legacy_token');
  assert.equal(tokens.body[0].app_slug, 'airhand');

  const createdApp = await request(base, '/admin/release-apps', {
    method: 'POST',
    token,
    body: { name: 'My Tool', slug: 'my-tool' },
  });
  assert.equal(createdApp.status, 200);

  const sameVersion = await upload(base, token, {
    app: 'my-tool',
    platform: 'macos',
    channel: 'stable',
    version: '1.2.0',
  }, 'MyTool-1.2.0.dmg', Buffer.from('mytool-1.2.0'));
  assert.equal(sameVersion.status, 200);
  assert.equal(sameVersion.body.app_slug, 'my-tool');
});
