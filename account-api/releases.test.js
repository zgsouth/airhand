const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { openDatabase } = require('./db');
const { asyncRoutes } = require('./async-routes');
const {
  dropTables,
  makePrefix,
  mysqlConfig,
  mysqlConfigured,
  request,
  startAccountApi,
} = require('./test-support');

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

test('release apps isolate versions, policies, downloads and upload tokens', {
  skip: !mysqlConfigured(),
}, async (t) => {
  const { base } = await startAccountApi(t, { tag: 'releases' });
  const token = await login(base);

  const adminPage = await request(base, '/admin');
  assert.equal(adminPage.status, 200);
  const adminHtml = adminPage.body.toString();
  assert.match(adminHtml, /id="app"/);
  const assetPath = adminHtml.match(/\/admin\/assets\/[^"]+\.js/)?.[0];
  assert.ok(assetPath, 'admin HTML should reference the built Vue bundle');
  const adminBundle = await request(base, assetPath);
  assert.equal(adminBundle.status, 200);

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

  const rightmateWindows = await upload(base, token, {
    app: 'rightmate',
    platform: 'windows',
    channel: 'stable',
    version: '1.1.1',
  }, 'RightMate.exe', Buffer.from('rightmate-windows'));
  assert.equal(rightmateWindows.status, 200);
  assert.equal(rightmateWindows.body.platform, 'windows');
  const rightmateAfter = await request(base, '/admin/release-apps', { token });
  assert.deepEqual(
    rightmateAfter.body.find((app) => app.slug === 'rightmate').platforms,
    ['macos', 'windows'],
  );
  const rightmatePoliciesAfter = await request(base, '/admin/policy?app=rightmate', { token });
  assert.deepEqual(rightmatePoliciesAfter.body.map((row) => row.platform), ['macos', 'windows']);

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
    body: { scope: 'release', app: 'my-tool', platform: 'macos', name: 'MyTool CI', days: 30 },
  });
  assert.equal(myToolToken.status, 200);
  assert.equal(myToolToken.body.app_slug, 'my-tool');
  assert.equal(myToolToken.body.platform, 'macos');
  assert.match(myToolToken.body.token, /^ahr_/);

  const airhandToken = await request(base, '/admin/upload-tokens', {
    method: 'POST',
    token,
    body: { scope: 'release', platform: 'macos', name: 'Airhand CI', days: 30 },
  });
  assert.equal(airhandToken.status, 200);
  assert.equal(airhandToken.body.app_slug, 'airhand');
  assert.equal(airhandToken.body.platform, 'macos');

  const anonymousPublish = await request(base, '/release/publish/my-tool/macos', {
    method: 'POST',
  });
  assert.equal(anonymousPublish.status, 401);
  const publishForm = new FormData();
  publishForm.append('version', '1.0.1');
  publishForm.append('build_id', 'mytool-build-2');
  publishForm.append('channel', 'stable');
  publishForm.append('notes', 'published from loopback');
  publishForm.append('mandatory', '0');
  publishForm.append('file', new Blob([Buffer.from('mytool-1.0.1')]), 'MyTool-1.0.1.dmg');
  const publishedFromAnySource = await request(base, '/release/publish/my-tool/macos', {
    method: 'POST',
    token: myToolToken.body.token,
    form: publishForm,
  });
  assert.equal(publishedFromAnySource.status, 200);
  assert.equal(publishedFromAnySource.body.published, true);
  assert.equal(publishedFromAnySource.body.version, '1.0.1');
  assert.equal(publishedFromAnySource.body.build_id, 'mytool-build-2');

  const sameVersionOldBuild = await request(
    base,
    '/release/check?app=my-tool&platform=macos&channel=stable&current=1.0.1&build_id=mytool-build-1',
  );
  assert.equal(sameVersionOldBuild.status, 200);
  assert.equal(sameVersionOldBuild.body.release.id, publishedFromAnySource.body.id);
  assert.equal(sameVersionOldBuild.body.release.build_id, 'mytool-build-2');

  const sameVersionCurrentBuild = await request(
    base,
    '/release/check?app=my-tool&platform=macos&channel=stable&current=1.0.1&build_id=mytool-build-2',
  );
  assert.equal(sameVersionCurrentBuild.status, 200);
  assert.equal(sameVersionCurrentBuild.body.release, null);

  // 老客户端不传 build_id：服务端仍返回带构建标识的包，装一次后就能按新逻辑判断。
  const sameVersionLegacyClient = await request(
    base,
    '/release/check?app=my-tool&platform=macos&channel=stable&current=1.0.1',
  );
  assert.equal(sameVersionLegacyClient.status, 200);
  assert.equal(sameVersionLegacyClient.body.release.id, publishedFromAnySource.body.id);

  const sameVersionLatestOldBuild = await request(
    base,
    '/release/latest?app=my-tool&platform=macos&current=1.0.1&build_id=mytool-build-1',
  );
  assert.equal(sameVersionLatestOldBuild.status, 200);
  assert.equal(sameVersionLatestOldBuild.body.id, publishedFromAnySource.body.id);

  const sameVersionLatestCurrentBuild = await request(
    base,
    '/release/latest?app=my-tool&platform=macos&current=1.0.1&build_id=mytool-build-2',
  );
  assert.equal(sameVersionLatestCurrentBuild.status, 204);

  const wrongPlatformPublish = await request(base, '/release/publish/my-tool/windows', {
    method: 'POST',
    token: myToolToken.body.token,
  });
  assert.equal(wrongPlatformPublish.status, 403);

  const missingAppToken = await request(base, '/admin/upload-tokens', {
    method: 'POST',
    token,
    body: { scope: 'release', app: 'does-not-exist', platform: 'macos', days: 30 },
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
  assert.equal(deletedApp.body.deleted_releases, 2);

  const goneApp = await request(base, '/admin/releases?app=my-tool', { token });
  assert.equal(goneApp.status, 404);
  const airhandStillThere = await request(base, '/admin/releases', { token });
  assert.equal(airhandStillThere.body.length, 1);
  assert.equal(airhandStillThere.body[0].app_slug, 'airhand');
});

test('release upload tokens are bound to their application', {
  skip: !mysqlConfigured(),
}, async (t) => {
  const prefix = makePrefix('tokens');
  const db = await openDatabase({ ...mysqlConfig(), prefix });
  t.after(async () => {
    await db.close().catch(() => {});
    await dropTables(prefix);
  });
  const T = db.tables;
  const now = Date.now();
  for (const [slug, name] of [['airhand', 'Airhand'], ['my-tool', 'My Tool']]) {
    await db.run(`
      INSERT INTO ${T.release_apps}
        (slug, name, summary, description, bundle_id, homepage, platforms,
         default_platform, version_hint, created_at, updated_at)
      VALUES (?, ?, '', '', '', '', 'windows', 'windows', '', ?, ?)
    `, [slug, name, now, now]);
  }

  const expressApp = express();
  expressApp.use(express.json());
  const app = asyncRoutes(expressApp);
  const allow = (req, res, next) => {
    req.auth = { username: 'admin', scope: 'admin' };
    next();
  };
  const { requireUploadToken } = await require('./upload-tokens')(app, { db, authMiddleware: allow });
  app.post(
    '/publish/:app/:platform',
    requireUploadToken('release', {
      appSlug: (req) => req.params.app,
      platform: (req) => req.params.platform,
    }),
    (req, res) => res.json({ ok: true, app_slug: req.uploadToken.app_slug }),
  );
  const server = expressApp.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const createToken = async (body) => {
    const result = await request(base, '/admin/upload-tokens', { method: 'POST', body });
    assert.equal(result.status, 200);
    return result.body.token;
  };

  const myToolToken = await createToken({ scope: 'release', app: 'my-tool', platform: 'macos' });
  const myToolPublish = await request(base, '/publish/my-tool/macos', { method: 'POST', token: myToolToken });
  assert.equal(myToolPublish.status, 200);
  const crossPlatformPublish = await request(base, '/publish/my-tool/windows', { method: 'POST', token: myToolToken });
  assert.equal(crossPlatformPublish.status, 403);
  const crossAppPublish = await request(base, '/publish/airhand/macos', { method: 'POST', token: myToolToken });
  assert.equal(crossAppPublish.status, 403);

  const airhandToken = await createToken({ scope: 'release', platform: 'macos' });
  const airhandPublish = await request(base, '/publish/airhand/macos', { method: 'POST', token: airhandToken });
  assert.equal(airhandPublish.status, 200);
  const crossAppPublish2 = await request(base, '/publish/my-tool/macos', { method: 'POST', token: airhandToken });
  assert.equal(crossAppPublish2.status, 403);

  const appsToken = await createToken({ scope: 'apps' });
  const wrongScope = await request(base, '/publish/my-tool/macos', { method: 'POST', token: appsToken });
  assert.equal(wrongScope.status, 403);
});
