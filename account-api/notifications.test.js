const assert = require('node:assert/strict');
const test = require('node:test');
const { mysqlConfigured, startAccountApi } = require('./test-support');

test('manual notifications are admin-only and desktop-only', {
  skip: !mysqlConfigured(),
}, async (t) => {
  const { base } = await startAccountApi(t, { tag: 'notices' });

  async function request(route, { method = 'GET', token, body } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async function login(scope) {
    const result = await request('/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'test-password', ...(scope ? { scope } : {}) },
    });
    assert.equal(result.status, 200);
    return result.body.token;
  }

  const clientToken = await login();
  const adminToken = await login('admin');

  for (const device of [
    {
      device_uuid: 'desktop-1',
      device_name: 'Desktop One',
      control_code: '100001',
      pairing_code: '654321',
      os: 'macos',
    },
    {
      device_uuid: 'phone-1',
      device_name: 'Phone One',
      control_code: '100002',
      pairing_code: '123456',
      os: 'ios',
    },
  ]) {
    const registered = await request('/device/register', {
      method: 'POST',
      token: clientToken,
      body: device,
    });
    assert.equal(registered.status, 200);
  }

  const clientCreate = await request('/admin/notifications', {
    method: 'POST',
    token: clientToken,
    body: { title: 'Denied', body: 'Client tokens must not dispatch' },
  });
  assert.equal(clientCreate.status, 403);

  const mobileOnly = await request('/admin/notifications', {
    method: 'POST',
    token: adminToken,
    body: { title: 'Phone', body: 'Not supported', device_uuids: ['phone-1'] },
  });
  assert.equal(mobileOnly.status, 400);

  const created = await request('/admin/notifications', {
    method: 'POST',
    token: adminToken,
    body: { title: 'Maintenance', body: 'Restart later', expires_in_seconds: 3600 },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.deliveries, 1);

  const pending = await request('/notification/pending?device_uuid=desktop-1', {
    token: clientToken,
  });
  assert.equal(pending.status, 200);
  assert.equal(pending.body.notifications.length, 1);
  assert.equal(pending.body.notifications[0].title, 'Maintenance');

  const duplicateFetch = await request('/notification/pending?device_uuid=desktop-1', {
    token: clientToken,
  });
  assert.deepEqual(duplicateFetch.body.notifications, []);

  const afterFetch = await request('/admin/notifications', { token: adminToken });
  assert.equal(afterFetch.body[0].delivered, 1);
  assert.equal(afterFetch.body[0].acked, 0);

  const acked = await request('/notification/ack', {
    method: 'POST',
    token: clientToken,
    body: { device_uuid: 'desktop-1', ids: [created.body.id] },
  });
  assert.equal(acked.status, 200);
  assert.equal(acked.body.acked, 1);

  const afterAck = await request('/admin/notifications', { token: adminToken });
  assert.equal(afterAck.body[0].acked, 1);

  const removed = await request(`/admin/notifications/${created.body.id}`, {
    method: 'DELETE',
    token: adminToken,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.deleted, 1);
});
