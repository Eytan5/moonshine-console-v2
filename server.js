'use strict';
/**
 * MoonShine Console v2 — DB-backed licenses + WS bridge.
 *  - GET  /             public static frontend (data gated by access code)
 *  - POST /api/login    {code, name} -> {session}
 *  - WS   /ws/web       browsers (auth: ?session=...)
 *  - WS   /ws/mod       Minecraft clients (auth: ?token=... or Authorization: Bearer)
 *  - POST /api/license/validate  {key, hwid} (also via WS type:license)
 *  - REST /api/keys/*   admin key management (session-gated)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { openStore } = require('./lib/store');
const { generateKeyString, normalizeKey, normalizeHwid, validateAndBind } = require('./lib/license');

// ---------- config ----------
for (const line of fs.existsSync(path.join(__dirname, '.env')) ? fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n') : []) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const PORT = Number(process.env.PORT || 8787);
const ACCESS_CODE = process.env.ACCESS_CODE;
const MOD_TOKEN = process.env.MOD_TOKEN;
if (!ACCESS_CODE || !MOD_TOKEN) {
  console.error('ACCESS_CODE and MOD_TOKEN must be set (.env or environment)');
  process.exit(1);
}
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATABASE_URL = process.env.DATABASE_URL || '';

const MAX_CMD = 256;
const MAX_LOG_SEND = 500;
const MODES = new Set(['chat', 'command', 'whisper']);

// Sensitive command redaction on the shared feed (/login /reg /l …)
const SENSITIVE_CMD = /^(?:\/)?(?:login|reg|l|register|passwd|password|token)\b/i;
function redactText(text) {
  const t = String(text || '');
  if (!SENSITIVE_CMD.test(t.trim())) return t;
  const parts = t.trim().split(/\s+/);
  if (parts.length <= 1) return parts[0] + ' ***';
  return parts[0] + ' ***';
}

const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u00a7]/g, '').trim().slice(0, max);
const normCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

let store;
let log = [];

async function boot() {
  store = await openStore({ databaseUrl: DATABASE_URL || null, dataDir: DATA_DIR });
  await store.setAllOffline();
  log = await store.loadLog(MAX_LOG_SEND);
  console.log(`Store: ${store.kind}${DATABASE_URL ? ' (DATABASE_URL)' : ' (JSON file @ ' + DATA_DIR + ')'}`);
  startHttp();
}

// ---------- sessions & brute-force ----------
const sessions = new Map();
const attempts = new Map();
function ipOf(req) {
  return (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .toString().split(',')[0].trim();
}

function requireSession(req, res) {
  const s = sessions.get(String(req.body?.session || req.query?.session || req.headers['x-session'] || ''));
  if (!s) { res.status(401).json({ error: 'Log in first.' }); return null; }
  return s;
}

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '16kb' }));
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy':
      "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self' ws: wss:; img-src 'self' data:",
  });
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', (req, res) => {
  const ip = ipOf(req);
  const a = attempts.get(ip) || { n: 0, until: 0 };
  if (Date.now() < a.until) {
    return res.status(429).json({ error: `Too many attempts. Try again in ${Math.ceil((a.until - Date.now()) / 1000)}s.` });
  }
  const name = clean(req.body?.name, 24);
  if (!safeEq(normCode(req.body?.code), normCode(ACCESS_CODE))) {
    a.n++;
    if (a.n >= 5) a.until = Date.now() + 60_000 * Math.min(30, 2 ** (a.n - 5));
    attempts.set(ip, a);
    return res.status(401).json({ error: 'Wrong access code.' });
  }
  attempts.delete(ip);
  if (!name) return res.status(400).json({ error: 'Pick a display name.' });
  const session = crypto.randomBytes(24).toString('base64url');
  sessions.set(session, { name, created: Date.now() });
  res.json({ session, name });
});

app.get('/api/health', (_req, res) =>
  res.json({ ok: true, mods: modClients().length, store: store?.kind || 'booting', features: ['license', 'friends', 'fwp', 'ftarget', 'flive'] })
);

// ---------- license validate (HTTPS) ----------
app.post('/api/license/validate', async (req, res) => {
  try {
    const result = await validateAndBind(store, req.body?.key, req.body?.hwid, {
      player: clean(req.body?.player, 16),
      version: clean(req.body?.version, 16),
    });
    if (result.ok) {
      broadcastKeys();
      return res.json({ type: 'license', ok: true });
    }
    res.json({ type: 'license', ok: false, reason: result.reason || 'unknown' });
  } catch (e) {
    console.error('license validate', e);
    res.status(500).json({ type: 'license', ok: false, reason: 'unknown' });
  }
});

// ---------- admin keys API ----------
function publicKey(row) {
  return {
    key: row.key,
    hwid: row.hwid,
    status: row.status,
    player: row.player,
    version: row.version,
    createdAt: row.created_at,
    boundAt: row.bound_at,
    lastSeen: row.last_seen,
    online: !!row.online || isHwidOnline(row.hwid),
  };
}

app.get('/api/keys', async (req, res) => {
  const s = requireSession(req, res); if (!s) return;
  const list = await store.listKeys();
  res.json({ keys: list.map(publicKey) });
});

app.post('/api/keys/generate', async (req, res) => {
  const s = requireSession(req, res); if (!s) return;
  let key, row;
  for (let i = 0; i < 5; i++) {
    key = generateKeyString();
    if (!(await store.getKey(key))) {
      row = await store.createKey(key);
      break;
    }
  }
  if (!row) return res.status(500).json({ error: 'Could not allocate a unique key.' });
  await appendLog({
    id: crypto.randomUUID(),
    ts: Date.now(),
    user: s.name,
    mode: 'keygen',
    text: 'generated license key',
    status: 'executed',
    client: 'console',
    target: null,
  });
  broadcastKeys();
  res.json({ key: row.key, status: row.status });
});

app.post('/api/keys/revoke', async (req, res) => {
  const s = requireSession(req, res); if (!s) return;
  const key = normalizeKey(req.body?.key);
  const row = await store.getKey(key);
  if (!row) return res.status(404).json({ error: 'Key not found.' });
  const updated = await store.updateKey(key, { status: 'revoked', online: false });
  pushLicenseRevoke(row.hwid);
  await appendLog({
    id: crypto.randomUUID(),
    ts: Date.now(),
    user: s.name,
    mode: 'keygen',
    text: 'revoked license key',
    status: 'executed',
    client: 'console',
    target: null,
  });
  broadcastKeys();
  res.json({ key: updated.key, status: updated.status });
});

app.post('/api/keys/reset-binding', async (req, res) => {
  const s = requireSession(req, res); if (!s) return;
  const key = normalizeKey(req.body?.key);
  const row = await store.getKey(key);
  if (!row) return res.status(404).json({ error: 'Key not found.' });
  const updated = await store.updateKey(key, {
    hwid: null,
    bound_at: null,
    player: null,
    version: null,
    online: false,
  });
  broadcastKeys();
  res.json({ key: updated.key, status: updated.status, hwid: null });
});

app.post('/api/keys/delete', async (req, res) => {
  const s = requireSession(req, res); if (!s) return;
  const key = normalizeKey(req.body?.key);
  const row = await store.getKey(key);
  if (!row) return res.status(404).json({ error: 'Key not found.' });
  await store.deleteKey(key);
  if (row.hwid) pushLicenseRevoke(row.hwid);
  broadcastKeys();
  res.json({ ok: true });
});

// ---------- websockets ----------
const server = http.createServer(app);
const webWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });
const modWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/ws/web') {
    const s = sessions.get(url.searchParams.get('session') || '');
    if (!s) return reject(socket, 401);
    webWss.handleUpgrade(req, socket, head, (ws) => {
      ws.user = s.name;
      webWss.emit('connection', ws, req);
    });
  } else if (url.pathname === '/ws/mod') {
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const tok = bearer || url.searchParams.get('token') || '';
    if (!safeEq(tok, MOD_TOKEN)) return reject(socket, 401);
    modWss.handleUpgrade(req, socket, head, (ws) => modWss.emit('connection', ws, req));
  } else reject(socket, 404);
});
function reject(socket, code) {
  socket.write(`HTTP/1.1 ${code} ${code === 401 ? 'Unauthorized' : 'Not Found'}\r\n\r\n`);
  socket.destroy();
}

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const broadcastWeb = (obj) => { for (const ws of webWss.clients) send(ws, obj); };
const modClients = () => [...modWss.clients].filter((w) => w.readyState === 1);
const clientList = () => modClients().map((w) => ({
  id: w.cid,
  player: w.player || 'unknown',
  since: w.since,
  hwid: w.hwid || null,
  key: w.licenseKey || null,
}));
const online = () => [...new Set([...webWss.clients].map((w) => w.user))];
const presence = () => broadcastWeb({ type: 'presence', clients: clientList(), users: online() });

function isHwidOnline(hwid) {
  if (!hwid) return false;
  return modClients().some((c) => c.hwid === hwid);
}

async function broadcastKeys() {
  const list = await store.listKeys();
  broadcastWeb({ type: 'keys', keys: list.map(publicKey) });
}

function pushLicenseRevoke(hwid) {
  if (!hwid) return;
  for (const c of modClients()) {
    if (c.hwid === hwid) send(c, { type: 'license', ok: false, reason: 'revoked' });
  }
}

async function appendLog(entry) {
  log.push(entry);
  if (log.length > MAX_LOG_SEND * 2) log = log.slice(-MAX_LOG_SEND);
  await store.appendLog(entry);
  broadcastWeb({ type: 'entry', entry });
}

async function updateLogEntry(id, patch) {
  const e = log.find((x) => x.id === id);
  if (e) Object.assign(e, patch);
  const updated = await store.updateLog(id, patch);
  if (updated) broadcastWeb({ type: 'update', entry: updated });
  return updated || e;
}

// keepalive
setInterval(() => {
  for (const wss of [webWss, modWss]) {
    for (const ws of wss.clients) {
      if (ws.alive === false) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }
}, 25_000);


// ---------- 1.57.0 friends relay (mutual friends only) ----------
// share: {type:'share', on, server, friends:[...]}  -> remembers the list (DB friend_links) and sends a waypoint sync
// fpos:  {type:'fpos', server, name, dim, x, y, z}  -> relayed live to mutual friends on the same server (not stored)
// fwp:   {type:'fwp', op:'add'|'del', ...}           -> friend waypoints, stored in DB friend_waypoints, relayed
// ftarget: {type:'ftarget', server, target}         -> "I locked onto <target>", relayed live (not stored)
const NAME_RE = /^[a-z0-9_]{1,16}$/;
const SERVER_RE = /^[a-z0-9._:\[\]-]{1,128}$/;
const DIM_RE = /^[a-z0-9_.-]{1,64}:[a-z0-9_./-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const normName = (s) => { const n = String(s || '').trim().toLowerCase(); return NAME_RE.test(n) ? n : ''; };
const normServer = (s) => {
  let v = String(s || '').trim().toLowerCase();
  if (v.endsWith(':25565')) v = v.slice(0, -6);
  if (v.endsWith('.')) v = v.slice(0, -1);
  return SERVER_RE.test(v) && !v.startsWith('sp_') ? v : '';
};
const coord = (v) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 30_000_000 ? Math.round(v) : null);
const me = (ws) => normName(ws.player);
function liveMutual(a, b) {
  return a !== b && a.share?.on && b.share?.on && a.share.server === b.share.server
    && a.share.friends.has(me(b)) && b.share.friends.has(me(a));
}
function friendPeers(ws) {
  return modClients().filter((c) => liveMutual(ws, c));
}
async function sendFwpSync(ws) {
  if (!ws.share?.on || !me(ws)) return;
  try {
    const owners = (await store.mutualFriends(me(ws))).filter((o) => ws.share.friends.has(o));
    const items = await store.listFwp(owners, ws.share.server);
    send(ws, { type: 'fwp', op: 'sync', server: ws.share.server, items });
  } catch (e) {
    console.error('fwp sync', e.message);
  }
}
async function onFriendMessage(ws, m) {
  const name = me(ws);
  if (!name) return;
  if (m.type === 'share') {
    const on = !!m.on && !!normServer(m.server);
    const friends = on && Array.isArray(m.friends) ? [...new Set(m.friends.map(normName).filter(Boolean))].slice(0, 200) : [];
    const wasLive = ws.share?.live ? { server: ws.share.server, peers: friendPeers(ws).filter((c) => c.share.live) } : null;
    ws.share = { on, server: on ? normServer(m.server) : '', friends: new Set(friends), live: on && !!m.live };
    // live markers switched off (or left the server): tell the friends that were seeing us
    if (wasLive && (!ws.share.live || ws.share.server !== wasLive.server)) {
      for (const c of wasLive.peers) send(c, { type: 'flive', server: wasLive.server, name: ws.player, off: true });
    }
    if (on) {
      try { await store.setFriends(name, friends); } catch (e) { console.error('setFriends', e.message); }
      await sendFwpSync(ws);
      // friends that are already online get a fresh sync too (a new mutual link may have appeared)
      for (const c of friendPeers(ws)) sendFwpSync(c);
    }
  } else if (m.type === 'fpos') {
    if (!ws.share?.on || normServer(m.server) !== ws.share.server) return;
    const x = coord(m.x), y = coord(m.y), z = coord(m.z), dim = String(m.dim || '');
    if (x === null || y === null || z === null || !DIM_RE.test(dim)) return;
    const out = { type: 'fpos', server: ws.share.server, name: ws.player, dim, x: m.x, y: m.y, z: m.z };
    for (const c of friendPeers(ws)) send(c, out);
  } else if (m.type === 'flive') {
    // 1.57.0 live friend markers: relayed only when BOTH sides have live markers on (and are mutual friends)
    if (!ws.share?.on || !ws.share.live || normServer(m.server) !== ws.share.server) return;
    const dim = String(m.dim || '');
    const ok = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 30_000_000;
    if (!ok(m.x) || !ok(m.y) || !ok(m.z) || !DIM_RE.test(dim)) return;
    const out = { type: 'flive', server: ws.share.server, name: ws.player, dim, x: m.x, y: m.y, z: m.z };
    for (const c of friendPeers(ws)) if (c.share.live) send(c, out);
  } else if (m.type === 'ftarget') {
    if (!ws.share?.on || normServer(m.server) !== ws.share.server) return;
    const target = clean(m.target, 16).replace(/[^A-Za-z0-9_]/g, '');
    const out = { type: 'ftarget', server: ws.share.server, from: ws.player, target };
    for (const c of friendPeers(ws)) send(c, out);
  } else if (m.type === 'fwp') {
    if (!ws.share?.on) return;
    const w = m.wp || {};
    if (m.op === 'add') {
      const id = String(w.id || '');
      const x = coord(w.x), y = coord(w.y), z = coord(w.z), dim = String(w.dim || '');
      const wpName = clean(w.name, 32);
      if (!ID_RE.test(id) || x === null || y === null || z === null || !DIM_RE.test(dim) || !wpName) return;
      const row = await store.upsertFwp({
        id, owner: name, server: ws.share.server, dim, name: wpName, x, y, z,
        rgb: Number.isInteger(w.rgb) ? (w.rgb & 0xffffff) : 0x55ffff,
      });
      if (!row) return; // id owned by somebody else
      for (const c of friendPeers(ws)) send(c, { type: 'fwp', op: 'add', wp: row });
    } else if (m.op === 'del') {
      const id = String(m.id || w.id || '');
      if (!ID_RE.test(id)) return;
      const row = await store.getFwp(id);
      if (!row) return;
      if (row.owner !== name && !(await store.isMutual(name, row.owner))) return;
      await store.deleteFwp(id);
      const msg = { type: 'fwp', op: 'del', id, dim: row.dim, server: row.server, owner: row.owner };
      for (const c of modClients()) {
        if (c === ws || !c.share?.on || c.share.server !== row.server) continue;
        const cn = me(c);
        if (cn === row.owner || (c.share.friends.has(row.owner) && await store.isMutual(cn, row.owner))) send(c, msg);
      }
    }
  }
}

modWss.on('connection', (ws) => {
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.cid = crypto.randomBytes(4).toString('hex');
  ws.since = Date.now();
  ws.player = null;
  ws.hwid = null;
  ws.licenseKey = null;
  ws.version = null;
  ws.share = { on: false, server: '', friends: new Set() };

  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    if (m.type === 'hello') {
      ws.player = clean(m.player, 16) || 'unknown';
      ws.version = clean(m.version, 16);
      if (m.hwid) ws.hwid = normalizeHwid(m.hwid);
      presence();
      if (ws.hwid) {
        await store.setOnlineByHwid(ws.hwid, true);
        broadcastKeys();
      }
    } else if (m.type === 'license') {
      try {
        const result = await validateAndBind(store, m.key, m.hwid, {
          player: ws.player || clean(m.player, 16),
          version: ws.version || clean(m.version, 16),
          online: true,
        });
        if (result.ok) {
          ws.hwid = normalizeHwid(m.hwid);
          ws.licenseKey = normalizeKey(m.key);
          if (result.revoked?.length) {
            for (const rk of result.revoked) {
              // older keys already revoked in DB; push to any client still on them
              for (const c of modClients()) {
                if (c.licenseKey === rk) send(c, { type: 'license', ok: false, reason: 'revoked' });
              }
            }
          }
          send(ws, { type: 'license', ok: true });
          presence();
          broadcastKeys();
        } else {
          send(ws, { type: 'license', ok: false, reason: result.reason || 'unknown' });
        }
      } catch (e) {
        console.error('ws license', e);
        send(ws, { type: 'license', ok: false, reason: 'unknown' });
      }
    } else if (m.type === 'share' || m.type === 'fpos' || m.type === 'fwp' || m.type === 'ftarget' || m.type === 'flive') {
      try { await onFriendMessage(ws, m); } catch (e) { console.error('friends', m.type, e.message); }
    } else if (m.type === 'ack' && typeof m.id === 'string') {
      const e = await updateLogEntry(m.id, {
        status: m.ok ? 'executed' : 'failed',
        detail: clean(m.detail, 120),
        executedBy: ws.player,
      });
      if (e) {/* already broadcast by updateLogEntry */}
    }
  });

  ws.on('close', async () => {
    if (ws.share?.live) {
      for (const c of friendPeers(ws)) if (c.share.live) send(c, { type: 'flive', server: ws.share.server, name: ws.player, off: true });
    }
    if (ws.hwid) {
      const still = modClients().some((c) => c !== ws && c.hwid === ws.hwid);
      if (!still) await store.setOnlineByHwid(ws.hwid, false);
      broadcastKeys();
    }
    presence();
  });
  presence();
});

