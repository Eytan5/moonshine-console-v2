'use strict';
/**
 * Local verification of MoonShine console v2 (JSON store).
 * Does not print raw tokens or full key values.
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const PORT = 18787;
const ACCESS = 'TEST-CODE-1234';
const TOKEN = 'test-mod-token-verify-only';
const DATA = path.join(ROOT, 'data-verify');

function mask(s) {
  const t = String(s || '');
  if (t.length <= 8) return '****';
  return t.slice(0, 3) + '…' + t.slice(-2) + ` (${t.length} chars)`;
}

function req(method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(buf); } catch {}
          resolve({ status: res.statusCode, json, raw: buf });
        });
      }
    );
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function waitHealth(timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      req('GET', '/api/health')
        .then((r) => {
          if (r.status === 200 && r.json?.ok) return resolve(r.json);
          if (Date.now() - start > timeoutMs) return reject(new Error('health timeout'));
          setTimeout(tick, 200);
        })
        .catch(() => {
          if (Date.now() - start > timeoutMs) return reject(new Error('health timeout'));
          setTimeout(tick, 200);
        });
    };
    tick();
  });
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error('ws connect timeout')), 8000);
    ws.on('open', () => { clearTimeout(timer); resolve(ws); });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

function onceMessage(ws, pred, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws message timeout')), timeoutMs);
    const onMsg = (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (pred(m)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(m);
      }
    };
    ws.on('message', onMsg);
  });
}

async function main() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });

  const child = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      ACCESS_CODE: ACCESS,
      MOD_TOKEN: TOKEN,
      DATA_DIR: DATA,
      DATABASE_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootLog = '';
  child.stdout.on('data', (d) => (bootLog += d));
  child.stderr.on('data', (d) => (bootLog += d));

  const results = [];
  const pass = (name) => { results.push(['PASS', name]); console.log('PASS', name); };
  const fail = (name, err) => { results.push(['FAIL', name, String(err)]); console.error('FAIL', name, err); };

  try {
    await waitHealth();
    pass('server health (JSON store)');

    const login = await req('POST', '/api/login', { code: ACCESS, name: 'Verifier' });
    if (login.status !== 200 || !login.json?.session) throw new Error('login failed');
    const session = login.json.session;
    pass('admin login');

    const gen1 = await req('POST', '/api/keys/generate', { session });
    if (gen1.status !== 200 || !gen1.json?.key?.startsWith('MS-')) throw new Error('generate failed');
    const key1 = gen1.json.key;
    pass('generate key (no HWID) ' + mask(key1));

    const list1 = await req('GET', `/api/keys?session=${encodeURIComponent(session)}`);
    if (!list1.json?.keys?.some((k) => k.key === key1 && k.status === 'active' && !k.hwid)) {
      throw new Error('key not listed unbound');
    }
    pass('key list shows unbound active key');

    // Fake mod client
    const mod = await openWs(`ws://127.0.0.1:${PORT}/ws/mod?token=${encodeURIComponent(TOKEN)}`);
    const hwid = 'FAKEHWIDVERIFY01';
    mod.send(JSON.stringify({ type: 'hello', player: 'FakePlayer', version: '1.56.3', hwid }));
    await new Promise((r) => setTimeout(r, 150));

    const licP = onceMessage(mod, (m) => m.type === 'license');
    mod.send(JSON.stringify({ type: 'license', key: key1, hwid }));
    const lic1 = await licP;
    if (!lic1.ok) throw new Error('bind expected ok, got ' + lic1.reason);
    pass('mod WS license bind on first activation');

    const list2 = await req('GET', `/api/keys?session=${encodeURIComponent(session)}`);
    const row = list2.json.keys.find((k) => k.key === key1);
    if (!row || row.hwid !== hwid) throw new Error('hwid not bound');
    pass('HWID bound in DB');

    // Admin web WS — presence + command
    const web = await openWs(`ws://127.0.0.1:${PORT}/ws/web?session=${encodeURIComponent(session)}`);
    const init = await onceMessage(web, (m) => m.type === 'init');
    if (!init.clients?.length) throw new Error('presence missing mod client');
    pass('presence shows online mod client');

    const cmdWait = onceMessage(mod, (m) => m.type === 'command');
    const entryWait = onceMessage(web, (m) => m.type === 'entry' && m.entry?.mode === 'command');
    web.send(JSON.stringify({ type: 'command', text: '/near', mode: 'command', target: '', client: 'all' }));
    const cmd = await cmdWait;
    const entry = await entryWait;
    if (cmd.text !== '/near') throw new Error('command text mismatch');
    if (!entry.entry?.text) throw new Error('log entry missing');
    pass('console command to client + activity log');

    // Redaction check
    const redWait = onceMessage(web, (m) => m.type === 'entry' && m.entry?.mode === 'command' && String(m.entry.text).includes('***'));
    web.send(JSON.stringify({ type: 'command', text: '/login secretpassword', mode: 'command', target: '', client: 'all' }));
    await redWait;
    pass('feed redacts /login arguments');

    // Disable while online → push revoke
    const revPush = onceMessage(mod, (m) => m.type === 'license' && m.ok === false);
    const rev = await req('POST', '/api/keys/revoke', { session, key: key1 });
    if (rev.status !== 200 || rev.json?.status !== 'revoked') throw new Error('revoke failed');
    const pushed = await revPush;
    if (pushed.reason !== 'revoked') throw new Error('push reason');
    pass('admin disable pushes license ok:false to online client');

    // Re-validate rejected
    const reP = onceMessage(mod, (m) => m.type === 'license');
    mod.send(JSON.stringify({ type: 'license', key: key1, hwid }));
    const re = await reP;
    if (re.ok || re.reason !== 'revoked') throw new Error('expected revoked, got ' + JSON.stringify(re));
    pass('re-validate rejected after disable');

    // New key works; old HWID binding on previous key should be revoked path already done
    const gen2 = await req('POST', '/api/keys/generate', { session });
    const key2 = gen2.json.key;
    const bind2P = onceMessage(mod, (m) => m.type === 'license');
    mod.send(JSON.stringify({ type: 'license', key: key2, hwid }));
    const bind2 = await bind2P;
    if (!bind2.ok) throw new Error('new key bind failed: ' + bind2.reason);
    pass('new key activates on same HWID');

    // Unknown key
    const unkP = onceMessage(mod, (m) => m.type === 'license');
    mod.send(JSON.stringify({ type: 'license', key: 'MS-ZZZZ-ZZZZ-ZZZZ', hwid }));
    const unk = await unkP;
    if (unk.ok || unk.reason !== 'unknown') throw new Error('expected unknown');
    pass('unknown key rejected');

    // bound_elsewhere
    const gen3 = await req('POST', '/api/keys/generate', { session });
    const key3 = gen3.json.key;
    // bind key3 to other hwid via HTTP
    const v = await req('POST', '/api/license/validate', { key: key3, hwid: 'OTHERHWID000001', player: 'Other' });
    if (!v.json?.ok) throw new Error('prebind failed');
    const elseP = onceMessage(mod, (m) => m.type === 'license');
    mod.send(JSON.stringify({ type: 'license', key: key3, hwid }));
    const elseR = await elseP;
    if (elseR.ok || elseR.reason !== 'bound_elsewhere') throw new Error('expected bound_elsewhere');
    pass('bound_elsewhere rejected');

    // new key for same hwid revokes older active (key2)
    const gen4 = await req('POST', '/api/keys/generate', { session });
    const key4 = gen4.json.key;
    const nb = await req('POST', '/api/license/validate', { key: key4, hwid, player: 'FakePlayer' });
    if (!nb.json?.ok) throw new Error('key4 bind failed');
    const list3 = await req('GET', `/api/keys?session=${encodeURIComponent(session)}`);
    const k2row = list3.json.keys.find((k) => k.key === key2);
    if (!k2row || k2row.status !== 'revoked') throw new Error('previous HWID key not revoked');
    pass('new key for HWID revokes previous active key');

    web.close();
    mod.close();
  } catch (e) {
    fail('suite', e);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    try { child.kill('SIGKILL'); } catch {}
  }

  const failed = results.filter((r) => r[0] === 'FAIL');
  console.log('\n--- summary ---');
  for (const r of results) console.log(r.join(' | '));
  if (failed.length) {
    console.error('\nBOOT LOG:\n', bootLog.slice(-2000));
    process.exit(1);
  }
  console.log('\nAll checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
