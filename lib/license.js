'use strict';
/**
 * Server-authoritative license keys (PROTOCOL.md).
 * Keys are crypto-random MS-XXXX-XXXX-XXXX — NOT derived from HWID.
 */
const crypto = require('crypto');

const ALPH = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford-ish, no I L O U

function randomBlock(n) {
  const bytes = crypto.randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i++) out += ALPH[bytes[i] % ALPH.length];
  return out;
}

/** Generate a new unbound license key string. */
function generateKeyString() {
  return `MS-${randomBlock(4)}-${randomBlock(4)}-${randomBlock(4)}`;
}

function normalizeKey(k) {
  return String(k || '').trim().toUpperCase().replace(/[^0-9A-Z-]/g, '');
}

function normalizeHwid(h) {
  return String(h || '').trim().toUpperCase().replace(/[^0-9A-Z]/g, '');
}

/**
 * Validate / activate a key against a store row.
 * Mutates via store callbacks; returns { ok, reason?, row? }.
 *
 * Rules (PROTOCOL.md):
 * - unknown        -> ok:false reason "unknown"
 * - revoked        -> ok:false reason "revoked"
 * - active, hwid null  -> bind; revoke other ACTIVE keys for this hwid; ok:true
 * - active, hwid match -> ok:true
 * - active, hwid differs -> ok:false reason "bound_elsewhere"
 */
async function validateAndBind(store, rawKey, rawHwid, meta = {}) {
  const key = normalizeKey(rawKey);
  const hwid = normalizeHwid(rawHwid);
  if (!key || hwid.length < 4) return { ok: false, reason: 'unknown' };

  const row = await store.getKey(key);
  if (!row) return { ok: false, reason: 'unknown' };
  if (row.status === 'revoked') return { ok: false, reason: 'revoked' };

  const now = Date.now();
  if (!row.hwid) {
    // First activation: bind, and revoke any other active key already bound to this HWID.
    const others = await store.findActiveByHwid(hwid);
    const revoked = [];
    for (const o of others) {
      if (o.key === key) continue;
      await store.updateKey(o.key, { status: 'revoked' });
      revoked.push(o.key);
    }
    const patch = {
      hwid,
      bound_at: now,
      last_seen: now,
      player: meta.player || row.player || null,
      version: meta.version || row.version || null,
    };
    if (meta.online != null) patch.online = !!meta.online;
    const updated = await store.updateKey(key, patch);
    return { ok: true, row: updated, revoked };
  }

  if (row.hwid !== hwid) return { ok: false, reason: 'bound_elsewhere' };

  const patch2 = {
    last_seen: now,
    player: meta.player || row.player || null,
    version: meta.version || row.version || null,
  };
  if (meta.online != null) patch2.online = !!meta.online;
  const updated = await store.updateKey(key, patch2);
  return { ok: true, row: updated, revoked: [] };
}

module.exports = { generateKeyString, normalizeKey, normalizeHwid, validateAndBind };
