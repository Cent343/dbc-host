// Password reset by WhatsApp code.
// Needs: relay/supa.js, relay/wa-send.js (+ relay/apiwap.js) and migration/wa-reset.sql (tables + functions) run once in Supabase.
// Switch on with the Fly secret WA_RESET=on. Wire in next to notify.handle:  if (await waReset.handle(req, res)) return;
// Check the wiring from outside:  GET https://<relay>/api/auth/wa-reset/status
const crypto = require('crypto');
const sender = require('./wa-send');
const { env, sb, adminSetPassword } = require('./supa');

const enabled = () => env('WA_RESET') === 'on' && sender.configured();
const pepper = () => env('WA_RESET_PEPPER') || env('SUPABASE_SERVICE_KEY');
const hash = (uid, code) => crypto.createHmac('sha256', pepper()).update(uid + ':' + code).digest('hex');
const keyHash = (k) => crypto.createHmac('sha256', pepper()).update('rl:' + k).digest('hex');
const GENERIC = 'If that account has a WhatsApp number saved, a code is on its way. It expires in 10 minutes.';

// Rate limits: a quick in-memory check first, then the shared counter in the database
// (so limits survive restarts and hold across several relay machines).
const hits = new Map();
function limitedLocal(key, max, winMs) {
  const now = Date.now(), a = (hits.get(key) || []).filter((t) => now - t < winMs);
  if (a.length >= max) { hits.set(key, a); return true; }
  a.push(now); hits.set(key, a);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < winMs)) hits.delete(k);
  return false;
}
async function tooMany(key, max, winMs) {
  if (limitedLocal(key, max, winMs)) return true;
  try {
    const r = await sb('rpc/wa_reset_rate', { method: 'POST', body: { p_key: keyHash(key), p_max: max, p_window_sec: Math.round(winMs / 1000) } });
    return r === true;
  } catch (e) { console.error('wa-reset rate', e.message); return false; }   // database hiccup: the in-memory limit above still applies
}
const ipOf = (req) => String(req.headers['fly-client-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || (req.socket && req.socket.remoteAddress) || '?').trim();

// Any way a member might type a number -> +E.164, or null. Kenya is the default country.
function phoneOf(raw) {
  const s = String(raw || '').trim();
  let d = s.replace(/\D/g, '');
  if (!d) return null;
  if (s.startsWith('+')) { /* already international */ }
  else if (d.startsWith('00')) d = d.slice(2);                        // 00254...
  else if (d.startsWith('0254')) d = d.slice(1);                      // 0254712345678
  else if (/^0[17]\d{8}$/.test(d)) d = '254' + d.slice(1);            // 0712345678, 0112345678
  else if (/^[17]\d{8}$/.test(d)) d = '254' + d;                      // 712345678
  else if (/^0\d{9}$/.test(d)) d = '254' + d.slice(1);
  if (d.startsWith('2540')) d = '254' + d.slice(4);                   // +254 0712345678
  return /^[1-9]\d{8,14}$/.test(d) ? '+' + d : null;
}
const mask = (p) => p.slice(0, 4) + '•••' + p.slice(-3);

// The member, or null (unknown, disabled, or an admin: admins always use the e-mail link unless WA_RESET_ADMINS=on)
async function findUser(email) {
  const rows = await sb('profiles?email=ilike.' + encodeURIComponent(email.replace(/[\\%_]/g, '\\$&')) + '&select=id,email,phone,disabled,role,is_superadmin&limit=3');
  const u = (rows || []).find((r) => String(r.email || '').toLowerCase() === email);
  if (!u || u.disabled) return null;
  if (env('WA_RESET_ADMINS') !== 'on') {
    if (u.role === 'admin' || u.is_superadmin) return null;
    const adm = (await sb('admin_emails?select=email')) || [];
    if (adm.some((a) => String(a.email || '').toLowerCase() === email)) return null;
  }
  return u;
}

async function audit(u, event, phone, ok, err) {
  await sb('notify_outbox', { method: 'POST', body: { user_id: u.id, channel: 'whatsapp', event, body: event === 'password_reset' ? 'Password reset code (not shown)' : 'Password changed by WhatsApp code', to_hint: phone ? mask(phone) : null, status: ok ? 'sent' : 'failed', error: ok ? null : err } }).catch(() => {});
}

async function sendCode(email) {
  const u = await findUser(email);
  if (!u) return;
  const pr = ((await sb('notify_prefs?user_id=eq.' + u.id + '&select=phone').catch(() => [])) || [])[0];
  const phone = phoneOf((pr && pr.phone) || u.phone);
  if (!phone) return;
  const since = new Date(Date.now() - 15 * 60000).toISOString();
  const recent = await sb('wa_reset_codes?user_id=eq.' + u.id + '&created_at=gte.' + since + '&select=created_at&order=created_at.desc&limit=5');
  if (recent.length >= 3 || (recent[0] && Date.now() - new Date(recent[0].created_at) < 60000)) return;
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await sb('wa_reset_codes?user_id=eq.' + u.id + '&used_at=is.null', { method: 'PATCH', body: { used_at: new Date().toISOString() } });
  await sb('wa_reset_codes', { method: 'POST', body: { user_id: u.id, code_hash: hash(u.id, code), expires_at: new Date(Date.now() + 10 * 60000).toISOString() } });
  const r = await sender.sendCode(phone, code);
  await audit(u, 'password_reset', phone, r.ok, r.error);
}

async function confirm(email, code, password) {
  const bad = { ok: false, error: 'That code is not valid or has expired. Ask for a new one.' };
  const u = await findUser(email);
  if (!u) return bad;
  // one atomic step in the database: checks the code, counts a wrong try, locks after 5, burns a right code
  const good = await sb('rpc/wa_reset_verify', { method: 'POST', body: { p_user: u.id, p_hash: hash(u.id, code) } });
  if (good !== true) return bad;
  const r = await adminSetPassword(u.id, password);
  if (!r.ok) return { ok: false, error: r.error };
  // sign the member out everywhere (other devices, or whoever else had the old password)
  await sb('rpc/wa_reset_revoke_sessions', { method: 'POST', body: { p_user: u.id } }).catch((e) => console.error('wa-reset revoke sessions', e.message));
  const pr = ((await sb('notify_prefs?user_id=eq.' + u.id + '&select=phone').catch(() => [])) || [])[0];
  await audit(u, 'password_reset_done', phoneOf((pr && pr.phone) || u.phone), true);
  return { ok: true };
}

function readJson(req) {
  return new Promise((resolve) => {
    let s = ''; req.on('data', (c) => { s += c; if (s.length > 5000) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (_) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function reply(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': env('WA_RESET_ORIGIN') || env('NOTIFY_ORIGIN', '*'), 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  res.end(code === 204 ? undefined : JSON.stringify(obj));
}

async function handle(req, res) {
  const path = String(req.url || '').split('?')[0];
  if (!path.startsWith('/api/auth/wa-reset/')) return false;
  if (req.method === 'OPTIONS') { reply(res, 204, {}); return true; }
  // Wiring check: shows only yes/no facts, never secrets. Open it in a browser to confirm the relay is set up.
  if (req.method === 'GET' && path.endsWith('/status')) {
    let database = false;
    try {   // read-only probes: the table and the three functions exist and the key works (nothing is written)
      const nil = '00000000-0000-0000-0000-000000000000', post = (fn, body) => sb('rpc/' + fn, { method: 'POST', body });
      await sb('wa_reset_codes?select=id&limit=1');
      await post('wa_reset_rate', { p_key: 'status', p_max: 0, p_window_sec: 1 });   // max 0 = always "limited", never inserts
      await post('wa_reset_verify', { p_user: nil, p_hash: 'x' });
      await post('wa_reset_revoke_sessions', { p_user: nil });
      database = true;
    } catch (_) {}
    reply(res, 200, { wired: true, switched_on: env('WA_RESET') === 'on', sender: sender.provider(), database_ready: database, ready: enabled() && database });
    return true;
  }
  if (req.method !== 'POST') { reply(res, 405, { error: 'Use POST' }); return true; }
  try {
    if (!enabled()) { reply(res, 503, { error: 'Reset by WhatsApp is not available right now. Use the e-mail link instead.' }); return true; }
    const b = await readJson(req);
    const email = String(b.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) { reply(res, 400, { error: 'Enter your e-mail address.' }); return true; }
    const ip = ipOf(req);
    if (path.endsWith('/request')) {
      if ((await tooMany('rq:' + ip, 10, 15 * 60000)) || (await tooMany('rqe:' + email, 5, 15 * 60000))) { reply(res, 429, { error: 'Too many tries. Wait a few minutes and try again.' }); return true; }
      sendCode(email).catch((e) => console.error('wa-reset send', e.message));   // in the background, so the reply never reveals whether the account exists
      reply(res, 200, { ok: true, message: GENERIC }); return true;
    }
    if (path.endsWith('/confirm')) {
      if ((await tooMany('cf:' + ip, 20, 15 * 60000)) || (await tooMany('cfe:' + email, 10, 15 * 60000))) { reply(res, 429, { error: 'Too many tries. Wait a few minutes and try again.' }); return true; }
      const code = String(b.code || '').trim(), pw = String(b.password || '');
      if (!/^\d{6}$/.test(code)) { reply(res, 400, { error: 'Enter the 6-digit code.' }); return true; }
      if (pw.length < 8 || pw.length > 72) { reply(res, 400, { error: 'The new password must be 8 to 72 characters.' }); return true; }
      const r = await confirm(email, code, pw);
      reply(res, r.ok ? 200 : 400, r.ok ? { ok: true } : { error: r.error }); return true;
    }
    reply(res, 404, { error: 'Unknown route' }); return true;
  } catch (e) { console.error('wa-reset', e.message); reply(res, 500, { error: 'Something went wrong. Try again.' }); return true; }
}

module.exports = { handle, phoneOf };
