// 把旧版 account-api 的 SQLite 数据导入 MySQL。
//
//   DB_HOST=... DB_USER=... DB_PASSWORD=... DB_NAME=unified_myapps \
//     node migrate-sqlite.js /data/account.db [--replace]
//
// 保留原 ID、时间戳和配对码 BLOB；安装包文件仍放在 RELEASES_DIR / APPS_DIR。
const fs = require('node:fs');
const path = require('node:path');
const { openDatabase, tableNames } = require('./db');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  console.error('需要 Node.js 22.5 或更高版本（node:sqlite）');
  process.exit(1);
}

const INSERT_ORDER = [
  'release_apps',
  'releases',
  'release_policy',
  'devices',
  'upload_tokens',
  'notifications',
  'notification_deliveries',
  'apps',
  'app_files',
];
const DELETE_ORDER = [...INSERT_ORDER].reverse();

function parseArgs(argv) {
  let sqlite = '';
  let replace = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--replace') replace = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：node migrate-sqlite.js <account.db> [--replace]');
      process.exit(0);
    } else if (arg.startsWith('-')) {
      throw new Error(`不认识的参数：${arg}`);
    } else if (!sqlite) {
      sqlite = arg;
    } else {
      throw new Error(`多余的参数：${arg}`);
    }
  }
  if (!sqlite) sqlite = process.env.SQLITE_PATH || '/data/account.db';
  return { sqlite: path.resolve(sqlite), replace };
}

function quoteColumn(name) {
  return `\`${String(name).replace(/`/g, '``')}\``;
}

