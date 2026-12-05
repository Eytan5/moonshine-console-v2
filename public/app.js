'use strict';
(() => {
const $ = (s) => document.querySelector(s);
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem('ms.' + k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem('ms.' + k, JSON.stringify(v)),
};
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

// ================= sound (WebAudio, no files) =================
let audio, soundOn = store.get('sound', true);
function beep(kind) {
  if (!soundOn) return;
  try {
    audio ||= new (window.AudioContext || window.webkitAudioContext)();
    const notes = { send: [660, 990], ok: [880, 1320], bad: [220, 160], tick: [1200], join: [520, 780] }[kind] || [600];
    notes.forEach((f, i) => {
      const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + i * 0.07;
      o.type = kind === 'bad' ? 'sawtooth' : 'sine'; o.frequency.setValueAtTime(f, t);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(kind === 'tick' ? 0.03 : 0.08, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.18);
    });
  } catch {}
}
function toast(msg, kind = '') {
  const t = el('div', 'toast ' + kind, msg); $('#toasts').append(t);
  setTimeout(() => { t.style.transition = 'opacity .3s'; t.style.opacity = 0; setTimeout(() => t.remove(), 300); }, 2800);
}

// ================= matrix rain =================
const canvas = $('#matrix'), ctx = canvas.getContext('2d'); let drops = [], matrixOn = store.get('matrix', false), raf;
function sizeMatrix() { canvas.width = innerWidth; canvas.height = innerHeight; drops = Array(Math.ceil(innerWidth / 16)).fill(0).map(() => Math.random() * -50); }
function rain() {
  ctx.fillStyle = 'rgba(11,11,18,.12)'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = '14px JetBrains Mono, monospace';
  const glyphs = 'ｱｲｳｴｵｶｷｸｹｺ0123456789/@#$%&MOONSHINE';
  drops.forEach((y, i) => {
    ctx.fillStyle = Math.random() < 0.04 ? '#e0f2fe' : (i % 3 ? '#3B82F6' : '#22d3ee');
    ctx.fillText(glyphs[(Math.random() * glyphs.length) | 0], i * 16, y * 16);
    drops[i] = y * 16 > canvas.height && Math.random() > 0.975 ? 0 : y + 1;
  });
  raf = requestAnimationFrame(rain);
}
function setMatrix(on) {
  matrixOn = on; store.set('matrix', on); canvas.classList.toggle('on', on); $('#matrixBtn')?.classList.toggle('off', !on);
  cancelAnimationFrame(raf); if (on && !matchMedia('(prefers-reduced-motion: reduce)').matches) { sizeMatrix(); rain(); }
}
addEventListener('resize', () => matrixOn && sizeMatrix());

// ================= login =================
const codeInput = $('#code');
codeInput.addEventListener('input', () => {
  const raw = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  codeInput.value = raw.match(/.{1,4}/g)?.join('-') || '';
});
$('#name').value = store.get('name', '');
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: codeInput.value, name: $('#name').value }) }).catch(() => null);
  const data = res ? await res.json().catch(() => ({})) : { error: 'Server unreachable.' };
  if (!res || !res.ok) {
    $('#loginError').textContent = data.error || 'Login failed.'; beep('bad');
    const card = $('#loginForm'); card.classList.remove('shake'); void card.offsetWidth; card.classList.add('shake'); return;
  }
  store.set('name', data.name); sessionStorage.setItem('ms.session', data.session); beep('join'); start(data.session);
});

// ================= app state =================
let ws, session, me = '', mode = store.get('mode', 'chat'), entries = [], clients = [], licenseKeys = [];
let history = store.get('history', []), hIndex = -1, draft = '';
let macros = store.get('macros', null) || window.DEFAULT_MACROS;
const cmdInput = $('#cmd'), targetInput = $('#target');
targetInput.value = store.get('target', '');

