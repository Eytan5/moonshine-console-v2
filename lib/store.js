'use strict';
/**
 * Persistence: Postgres when DATABASE_URL is set, otherwise a JSON file under DATA_DIR.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function rowFromDb(r) {
  if (!r) return null;
  return {
    key: r.key,
    hwid: r.hwid || null,
    status: r.status,
    player: r.player || null,
    version: r.version || null,
    created_at: r.created_at instanceof Date ? r.created_at.getTime() : Number(r.created_at),
    bound_at: r.bound_at == null ? null : (r.bound_at instanceof Date ? r.bound_at.getTime() : Number(r.bound_at)),
    last_seen: r.last_seen == null ? null : (r.last_seen instanceof Date ? r.last_seen.getTime() : Number(r.last_seen)),
    online: !!r.online,
  };
}

function logFromDb(r) {
  if (!r) return null;
  return {
    id: r.id,
    ts: r.ts instanceof Date ? r.ts.getTime() : Number(r.ts),
    user: r.user,
    target: r.target || null,
    mode: r.mode,
    text: r.text,
    client: r.client || null,
    status: r.status,
    detail: r.detail || null,
    executedBy: r.executed_by || null,
  };
}

async function createPostgresStore(databaseUrl) {
  const { Pool } = require('pg');
  // Neon (and most managed Postgres) need TLS. Idle clients are released so free Neon
  // compute can scale-to-zero; the next query wakes it (hundreds of ms).
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.PGSSL === '0' ? false : { rejectUnauthorized: false },
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: Number(process.env.PG_IDLE_MS || 20_000),
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_MS || 15_000),
  });
  pool.on('error', (err) => console.error('pg pool error', err.message));
  const schema = fs.readFileSync(path.join(__dirname, '..', 'sql', 'schema.sql'), 'utf8');
  await pool.query(schema);

  return {
    kind: 'postgres',
    async close() { await pool.end(); },

    async listKeys() {
      const { rows } = await pool.query('SELECT * FROM license_keys ORDER BY created_at DESC');
      return rows.map(rowFromDb);
    },
    async getKey(key) {
      const { rows } = await pool.query('SELECT * FROM license_keys WHERE key = $1', [key]);
      return rowFromDb(rows[0]);
    },
    async createKey(key) {
      const { rows } = await pool.query(
        `INSERT INTO license_keys (key, status, created_at, online)
         VALUES ($1, 'active', NOW(), FALSE) RETURNING *`,
        [key]
      );
      return rowFromDb(rows[0]);
    },
    async updateKey(key, patch) {
      const cur = await this.getKey(key);
      if (!cur) return null;
      const next = { ...cur, ...patch };
      const { rows } = await pool.query(
        `UPDATE license_keys SET
           hwid = $2, status = $3, player = $4, version = $5,
           bound_at = $6, last_seen = $7, online = $8
         WHERE key = $1 RETURNING *`,
        [
          key,
          next.hwid,
          next.status,
          next.player,
          next.version,
          next.bound_at == null ? null : new Date(next.bound_at),
          next.last_seen == null ? null : new Date(next.last_seen),
          !!next.online,
        ]
      );
      return rowFromDb(rows[0]);
    },
    async deleteKey(key) {
      await pool.query('DELETE FROM license_keys WHERE key = $1', [key]);
    },
    async findActiveByHwid(hwid) {
      const { rows } = await pool.query(
        `SELECT * FROM license_keys WHERE hwid = $1 AND status = 'active'`,
        [hwid]
      );
      return rows.map(rowFromDb);
    },
    async setOnlineByHwid(hwid, online) {
      if (!hwid) return;
      await pool.query(
        `UPDATE license_keys SET online = $2, last_seen = CASE WHEN $2 THEN NOW() ELSE last_seen END
         WHERE hwid = $1`,
        [hwid, !!online]
      );
    },
    async setAllOffline() {
      await pool.query('UPDATE license_keys SET online = FALSE');
    },

    async loadLog(limit = 500) {
      const { rows } = await pool.query(
        `SELECT * FROM command_log ORDER BY ts DESC LIMIT $1`,
        [limit]
      );
      return rows.map(logFromDb).reverse();
    },
    async appendLog(entry) {
      await pool.query(
        `INSERT INTO command_log (id, ts, "user", target, mode, text, client, status, detail, executed_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status, detail = EXCLUDED.detail, executed_by = EXCLUDED.executed_by`,
        [
          entry.id,
          new Date(entry.ts),
          entry.user,
          entry.target || null,
          entry.mode,
          entry.text,
          entry.client || null,
          entry.status,
          entry.detail || null,
          entry.executedBy || null,
        ]
      );
    },
    async updateLog(id, patch) {
      const { rows } = await pool.query('SELECT * FROM command_log WHERE id = $1', [id]);
      if (!rows[0]) return null;
      const cur = logFromDb(rows[0]);
      const next = { ...cur, ...patch };
      await pool.query(
        `UPDATE command_log SET status = $2, detail = $3, executed_by = $4 WHERE id = $1`,
        [id, next.status, next.detail || null, next.executedBy || null]
      );
      return next;
    },
  };
}

function createJsonStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const keysFile = path.join(dataDir, 'keys.json');
  const logFile = path.join(dataDir, 'log.jsonl');

  let keys = [];
  if (fs.existsSync(keysFile)) {
    try { keys = JSON.parse(fs.readFileSync(keysFile, 'utf8')); } catch { keys = []; }
  }
  const saveKeys = () => fs.writeFileSync(keysFile, JSON.stringify(keys, null, 2));

  let log = [];
  if (fs.existsSync(logFile)) {
    for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { log.push(JSON.parse(line)); } catch {}
    }
    const byId = new Map();
    for (const e of log) {
      const { _update, ...rest } = e;
      byId.set(e.id, { ...(byId.get(e.id) || {}), ...rest });
    }
    log = [...byId.values()];
  }
  const logStream = fs.createWriteStream(logFile, { flags: 'a' });

  return {
    kind: 'json',
    async close() { logStream.end(); },

    async listKeys() {
      return keys.slice().sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    },
    async getKey(key) {
      return keys.find((k) => k.key === key) || null;
    },
    async createKey(key) {
      const row = {
        key,
        hwid: null,
        status: 'active',
        player: null,
        version: null,
        created_at: Date.now(),
        bound_at: null,
        last_seen: null,
        online: false,
      };
      keys.push(row);
      saveKeys();
      return { ...row };
    },
    async updateKey(key, patch) {
      const i = keys.findIndex((k) => k.key === key);
      if (i < 0) return null;
      keys[i] = { ...keys[i], ...patch };
      saveKeys();
      return { ...keys[i] };
    },
    async deleteKey(key) {
      keys = keys.filter((k) => k.key !== key);
      saveKeys();
    },
    async findActiveByHwid(hwid) {
      return keys.filter((k) => k.hwid === hwid && k.status === 'active').map((k) => ({ ...k }));
    },
    async setOnlineByHwid(hwid, online) {
      if (!hwid) return;
      let changed = false;
      for (const k of keys) {
        if (k.hwid === hwid) {
          k.online = !!online;
          if (online) k.last_seen = Date.now();
          changed = true;
        }
      }
      if (changed) saveKeys();
    },
    async setAllOffline() {
      for (const k of keys) k.online = false;
      saveKeys();
    },

    async loadLog(limit = 500) {
      return log.slice(-limit);
    },
    async appendLog(entry) {
      log.push(entry);
      logStream.write(JSON.stringify(entry) + '\n');
    },
    async updateLog(id, patch) {
      const e = log.find((x) => x.id === id);
      if (!e) return null;
      Object.assign(e, patch);
      logStream.write(JSON.stringify({ ...e, _update: true }) + '\n');
      return e;
    },
  };
}

async function openStore({ databaseUrl, dataDir }) {
  if (databaseUrl) return createPostgresStore(databaseUrl);
  return createJsonStore(dataDir);
}

module.exports = { openStore };
