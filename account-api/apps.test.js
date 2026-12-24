const assert = require('node:assert/strict');
const test = require('node:test');
const { mysqlConfigured, request, startAccountApi } = require('./test-support');

async function login(base) {
  const result = await request(base, '/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'test-password', scope: 'admin' },
  });
  assert.equal(result.status, 200);
  return result.body.token;
}

test('self-hosted apps upload, download, replace and delete', {
  skip: !mysqlConfigured(),
}, async (t) => {
  const { base } = await startAccountApi(t, { tag: 'apps' });
  const token = await login(base);
  const bytes = Buffer.from('mytool-1.0.0');
  const form = new FormData();
  form.append('name', 'MyTool');
  form.append('slug', 'mytool');
  form.append('version', '1.0.0');
  form.append('homepage', 'https://example.com/mytool');
  form.append('summary', 'A tiny utility');
  form.append('description', '## Features\n- upload\n- download');
  form.append('notes', 'first release');
  form.append('file', new Blob([bytes]), 'MyTool-1.0.0.dmg');

  const uploaded = await request(base, '/admin/apps', {
    method: 'POST',
    token,
    form,
  });
  assert.equal(uploaded.status, 200);
  assert.equal(uploaded.body.slug, 'mytool');
  assert.equal(uploaded.body.latest.version, '1.0.0');

  const adminList = await request(base, '/admin/apps', { token });
  assert.equal(adminList.status, 200);
  assert.match(adminList.body[0].description_html, /<h2>Features<\/h2>/);

  const list = await request(base, '/apps');
  assert.equal(list.status, 200);
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].latest.filename, 'MyTool-1.0.0.dmg');

  const page = await request(base, '/app/mytool');
  assert.equal(page.status, 200);
  assert.match(page.body.toString(), /MyTool/);
  assert.match(page.body.toString(), /<h2>Features<\/h2>/);

  const download = await request(base, uploaded.body.latest.download_path);
  assert.equal(download.status, 200);
  assert.deepEqual(download.body, bytes);

  const noToken = await request(base, '/apps/upload', { method: 'POST' });
  assert.equal(noToken.status, 401);
  const uploadToken = await request(base, '/admin/upload-tokens', {
    method: 'POST',
    token,
    body: { scope: 'apps', name: 'CI upload', days: 30 },
  });
  assert.equal(uploadToken.status, 200);
  const scriptForm = new FormData();
  scriptForm.append('name', 'MyTool');
  scriptForm.append('slug', 'mytool');
  scriptForm.append('version', '1.1.0');
  scriptForm.append('notes', 'uploaded from loopback');
  scriptForm.append('file', new Blob([Buffer.from('mytool-1.1.0')]), 'MyTool-1.1.0.dmg');
  const scriptUpload = await request(base, '/apps/upload', {
    method: 'POST',
    token: uploadToken.body.token,
    form: scriptForm,
  });
  assert.equal(scriptUpload.status, 200);
  assert.equal(scriptUpload.body.latest.version, '1.1.0');
  assert.equal(scriptUpload.body.files.length, 2);

  const fileId = uploaded.body.latest.id;
  const removeFile = await request(base, `/admin/apps/${uploaded.body.id}/files/${fileId}`, {
    method: 'DELETE',
    token,
  });
  assert.equal(removeFile.status, 200);
  assert.equal(removeFile.body.files.length, 1);
  assert.equal(removeFile.body.files[0].version, '1.1.0');

  const removeApp = await request(base, `/admin/apps/${uploaded.body.id}`, {
    method: 'DELETE',
    token,
  });
  assert.equal(removeApp.status, 200);
  const after = await request(base, '/apps');
  assert.deepEqual(after.body, []);
});