function start(s) {
  session = s; $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  setMode(mode); renderMacros(); connect(); setMatrix(matrixOn); setSound(soundOn); rotateHints(); cmdInput.focus();
}
function connect() {
  setPill('#wsPill', 'warn', 'connecting…');
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/web?session=${encodeURIComponent(session)}`);
  ws.onopen = () => setPill('#wsPill', 'ok', 'live');
  ws.onclose = (ev) => {
    setPill('#wsPill', 'bad', 'offline – retrying');
    if (ev.code === 1006 && !entries.length && !me) { sessionStorage.removeItem('ms.session'); location.reload(); return; }
    setTimeout(connect, 2000);
  };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'init') { me = m.you; entries = m.log; licenseKeys = m.keys || []; renderLog(true); renderKeys(); presence(m); }
    else if (m.type === 'entry') { entries.push(m.entry); addEntry(m.entry, true); updateStats(); if (m.entry.user !== me) beep('tick'); }
    else if (m.type === 'update') { const i = entries.findIndex((x) => x.id === m.entry.id); if (i >= 0) entries[i] = m.entry; replaceEntry(m.entry); updateStats();
      if (m.entry.user === me) { m.entry.status === 'executed' ? (beep('ok'), toast('✓ Executed in-game' + (m.entry.executedBy ? ' by ' + m.entry.executedBy : ''), 'ok')) : (beep('bad'), toast('✗ ' + (m.entry.detail || 'Failed'), 'bad')); } }
    else if (m.type === 'presence') presence(m);
    else if (m.type === 'keys') { licenseKeys = m.keys || []; renderKeys(); }
    else if (m.type === 'error') { toast(m.error, 'bad'); beep('bad'); }
  };
}
function setPill(sel, state, text) { const p = $(sel); p.className = 'pill ' + state; p.querySelector('span:last-child').textContent = text; }
function presence(m) {
  clients = m.clients || [];
  setPill('#modPill', clients.length ? 'ok' : 'bad', `${clients.length} game client${clients.length === 1 ? '' : 's'}`);
  $('#usersPill').querySelector('span').textContent = '👥 ' + (m.users?.length || 0);
  $('#usersPill').title = 'Online: ' + (m.users || []).join(', ');
  const sel = $('#clientSel'), cur = sel.value; sel.innerHTML = '';
  sel.append(new Option('All connected', 'all'));
  for (const c of clients) sel.append(new Option(c.player, c.id));
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : 'all';
}

// ================= mode segmented control =================
function setMode(m) {
  mode = m; store.set('mode', m);
  const btns = [...document.querySelectorAll('#modeSeg button')];
  btns.forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
  const a = btns.find((b) => b.dataset.mode === m), pill = $('.seg-pill');
  pill.style.left = a.offsetLeft + 'px'; pill.style.width = a.offsetWidth + 'px';
  updatePreview();
}
document.querySelectorAll('#modeSeg button').forEach((b) => b.addEventListener('click', () => { setMode(b.dataset.mode); cmdInput.focus(); }));

// ================= preview of what the game will run =================
function resolve(text, target, m) {
  text = text.trim(); if (!text) return '';
  if (m === 'whisper') return target ? `/msg ${target} ${text}` : '⚠ whisper needs a target';
  if (m === 'command') {
    const c = text.startsWith('/') ? text : '/' + text;
    if (!target) return c.replace(/\s*\{target\}/g, '');
    return c.includes('{target}') ? c.replaceAll('{target}', target) : `${c} ${target}`;
  }
  return target ? text.replaceAll('{target}', target) : text.replace(/\s*\{target\}/g, '');
}
function updatePreview() {
  const r = resolve(cmdInput.value, targetInput.value.trim(), mode);
  const p = $('#preview'); p.textContent = '';
  if (r) { p.append('game runs: '); p.append(el('b', null, r)); }
  $('#counter').textContent = `${cmdInput.value.length}/256`;
}
targetInput.addEventListener('input', () => { targetInput.value = targetInput.value.replace(/[^A-Za-z0-9_]/g, ''); store.set('target', targetInput.value); updatePreview(); });

// ================= rotating placeholder hints =================
let hintTimer, hintI = 0;
function rotateHints() {
  const ghost = $('#ghost');
  const show = () => {
    if (cmdInput.value) { ghost.innerHTML = ''; return; }
    ghost.classList.add('out');
    setTimeout(() => {
      ghost.classList.remove('out'); ghost.innerHTML = '';
      const words = window.ROTATING_HINTS[hintI++ % window.ROTATING_HINTS.length].split(' ');
      words.forEach((w, i) => { const s = el('span', 'w', w); s.style.animationDelay = i * 60 + 'ms'; ghost.append(s, ' '); });
    }, 300);
  };
  show(); clearInterval(hintTimer); hintTimer = setInterval(show, 3200);
}

// ================= autocomplete =================
let sugg = [], sel = 0;
function updateSuggest() {
  const v = cmdInput.value, box = $('#suggest');
  $('#ghost').innerHTML = '';
  const first = v.split(' ')[0].toLowerCase();
  const wantsCmd = v.startsWith('/') || mode === 'command';
  if (!wantsCmd || v.includes(' ') || !v) { box.classList.add('hidden'); sugg = []; return; }
  const q = first.startsWith('/') ? first : '/' + first;
  const fromHistory = [...new Set(history.filter((h) => h.startsWith(q)).map((h) => h.split(' ')[0]))].map((c) => [c, '', 'recent']);
  sugg = [...window.MC_COMMANDS.filter((c) => c[0].startsWith(q)), ...fromHistory.filter((h) => !window.MC_COMMANDS.some((c) => c[0] === h[0]))].slice(0, 8);
  if (!sugg.length || (sugg.length === 1 && sugg[0][0] === q)) { box.classList.add('hidden'); return; }
  sel = Math.min(sel, sugg.length - 1); box.innerHTML = '';
  sugg.forEach(([c, a, d], i) => {
    const li = el('li', i === sel ? 'sel' : ''); li.append(el('span', 'c', c), el('span', 'a', a), el('span', 'd', d));
    li.addEventListener('mousedown', (e) => { e.preventDefault(); sel = i; accept(); });
    box.append(li);
  });
  box.classList.remove('hidden');
}
function accept() {
  if (!sugg.length) return false;
  cmdInput.value = sugg[sel][0] + ' '; $('#suggest').classList.add('hidden'); sugg = []; updatePreview(); return true;
}

// ================= sending =================
function send(text = cmdInput.value, m = mode) {
  text = text.trim();
  if (!text) return;
  if (!ws || ws.readyState !== 1) { toast('Not connected to the server.', 'bad'); beep('bad'); return; }
  const target = targetInput.value.trim();
  if (m === 'whisper' && !target) { toast('Whisper mode needs a target nickname.', 'bad'); beep('bad'); targetInput.focus(); return; }
  ws.send(JSON.stringify({ type: 'command', text, mode: m, target, client: $('#clientSel').value }));
  if (history[0] !== text) { history.unshift(text); history = history.slice(0, 100); store.set('history', history); }
  hIndex = -1; beep('send');
  cmdInput.classList.add('shimmer'); const c = $('#composer'); c.classList.remove('beam'); void c.offsetWidth; c.classList.add('beam');
  const b = $('#sendBtn'); b.classList.remove('fly'); void b.offsetWidth; b.classList.add('fly');
  setTimeout(() => { cmdInput.classList.remove('shimmer'); cmdInput.value = ''; updatePreview(); updateSuggest(); }, 250);
}
$('#sendBtn').addEventListener('click', () => send());
cmdInput.addEventListener('input', () => { sel = 0; hIndex = -1; updatePreview(); updateSuggest(); });
cmdInput.addEventListener('keydown', (e) => {
  const open = !$('#suggest').classList.contains('hidden');
  if (e.key === 'Enter') { e.preventDefault(); if (open && sugg[sel] && !cmdInput.value.includes(' ') && cmdInput.value !== sugg[sel][0]) accept(); else send(); }
  else if (e.key === 'Tab' || (e.key === 'ArrowRight' && open && cmdInput.selectionStart === cmdInput.value.length)) { if (open) { e.preventDefault(); accept(); } else if (e.key === 'Tab' && !cmdInput.value) { e.preventDefault(); cmdInput.value = $('#ghost').textContent.trim(); updatePreview(); } }
  else if (e.key === 'ArrowDown' && open) { e.preventDefault(); sel = (sel + 1) % sugg.length; updateSuggest(); }
  else if (e.key === 'ArrowUp' && open) { e.preventDefault(); sel = (sel - 1 + sugg.length) % sugg.length; updateSuggest(); }
  else if (e.key === 'ArrowUp' && history.length) { e.preventDefault(); if (hIndex === -1) draft = cmdInput.value; hIndex = Math.min(history.length - 1, hIndex + 1); cmdInput.value = history[hIndex]; updatePreview(); }
  else if (e.key === 'ArrowDown' && hIndex >= 0) { e.preventDefault(); hIndex--; cmdInput.value = hIndex < 0 ? draft : history[hIndex]; updatePreview(); }
  else if (e.key === 'Escape') { $('#suggest').classList.add('hidden'); }
});
cmdInput.addEventListener('blur', () => setTimeout(() => $('#suggest').classList.add('hidden'), 100));

document.addEventListener('pointermove', (e) => {
  const c = $('#composer'); if (!c) return; const r = c.getBoundingClientRect();
  c.style.setProperty('--mx', e.clientX - r.left + 'px'); c.style.setProperty('--my', e.clientY - r.top + 'px');
});

// ================= macros =================
function renderMacros() {
  const box = $('#macros'); box.innerHTML = '';
  macros.forEach((m, i) => {
    const b = el('button', 'macro', m.label); if (i < 9) b.append(el('small', null, 'alt+' + (i + 1)));
    b.title = `${m.mode}: ${m.text}`;
    const x = el('span', 'x', '×'); x.title = 'remove';
    x.addEventListener('click', (e) => { e.stopPropagation(); macros.splice(i, 1); store.set('macros', macros); renderMacros(); });
    b.append(x); b.addEventListener('click', () => send(m.text, m.mode)); box.append(b);
  });
}
$('#addMacro').addEventListener('click', () => {
  const text = cmdInput.value.trim(); if (!text) { toast('Type a command first, then save it.', ''); return; }
  macros.push({ label: text.length > 18 ? text.slice(0, 17) + '…' : text, mode, text }); store.set('macros', macros); renderMacros(); toast('Saved quick command', 'ok');
});

// ================= log =================
const colorOf = (s) => { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return `hsl(${h % 360} 80% 72%)`; };
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
function entryNode(e, fresh) {
  const li = el('li', 'entry' + (fresh ? ' new' : '')); li.dataset.id = e.id;
  const t = el('span', 't', fmtTime(e.ts)); t.title = new Date(e.ts).toLocaleString();
  const u = el('span', 'u', e.user); u.style.color = colorOf(e.user);
  const body = el('span', 'body'); body.append(el('span', 'tag ' + e.mode, e.mode));
  if (e.target) { body.append(el('span', 'arrow', '→ '), el('span', 'tg', e.target), ' '); }
  body.append(e.text); body.title = resolve(e.text, e.target || '', e.mode) + (e.client && e.client !== 'all' ? `  [client: ${e.client}]` : '') + (e.detail ? `  (${e.detail})` : '');
  const right = el('span', 'right');
  const copy = el('button', 'mini', 'copy'); copy.addEventListener('click', () => navigator.clipboard.writeText(e.text).then(() => { copy.textContent = '✓'; setTimeout(() => (copy.textContent = 'copy'), 1000); }));
  const reuse = el('button', 'mini', 'reuse'); reuse.addEventListener('click', () => { cmdInput.value = e.text; targetInput.value = e.target || ''; setMode(e.mode); cmdInput.focus(); updatePreview(); });
  right.append(copy, reuse, el('span', 'badge ' + e.status, e.status === 'no-client' ? 'no client' : e.status));
  li.append(t, u, body, right); return li;
}
const matches = (e) => {
  const f = $('#filter').value.toLowerCase();
  if ($('#mineOnly').checked && e.user !== me) return false;
  return !f || [e.user, e.text, e.target, e.mode].some((x) => (x || '').toLowerCase().includes(f));
};
function renderLog() {
  const box = $('#log'); box.innerHTML = '';
  const list = entries.filter(matches);
  if (!list.length) box.append(el('li', 'empty', entries.length ? 'No entries match the filter.' : 'No commands yet — be the first!'));
  list.forEach((e) => box.append(entryNode(e, false)));
  box.scrollTop = box.scrollHeight; updateStats();
}
function addEntry(e, fresh) {
  const box = $('#log'); if (!matches(e)) return;
  box.querySelector('.empty')?.remove();
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.append(entryNode(e, fresh));
  if (atBottom || e.user === me) box.scrollTop = box.scrollHeight; else $('#jump').classList.remove('hidden');
}
function replaceEntry(e) { const old = document.querySelector(`.entry[data-id="${CSS.escape(e.id)}"]`); if (old) old.replaceWith(entryNode(e, false)); }
function updateStats() {
  const s = $('#stats'); s.innerHTML = '';
  const users = new Map(); entries.forEach((e) => users.set(e.user, (users.get(e.user) || 0) + 1));
  const ok = entries.filter((e) => e.status === 'executed').length;
  const add = (label, val) => { const x = el('span', 'stat'); x.append(label + ' ', el('b', null, String(val))); s.append(x); };
  add('total', entries.length); add('executed', ok); add('users', users.size);
  [...users.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).forEach(([u, n]) => { const x = el('span', 'stat'); const b = el('b', null, u); b.style.color = colorOf(u); x.append(b, ' ' + n); x.style.cursor = 'pointer'; x.title = 'filter by ' + u; x.onclick = () => { $('#filter').value = u; renderLog(); }; s.append(x); });
}

$('#filter').addEventListener('input', renderLog); $('#mineOnly').addEventListener('change', renderLog);
$('#log').addEventListener('scroll', () => { const b = $('#log'); if (b.scrollHeight - b.scrollTop - b.clientHeight < 40) $('#jump').classList.add('hidden'); });
$('#jump').addEventListener('click', () => { const b = $('#log'); b.scrollTo({ top: b.scrollHeight, behavior: 'smooth' }); });
$('#exportBtn').addEventListener('click', () => {
  const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
  const csv = ['time,user,mode,target,client,text,status', ...entries.map((e) => [new Date(e.ts).toISOString(), e.user, e.mode, e.target, e.client, e.text, e.status].map(q).join(','))].join('\n');
  const a = el('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'moonshine-log.csv'; a.click();
});

// ================= license keys UI =================
function shortHwid(h) { if (!h) return '—'; return h.length > 12 ? h.slice(0, 6) + '…' + h.slice(-4) : h; }
function fmtDate(ts) { if (!ts) return '—'; return new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }

function renderKeys() {
  const active = licenseKeys.filter((k) => k.status === 'active').length;
  const onlineN = licenseKeys.filter((k) => k.online).length;
  setPill('#keysPill', active ? 'ok' : 'warn', `${active} active · ${onlineN} online`);
  const body = $('#keysBody');
  body.innerHTML = '';
  if (!licenseKeys.length) {
    body.append(Object.assign(el('tr', 'empty-row'), { innerHTML: '<td colspan="7">No keys yet — generate one.</td>' }));
    return;
  }
  for (const k of licenseKeys) {
    const tr = el('tr');
    if (k.status === 'revoked') tr.classList.add('revoked');
    const keyTd = el('td', 'mono key-cell');
    const keySpan = el('span', 'key-val', k.key);
    const copyBtn = el('button', 'mini', 'copy');
    copyBtn.addEventListener('click', () => navigator.clipboard.writeText(k.key).then(() => { copyBtn.textContent = '✓'; setTimeout(() => (copyBtn.textContent = 'copy'), 900); toast('Key copied', 'ok'); }));
    keyTd.append(keySpan, copyBtn);

    const statusTd = el('td');
    statusTd.append(el('span', 'badge ' + (k.status === 'active' ? 'executed' : 'failed'), k.status));

    const hwidTd = el('td', 'mono', shortHwid(k.hwid));
    hwidTd.title = k.hwid || 'unbound';
    const playerTd = el('td', null, k.player || '—');
    const onlineTd = el('td');
    onlineTd.append(el('span', 'online-dot ' + (k.online ? 'on' : 'off'), k.online ? '● live' : '○'));
    const createdTd = el('td', 'muted', fmtDate(k.createdAt));

    const actions = el('td', 'key-actions');
    if (k.status === 'active') {
      const dis = el('button', 'btn danger sm-btn', 'Disable');
      dis.title = 'Revoke this key';
      dis.addEventListener('click', () => keyAction('revoke', k.key));
      actions.append(dis);
    }
    const reset = el('button', 'btn sm-btn', 'Reset');
    reset.title = 'Clear HWID binding';
    reset.addEventListener('click', () => keyAction('reset-binding', k.key));
    const del = el('button', 'btn sm-btn', 'Delete');
    del.addEventListener('click', () => {
      if (confirm('Delete this key permanently?')) keyAction('delete', k.key);
    });
    actions.append(reset, del);

    tr.append(keyTd, statusTd, hwidTd, playerTd, onlineTd, createdTd, actions);
    body.append(tr);
  }
}

async function keyAction(action, key) {
  $('#keyError').textContent = '';
  const res = await fetch('/api/keys/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, key }),
  }).catch(() => null);
  const data = res && await res.json().catch(() => null);
  if (!res || !res.ok) {
    $('#keyError').textContent = (data && data.error) || 'Action failed.';
    beep('bad');
    return;
  }
  beep('ok');
  toast(action === 'revoke' ? 'Key disabled' : action === 'delete' ? 'Key deleted' : 'Binding reset', 'ok');
}

$('#keyBtn').addEventListener('click', () => { $('#keyError').textContent = ''; $('#keyFlash').classList.add('hidden'); $('#keygen').classList.remove('hidden'); });
$('#keygenClose').addEventListener('click', () => $('#keygen').classList.add('hidden'));
$('#keygen').addEventListener('click', (e) => { if (e.target.id === 'keygen') $('#keygen').classList.add('hidden'); });
$('#genKeyBtn').addEventListener('click', async () => {
  $('#keyError').textContent = '';
  const res = await fetch('/api/keys/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session }),
  }).catch(() => null);
  const data = res && await res.json().catch(() => null);
  if (!res || !res.ok) {
    $('#keyError').textContent = (data && data.error) || 'Could not generate key.';
    beep('bad');
    return;
  }
  const flash = $('#keyFlash');
  flash.textContent = 'New key: ' + data.key + '  (copied)';
  flash.classList.remove('hidden');
  navigator.clipboard && navigator.clipboard.writeText(data.key).catch(() => {});
  beep('ok');
  toast('License key generated', 'ok');
});

// ================= toolbar & shortcuts =================
function setSound(on) { soundOn = on; store.set('sound', on); $('#soundBtn').textContent = on ? '🔊' : '🔈'; $('#soundBtn').classList.toggle('off', !on); }
$('#soundBtn').addEventListener('click', () => setSound(!soundOn));
$('#matrixBtn').addEventListener('click', () => setMatrix(!matrixOn));
$('#helpBtn').addEventListener('click', () => $('#help').classList.remove('hidden'));
$('#helpClose').addEventListener('click', () => $('#help').classList.add('hidden'));
$('#help').addEventListener('click', (e) => { if (e.target.id === 'help') $('#help').classList.add('hidden'); });

$('#logoutBtn').addEventListener('click', () => { sessionStorage.removeItem('ms.session'); location.reload(); });
document.addEventListener('keydown', (e) => {
  if ($('#app').classList.contains('hidden')) return;
  const typing = ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName);
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); cmdInput.focus(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#filter').focus(); }
  else if ((e.ctrlKey || e.metaKey) && ['1', '2', '3'].includes(e.key)) { e.preventDefault(); setMode(['chat', 'command', 'whisper'][e.key - 1]); }
  else if (e.altKey && /^[1-9]$/.test(e.key) && macros[e.key - 1]) { e.preventDefault(); send(macros[e.key - 1].text, macros[e.key - 1].mode); }
  else if (e.key === 'Escape') { $('#help').classList.add('hidden'); $('#keygen').classList.add('hidden'); }
  else if (!typing && e.key === '/') { e.preventDefault(); cmdInput.focus(); cmdInput.value = '/'; updateSuggest(); }
  else if (!typing && e.key === '?') $('#help').classList.remove('hidden');
  else if (!typing && e.key.toLowerCase() === 'k') { $('#keygen').classList.remove('hidden'); }
  else if (!typing && e.key.toLowerCase() === 'm') setMatrix(!matrixOn);
  else if (!typing && e.key.toLowerCase() === 's') setSound(!soundOn);
});
addEventListener('resize', () => setMode(mode));

const saved = sessionStorage.getItem('ms.session'); if (saved) start(saved);
})();
