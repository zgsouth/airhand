const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { tableNames } = require('./db');

function mysqlConfigured() {
  return Boolean(process.env.DB_HOST && process.env.DB_USER && process.env.DB_NAME);
}

function mysqlConfig() {
  return {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME,
    connectionLimit: 5,
  };
}

function makePrefix(tag = 'test') {
  const safe = String(tag).replace(/[^a-z0-9_]/gi, '').slice(0, 8) || 'test';
  return `airhand_${safe}_${process.pid}_${Date.now().toString(36)}_`;
}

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
  const deadline = Date.now() + 15_000;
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

async function dropTables(prefix) {
  if (!mysqlConfigured() || !prefix) return;
  const config = mysqlConfig();
  const connection = await mysql.createConnection(config);
  try {
    for (const name of Object.values(tableNames(prefix)).reverse()) {
      await connection.query(`DROP TABLE IF EXISTS ${name}`);
    }
  } finally {
    await connection.end();
  }
}

async function startAccountApi(t, { tag = 'test', extraEnv = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `airhand-account-${tag}-`));
  const prefix = extraEnv.DB_TABLE_PREFIX || makePrefix(tag);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const output = [];
  const config = mysqlConfig();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      DB_HOST: config.host,
      DB_PORT: String(config.port),
      DB_USER: config.user,
      DB_PASSWORD: config.password,
      DB_NAME: config.database,
      DB_TABLE_PREFIX: prefix,
      RELEASES_DIR: path.join(root, 'releases'),
      APPS_DIR: path.join(root, 'apps'),
      AUTH_USERNAME: 'admin',
      AUTH_PASSWORD: 'test-password',
      TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
      DEVICE_SECRET: crypto.randomBytes(32).toString('base64'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => output.push(chunk.toString()));
  child.stderr.on('data', (chunk) => output.push(chunk.toString()));

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
    }
    await dropTables(prefix).catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  await waitForServer(base, child, output);
  return { base, root, prefix };
}

module.exports = {
  dropTables,
  freePort,
  makePrefix,
  mysqlConfig,
  mysqlConfigured,
  request,
  startAccountApi,
};
