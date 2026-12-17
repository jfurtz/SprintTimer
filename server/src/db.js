'use strict';
// Small database layer: SQLite (built in, default) or PostgreSQL (optional "pg" package). Same SQL for both; "?" placeholders.
const fs = require('fs'), path = require('path');

const MIGRATIONS = [
  [ // 1
    `CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, tenant TEXT NOT NULL, name TEXT, email TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at BIGINT NOT NULL, last_login BIGINT)`,
    `CREATE TABLE IF NOT EXISTS user_state(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL, updated_at BIGINT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS credentials(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, refresh_enc TEXT, access_enc TEXT, access_exp BIGINT, updated_at BIGINT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf TEXT NOT NULL, created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)`,
    `CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY, ts BIGINT NOT NULL, user_id TEXT, action TEXT NOT NULL, detail TEXT)`,
    `CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts)`
  ]
];

async function open(url) {
  let db;
  if (/^sqlite:/i.test(url)) {
    const file = url.replace(/^sqlite:(\/\/)?/i, '');
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    const s = new DatabaseSync(file);
    s.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL;');
    db = {
      kind: 'sqlite',
      q: async (sql, p = []) => s.prepare(sql).all(...p),
      run: async (sql, p = []) => Number(s.prepare(sql).run(...p).changes),
      exec: async (sql) => s.exec(sql),
      close: async () => s.close()
    };
  } else if (/^postgres(ql)?:/i.test(url)) {
    let pg; try { pg = require('pg'); } catch (e) { throw new Error('PostgreSQL needs the "pg" package: run "npm install pg" in the server folder (the Docker image includes it).'); }
    pg.types.setTypeParser(20, Number); // BIGINT -> number
    const pool = new pg.Pool({ connectionString: url, max: 10 });
    const cv = (sql) => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
    db = {
      kind: 'postgres',
      q: async (sql, p = []) => (await pool.query(cv(sql), p)).rows,
      run: async (sql, p = []) => (await pool.query(cv(sql), p)).rowCount,
      exec: async (sql) => { await pool.query(sql); },
      close: async () => pool.end()
    };
  } else throw new Error('DB_URL must start with sqlite: or postgres://');

  await db.exec('CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL)');
  const r = await db.q('SELECT MAX(version) AS v FROM schema_version');
  let cur = (r[0] && r[0].v) || 0;
  for (let v = cur; v < MIGRATIONS.length; v++) {
    for (const stmt of MIGRATIONS[v]) await db.exec(stmt);
    await db.run('INSERT INTO schema_version(version) VALUES (?)', [v + 1]);
  }
  return db;
}
module.exports = { open };
