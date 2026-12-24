const assert = require('node:assert/strict');
const test = require('node:test');
const mysql = require('mysql2/promise');
const { tableNames } = require('./db');
const {
  dropTables,
  makePrefix,
  mysqlConfig,
  mysqlConfigured,
  request,
  startAccountApi,
} = require('./test-support');

test('devices migrate app_version and expose the reported software version', {
  skip: !mysqlConfigured(),
}, async (t) => {
  const prefix = makePrefix('devices');
  const tables = tableNames(prefix);
  const connection = await mysql.createConnection(mysqlConfig());

  t.after(() => dropTables(prefix).catch(() => {}));

  try {
    await connection.query(`
      CREATE TABLE ${tables.devices} (
        device_uuid  VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
        device_name  VARCHAR(255) NOT NULL DEFAULT '',
        control_code VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
        pairing_code VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        last_seen    BIGINT NOT NULL DEFAULT 0,
        remark       VARCHAR(255) NOT NULL DEFAULT '',
        os           VARCHAR(32) NOT NULL DEFAULT '',
        PRIMARY KEY (device_uuid)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await connection.execute(`
      INSERT INTO ${tables.devices}
        (device_uuid, device_name, control_code, pairing_code, last_seen, remark, os)
      VALUES ('legacy-1', 'Legacy', '100000', '', 1, '', 'macos')
    `);
  } finally {
    await connection.end();
  }

  const { base } = await startAccountApi(t, {
    tag: 'devices',
    extraEnv: { DB_TABLE_PREFIX: prefix },
  });
  const login = await request(base, '/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'test-password' },
  });
  assert.equal(login.status, 200);
  const token = login.body.token;

  const desktop = {
    device_uuid: 'desktop-1',
    device_name: 'Desktop One',
    control_code: '100001',
    pairing_code: '654321',
    os: 'macos',
    app_version: '0.5.8',
  };
  assert.equal((await request(base, '/device/register', {
    method: 'POST',
    token,
    body: desktop,
  })).status, 200);

  // 老客户端不懂 app_version，重新登记时不能把已经记下的版本清空。
  assert.equal((await request(base, '/device/register', {
    method: 'POST',
    token,
    body: { ...desktop, app_version: undefined },
  })).status, 200);

  assert.equal((await request(base, '/device/register', {
    method: 'POST',
    token,
    body: {
      device_uuid: 'phone-1',
      device_name: 'Phone One',
      control_code: '100002',
      pairing_code: '123456',
      os: 'android',
      app_version: '0.5.8',
    },
  })).status, 200);

  const listed = await request(base, '/device/list', { token });
  assert.equal(listed.status, 200);
  const byId = new Map(listed.body.map((device) => [device.device_uuid, device]));
  assert.equal(byId.get('legacy-1').app_version, '');
  assert.equal(byId.get('desktop-1').app_version, '0.5.8');
  assert.equal(byId.get('phone-1').app_version, '0.5.8');
  assert.equal(byId.get('phone-1').os, 'android');
});