const rate = new Map();
webWss.on('connection', async (ws) => {
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  const keys = (await store.listKeys()).map(publicKey);
  send(ws, {
    type: 'init',
    you: ws.user,
    log: log.slice(-MAX_LOG_SEND),
    clients: clientList(),
    users: online(),
    keys,
  });
  presence();

  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type !== 'command') return;

    const now = Date.now();
    const ts = (rate.get(ws.user) || []).filter((t) => now - t < 10_000);
    if (ts.length >= 8) return send(ws, { type: 'error', error: 'Slow down: max 8 commands per 10s.' });
    ts.push(now);
    rate.set(ws.user, ts);

    const text = clean(m.text, MAX_CMD);
    const target = clean(m.target, 16).replace(/[^A-Za-z0-9_]/g, '');
    const mode = MODES.has(m.mode) ? m.mode : 'chat';
    const clientId = typeof m.client === 'string' ? m.client : 'all';
    if (!text) return send(ws, { type: 'error', error: 'Empty command.' });
    if (mode === 'whisper' && !target) return send(ws, { type: 'error', error: 'Whisper mode needs a target nickname.' });

    const targets = modClients().filter((c) => clientId === 'all' || c.cid === clientId);
    const entry = {
      id: crypto.randomUUID(),
      ts: now,
      user: ws.user,
      target: target || null,
      mode,
      text: redactText(text),
      client: clientId === 'all' ? 'all' : (targets[0]?.player || clientId),
      status: targets.length ? 'sent' : 'no-client',
    };
    await appendLog(entry);
    // send original (unredacted) command to the game client
    for (const c of targets) send(c, { type: 'command', id: entry.id, mode, target, text, from: ws.user });
  });
  ws.on('close', presence);
});

function startHttp() {
  // Bind all interfaces — required on Koyeb / Fly / Docker (not just localhost).
  const HOST = process.env.HOST || '0.0.0.0';
  server.listen(PORT, HOST, () => {
    console.log(`MoonShine console v2 on http://${HOST}:${PORT}  (${log.length} log entries, store=${store.kind})`);
  });
}

boot().catch((e) => {
  console.error('boot failed', e);
  process.exit(1);
});
