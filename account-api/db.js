const mysql = require('mysql2/promise');

const TABLE_BASES = [
  'devices',
  'release_apps',
  'releases',
  'release_policy',
  'upload_tokens',
  'notifications',
  'notification_deliveries',
  'apps',
  'app_files',
];

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function normalizeParams(params) {
  return params.map((value) => (value === undefined ? null : value));
}

function loadConfig(env = process.env) {
  const host = String(env.DB_HOST || '127.0.0.1').trim();
  const port = Number(env.DB_PORT || 3306);
  const user = String(env.DB_USER || '').trim();
  const password = String(env.DB_PASSWORD ?? '');
  const database = String(env.DB_NAME || 'unified_myapps').trim();
  const prefix = String(env.DB_TABLE_PREFIX || 'airhand_').trim();
  const connectionLimit = Number(env.DB_CONNECTION_LIMIT || 10);

  if (!host) throw new Error('缺少 DB_HOST');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('DB_PORT 必须是有效端口');
  }
  if (!user) throw new Error('缺少 DB_USER');
  if (!database) throw new Error('缺少 DB_NAME');
  if (!IDENTIFIER.test(prefix)) {
    throw new Error('DB_TABLE_PREFIX 只能包含字母、数字和下划线');
  }
  if (!Number.isInteger(connectionLimit) || connectionLimit <= 0) {
    throw new Error('DB_CONNECTION_LIMIT 必须是正整数');
  }

  return { host, port, user, password, database, prefix, connectionLimit };
}

function tableNames(prefix) {
  return Object.freeze(Object.fromEntries(
    TABLE_BASES.map((name) => [name, `\`${prefix}${name}\``]),
  ));
}

class SqlRunner {
  constructor(executor, tables) {
    this.executor = executor;
    this.tables = tables;
  }

  async all(sql, params = []) {
    const [rows] = await this.executor.execute(sql, normalizeParams(params));
    return rows;
  }

  async get(sql, params = []) {
    const rows = await this.all(sql, params);
    return rows[0];
  }

  async run(sql, params = []) {
    const [result] = await this.executor.execute(sql, normalizeParams(params));
    return {
      changes: Number(result.affectedRows || 0),
      insertId: Number(result.insertId || 0),
    };
  }

  async exec(sql) {
    await this.executor.query(sql);
  }
}

class Database extends SqlRunner {
  constructor(pool, config) {
    super(pool, tableNames(config.prefix));
    this.pool = pool;
    this.config = config;
  }