async function insertRows(runner, table, columns, rows) {
  if (!rows.length) return;
  const names = columns.map(quoteColumn).join(', ');
  for (let offset = 0; offset < rows.length; offset += 200) {
    const chunk = rows.slice(offset, offset + 200);
    const placeholders = chunk
      .map(() => `(${columns.map(() => '?').join(', ')})`)
      .join(', ');
    const params = chunk.flatMap((row) => columns.map((column) => row[column]));
    await runner.run(
      `INSERT INTO ${table} (${names}) VALUES ${placeholders}`,
      params,
    );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.sqlite)) {
    throw new Error(`找不到 SQLite 文件：${args.sqlite}`);
  }

  const sqlite = new DatabaseSync(args.sqlite, { readOnly: true });
  const sqliteTables = new Set(
    sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => row.name),
  );
  const sourceCounts = {};
  for (const name of INSERT_ORDER) {
    if (sqliteTables.has(name)) {
      sourceCounts[name] = Number(
        sqlite.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n,
      );
    }
  }

  const db = await openDatabase();
  const T = db.tables;
  const targetTables = tableNames(db.config.prefix);
  const nonEmpty = [];
  for (const name of INSERT_ORDER) {
    const count = (await db.get(`SELECT COUNT(*) AS n FROM ${targetTables[name]}`)).n;
    if (Number(count) > 0) nonEmpty.push(`${db.config.prefix}${name}=${count}`);
  }
  if (nonEmpty.length && !args.replace) {
    throw new Error(`目标表已有数据：${nonEmpty.join(', ')}。确认覆盖时加 --replace`);
  }

  try {
    await db.transaction(async (tx) => {
      if (args.replace) {
        for (const name of DELETE_ORDER) {
          await tx.run(`DELETE FROM ${targetTables[name]}`);
        }
      }

      let defaultReleaseAppId = 1;
      if (sqliteTables.has('release_apps')) {
        const cols = new Set(
          sqlite.prepare('PRAGMA table_info("release_apps")').all().map((c) => c.name),
        );
        const now = Date.now();
        const rows = sqlite.prepare('SELECT * FROM "release_apps" ORDER BY id').all().map((row) => ({
          id: Number(row.id),
          slug: String(row.slug || ''),
          name: String(row.name || ''),
          summary: String(row.summary || ''),
          description: String(row.description || ''),
          bundle_id: String(cols.has('bundle_id') ? row.bundle_id || '' : ''),
          homepage: String(cols.has('homepage') ? row.homepage || '' : ''),
          platforms: String(cols.has('platforms') ? row.platforms || '' : 'windows,macos,linux,android,ios'),
          default_platform: String(cols.has('default_platform') ? row.default_platform || '' : 'windows'),
          version_hint: String(cols.has('version_hint') ? row.version_hint || '' : ''),
          created_at: Number(row.created_at ?? now),
          updated_at: Number(row.updated_at ?? now),
        }));
        await insertRows(tx, T.release_apps, [
          'id', 'slug', 'name', 'summary', 'description', 'bundle_id', 'homepage',
          'platforms', 'default_platform', 'version_hint', 'created_at', 'updated_at',
        ], rows);
        const airhand = await tx.get(
          `SELECT id FROM ${T.release_apps} WHERE slug = 'airhand'`,
        );
        if (airhand) defaultReleaseAppId = Number(airhand.id);
      } else {
        await tx.run(`
          INSERT INTO ${T.release_apps}
            (slug, name, summary, description, bundle_id, homepage, platforms,
             default_platform, version_hint, created_at, updated_at)
          VALUES ('airhand', 'Airhand', '', '', '', '',
                  'windows,macos,linux,android,ios', 'windows', '', ?, ?)
        `, [Date.now(), Date.now()]);
        const airhand = await tx.get(
          `SELECT id FROM ${T.release_apps} WHERE slug = 'airhand'`,
        );
        defaultReleaseAppId = Number(airhand.id);
      }

      if (sqliteTables.has('releases')) {
        const cols = new Set(
          sqlite.prepare('PRAGMA table_info("releases")').all().map((c) => c.name),
        );
        const rows = sqlite.prepare('SELECT * FROM "releases" ORDER BY id').all().map((row) => ({
          id: Number(row.id),
          app_id: Number(cols.has('app_id') ? row.app_id : defaultReleaseAppId),
          platform: String(row.platform || ''),
          channel: String(row.channel || 'stable'),
          version: String(row.version || ''),
          build: Number(row.build || 0),
          build_id: String(cols.has('build_id') ? row.build_id || '' : ''),
          filename: String(row.filename || ''),
          stored: String(row.stored || ''),
          size: Number(row.size || 0),
          sha256: String(row.sha256 || ''),
          notes: String(row.notes || ''),
          mandatory: Number(row.mandatory || 0),
          published: Number(row.published || 0),
          created_at: Number(row.created_at || 0),
          published_at: row.published_at == null ? null : Number(row.published_at),
        }));
        await insertRows(tx, T.releases, [
          'id', 'app_id', 'platform', 'channel', 'version', 'build', 'build_id',
          'filename', 'stored', 'size', 'sha256', 'notes', 'mandatory', 'published',
          'created_at', 'published_at',
        ], rows);
      }

      if (sqliteTables.has('release_policy')) {
        const cols = new Set(
          sqlite.prepare('PRAGMA table_info("release_policy")').all().map((c) => c.name),
        );
        const rows = sqlite.prepare('SELECT * FROM "release_policy"').all().map((row) => ({
          app_id: Number(cols.has('app_id') ? row.app_id : defaultReleaseAppId),
          platform: String(row.platform || ''),
          auto_check: Number(row.auto_check ?? 1),
          interval_hours: Number(row.interval_hours ?? 6),
          min_version: String(row.min_version || ''),
          updated_at: Number(row.updated_at || 0),
        }));
        await insertRows(tx, T.release_policy, [
          'app_id', 'platform', 'auto_check', 'interval_hours', 'min_version', 'updated_at',
        ], rows);
      }

      if (sqliteTables.has('devices')) {
        const cols = new Set(
          sqlite.prepare('PRAGMA table_info("devices")').all().map((c) => c.name),
        );
        const rows = sqlite.prepare('SELECT * FROM "devices"').all().map((row) => ({
          device_uuid: String(row.device_uuid || ''),
          device_name: String(row.device_name || ''),
          control_code: String(row.control_code || ''),
          pairing_code: Buffer.from(row.pairing_code || []).toString('base64'),
          last_seen: Number(row.last_seen || 0),
          remark: String(cols.has('remark') ? row.remark || '' : ''),
          os: String(cols.has('os') ? row.os || '' : ''),
          app_version: String(cols.has('app_version') ? row.app_version || '' : ''),
        }));
        await insertRows(tx, T.devices, [
          'device_uuid', 'device_name', 'control_code', 'pairing_code',
          'last_seen', 'remark', 'os', 'app_version',
        ], rows);
      }

      if (sqliteTables.has('upload_tokens')) {
        const cols = new Set(
          sqlite.prepare('PRAGMA table_info("upload_tokens")').all().map((c) => c.name),
        );
        const rows = sqlite.prepare('SELECT * FROM "upload_tokens" ORDER BY id').all().map((row) => ({
          id: Number(row.id),
          name: String(row.name || ''),
          scope: String(row.scope || ''),
          token: String(row.token || ''),
          expires_at: Number(row.expires_at || 0),
          created_at: Number(row.created_at || 0),
          last_used_at: row.last_used_at == null ? null : Number(row.last_used_at),
          used_count: Number(row.used_count || 0),
          app_slug: String(
            cols.has('app_slug') ? row.app_slug || '' : (row.scope === 'release' ? 'airhand' : ''),
          ),
          platform: String(cols.has('platform') ? row.platform || '' : ''),
        }));
        await insertRows(tx, T.upload_tokens, [
          'id', 'name', 'scope', 'token', 'expires_at', 'created_at',
          'last_used_at', 'used_count', 'app_slug', 'platform',
        ], rows);
      }

      if (sqliteTables.has('notifications')) {
        const rows = sqlite.prepare('SELECT * FROM "notifications" ORDER BY id').all().map((row) => ({
          id: Number(row.id),
          title: String(row.title || ''),
          body: String(row.body || ''),
          created_at: Number(row.created_at || 0),
          expires_at: Number(row.expires_at || 0),
        }));
        await insertRows(tx, T.notifications, [
          'id', 'title', 'body', 'created_at', 'expires_at',
        ], rows);
      }

      if (sqliteTables.has('notification_deliveries')) {
        const rows = sqlite.prepare('SELECT * FROM "notification_deliveries"').all().map((row) => ({
          notification_id: Number(row.notification_id),
          device_uuid: String(row.device_uuid || ''),
          created_at: Number(row.created_at || 0),
          delivered_at: row.delivered_at == null ? null : Number(row.delivered_at),
          acked_at: row.acked_at == null ? null : Number(row.acked_at),
        }));
        await insertRows(tx, T.notification_deliveries, [
          'notification_id', 'device_uuid', 'created_at', 'delivered_at', 'acked_at',
        ], rows);
      }

      if (sqliteTables.has('apps')) {
        const rows = sqlite.prepare('SELECT * FROM "apps" ORDER BY id').all().map((row) => ({
          id: Number(row.id),
          slug: String(row.slug || ''),
          name: String(row.name || ''),
          summary: String(row.summary || ''),
          description: String(row.description || ''),
          homepage: String(row.homepage || ''),
          created_at: Number(row.created_at || 0),
          updated_at: Number(row.updated_at || 0),
        }));
        await insertRows(tx, T.apps, [
          'id', 'slug', 'name', 'summary', 'description', 'homepage', 'created_at', 'updated_at',
        ], rows);
      }

      if (sqliteTables.has('app_files')) {
        const rows = sqlite.prepare('SELECT * FROM "app_files" ORDER BY id').all().map((row) => ({
          id: Number(row.id),
          app_id: Number(row.app_id),
          version: String(row.version || ''),
          filename: String(row.filename || ''),
          stored: String(row.stored || ''),
          size: Number(row.size || 0),
          sha256: String(row.sha256 || ''),
          notes: String(row.notes || ''),
          downloads: Number(row.downloads || 0),
          created_at: Number(row.created_at || 0),
        }));
        await insertRows(tx, T.app_files, [
          'id', 'app_id', 'version', 'filename', 'stored', 'size', 'sha256',
          'notes', 'downloads', 'created_at',
        ], rows);
      }
    });

    const results = [];
    for (const name of INSERT_ORDER) {
      if (!(name in sourceCounts)) continue;
      const target = Number((await db.get(
        `SELECT COUNT(*) AS n FROM ${targetTables[name]}`,
      )).n);
      results.push({ table: `${db.config.prefix}${name}`, source: sourceCounts[name], target });
      if (target !== sourceCounts[name]) {
        throw new Error(`${db.config.prefix}${name} 行数不一致：${sourceCounts[name]} -> ${target}`);
      }
    }
    console.log('SQLite -> MySQL 导入完成：');
    for (const row of results) {
      console.log(`${row.table}\t${row.source} -> ${row.target}`);
    }
  } finally {
    sqlite.close();
    await db.close();
  }
}

main().catch((error) => {
  console.error('导入失败：', error.message || error);
  process.exit(1);
});