  async transaction(fn) {
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      const tx = new SqlRunner(connection, this.tables);
      const result = await fn(tx);
      await connection.commit();
      return result;
    } catch (error) {
      try {
        await connection.rollback();
      } catch {
        // Preserve the original failure.
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}

async function createSchema(db) {
  const T = db.tables;
  const statements = [
    `CREATE TABLE IF NOT EXISTS ${T.devices} (
      device_uuid  VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      device_name  VARCHAR(255) NOT NULL DEFAULT '',
      control_code VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      pairing_code VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      last_seen    BIGINT NOT NULL DEFAULT 0,
      remark       VARCHAR(255) NOT NULL DEFAULT '',
      os           VARCHAR(32) NOT NULL DEFAULT '',
      app_version  VARCHAR(64) NOT NULL DEFAULT '',
      PRIMARY KEY (device_uuid),
      KEY idx_airhand_devices_control_code (control_code)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS ${T.release_apps} (
      id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      slug             VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      name             VARCHAR(255) NOT NULL,
      summary          TEXT NOT NULL,
      description      LONGTEXT NOT NULL,
      bundle_id        VARCHAR(255) NOT NULL DEFAULT '',
      homepage         VARCHAR(1024) NOT NULL DEFAULT '',
      platforms        VARCHAR(255) NOT NULL DEFAULT '',
      default_platform VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      version_hint     VARCHAR(64) NOT NULL DEFAULT '',
      created_at       BIGINT NOT NULL,
      updated_at       BIGINT NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uk_airhand_release_apps_slug (slug)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS ${T.releases} (
      id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      app_id       BIGINT UNSIGNED NOT NULL,
      platform     VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      channel      VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'stable',
      version      VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      build        BIGINT NOT NULL,
      build_id     VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      filename     VARCHAR(512) NOT NULL,
      \`stored\`     VARCHAR(512) NOT NULL,
      size         BIGINT UNSIGNED NOT NULL,
      sha256       CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      notes        LONGTEXT NOT NULL,
      mandatory    TINYINT NOT NULL DEFAULT 0,
      published    TINYINT NOT NULL DEFAULT 0,
      created_at   BIGINT NOT NULL,
      published_at BIGINT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uk_airhand_releases_version (app_id, platform, channel, version),
      KEY idx_airhand_releases_lookup (app_id, platform, channel, published, build),
      KEY idx_airhand_releases_app (app_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS ${T.release_policy} (
      app_id         BIGINT UNSIGNED NOT NULL,
      platform       VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      auto_check     TINYINT NOT NULL DEFAULT 1,
      interval_hours INT NOT NULL DEFAULT 6,
      min_version    VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      updated_at     BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (app_id, platform)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS ${T.upload_tokens} (
      id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      name         VARCHAR(255) NOT NULL,
      scope        VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      token        VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      expires_at   BIGINT NOT NULL,
      created_at   BIGINT NOT NULL,
      last_used_at BIGINT NULL,
      used_count   BIGINT UNSIGNED NOT NULL DEFAULT 0,
      app_slug     VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      platform     VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
      PRIMARY KEY (id),
      UNIQUE KEY uk_airhand_upload_tokens_token (token),
      KEY idx_airhand_upload_tokens_scope (scope, id),
      KEY idx_airhand_upload_tokens_scope_app (scope, app_slug, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS ${T.notifications} (
      id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      title      VARCHAR(255) NOT NULL,
      body       TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS ${T.notification_deliveries} (
      notification_id BIGINT UNSIGNED NOT NULL,
      device_uuid     VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      created_at      BIGINT NOT NULL,
      delivered_at    BIGINT NULL,
      acked_at        BIGINT NULL,
      PRIMARY KEY (notification_id, device_uuid),
      KEY idx_airhand_notification_deliveries_pending (device_uuid, delivered_at, acked_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS ${T.apps} (
      id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      slug        VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      name        VARCHAR(255) NOT NULL,
      summary     TEXT NOT NULL,
      description LONGTEXT NOT NULL,
      homepage    VARCHAR(1024) NOT NULL DEFAULT '',
      created_at  BIGINT NOT NULL,
      updated_at  BIGINT NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uk_airhand_apps_slug (slug)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

    `CREATE TABLE IF NOT EXISTS ${T.app_files} (
      id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      app_id     BIGINT UNSIGNED NOT NULL,
      version    VARCHAR(64) NOT NULL DEFAULT '',
      filename   VARCHAR(512) NOT NULL,
      \`stored\`   VARCHAR(512) NOT NULL,
      size       BIGINT UNSIGNED NOT NULL,
      sha256     CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      notes      LONGTEXT NOT NULL,
      downloads  BIGINT UNSIGNED NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      PRIMARY KEY (id),
      KEY idx_airhand_app_files_app (app_id, created_at, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  ];

  for (const sql of statements) await db.exec(sql);

  await ensureColumn(db, 'devices', 'app_version', "VARCHAR(64) NOT NULL DEFAULT '' AFTER os");
  await ensureColumn(db, 'releases', 'build_id', "VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' AFTER build");
}

async function ensureColumn(db, tableKey, columnName, definition) {
  const table = `${db.config.prefix}${tableKey}`;
  const column = await db.get(`
    SELECT COUNT(*) AS count
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = ?
      AND COLUMN_NAME = ?
  `, [table, columnName]);
  if (Number(column?.count || 0) > 0) return;
  try {
    await db.exec(
      `ALTER TABLE ${db.tables[tableKey]} ADD COLUMN \`${columnName}\` ${definition}`,
    );
  } catch (error) {
    // 两个实例同时启动时，另一个实例可能已经补上这一列。
    if (error?.code !== 'ER_DUP_FIELDNAME') throw error;
  }
}

async function openDatabase(overrides = {}) {
  const config = { ...loadConfig(process.env), ...overrides };
  const pool = mysql.createPool({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    waitForConnections: true,
    connectionLimit: config.connectionLimit,
    queueLimit: 0,
    charset: 'utf8mb4',
    timezone: 'Z',
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
  });
  const db = new Database(pool, config);
  try {
    await db.exec('SELECT 1');
    await createSchema(db);
  } catch (error) {
    await db.close().catch(() => {});
    throw error;
  }
  return db;
}

module.exports = {
  openDatabase,
  tableNames,
  TABLE_BASES,
};
