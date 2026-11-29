'use strict';
// Dabanks relay (Supabase edition).
// The MetaTrader agent POSTs to /api/ingest with the user's personal Connect key (header X-Dabanks-Key).
// The relay looks up which user owns that key and stores the data in that user's row (mt_accounts).
// Needs env: SUPABASE_URL and SUPABASE_SERVICE_KEY (the secret key; keep it ONLY on the relay).
//
// Concurrency notes
//  - The relay keeps NO per-account or per-terminal state between requests (the only cache is key -> user id).
//    Every request is handled independently, and every account is its own row, identified by acct = "MT4-<login>" / "MT5-<login>".
//    MT4 and MT5 of the same user therefore never share a row, a lock or a queue here.
//  - Failures are no longer collapsed into one generic 400. See RelayError below: the response says WHICH step failed.
//      400 payload problem (invalid JSON, wrong platform/login, csv missing)   -> fix the sender
//      404 heartbeat for an account that has no stored row yet                  -> sender must send full data
//      409 the database rejected the write (constraint / unique violation)      -> a database rule is blocking the write
//      424 the database could not be reached, timed out or failed otherwise    -> database/network problem
//    Set RELAY_DEBUG_ERRORS=1 to also return the database's own message to the sender (it is always written to the relay log).
const http = require('http');
const { toMessage } = require('./bridge');
const notify = require('./notify');         // SMS / WhatsApp alerts: additive, completely inert unless NOTIFY_MODE is dry or live
const brokers = require('./brokers');       // broker-side API connections (OANDA): own endpoints, additive
const portfolio = require('./portfolio');   // DBC Investor Portfolio (team feed, copy receiver, payments): additive, own endpoints

const PORT = process.env.PORT || 8787;
const URL_ = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SKEY = process.env.SUPABASE_SERVICE_KEY || '';
const DB_TIMEOUT_MS = +process.env.DB_TIMEOUT_MS || 20000;
const DEBUG_ERRORS = process.env.RELAY_DEBUG_ERRORS === '1';
const LOG_OK = process.env.RELAY_LOG_OK === '1';
if (!URL_ || !SKEY) console.error('WARNING: SUPABASE_URL / SUPABASE_SERVICE_KEY are not set');

const KEY_OK = k => /^[A-Za-z0-9]{16,64}$/.test(k);
const H = { apikey: SKEY, 'Content-Type': 'application/json' };
// Legacy service_role keys are JWTs and go in Authorization too; the newer sb_secret_ keys are not JWTs and go in apikey only.
if (!/^sb_secret_/.test(SKEY)) H.Authorization = 'Bearer ' + SKEY;
const PE = portfolio.create({ url: URL_, serviceKey: SKEY, headers: H });
const NE = notify.create({ url: URL_, serviceKey: SKEY, headers: H });
notify.start(NE);
const cache = new Map(); // key -> { uid, disabled, at }

// An error that already knows which HTTP status and which explanation the sender should get.
class RelayError extends Error {
  constructor(status, reason, extra) { super(reason); this.status = status; this.reason = reason; this.extra = extra || {}; }
}

// fetch() against Supabase with a hard timeout, so one stuck database call can never hang a request forever.
function dbFetch(path, opts) {
  return fetch(URL_ + path, Object.assign({ signal: AbortSignal.timeout(DB_TIMEOUT_MS) }, opts)).catch(e => {
    const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new RelayError(424, 'database unreachable', { stage: 'network', db_message: timedOut ? 'timed out after ' + DB_TIMEOUT_MS + ' ms' : String((e && e.message) || e).slice(0, 160) });
  });
}

// Turn a non-OK Supabase answer into a RelayError that carries the real reason (PostgREST/Postgres error code and message).
async function dbError(stage, r) {
  let txt = ''; try { txt = await r.text(); } catch (e) { /* body unreadable */ }
  let j = null; try { j = JSON.parse(txt); } catch (e) { /* not JSON */ }
  const pg = j && j.code ? String(j.code) : '';
  const msg = String((j && (j.message || j.error)) || txt || '').slice(0, 300);
  return new RelayError(/^23/.test(pg) ? 409 : 424, 'database rejected the ' + stage, { stage, supabase_status: r.status, pg_code: pg, db_message: msg, hint: j && j.hint ? String(j.hint).slice(0, 200) : undefined });
}

async function owner(key) {
  const c = cache.get(key);
  if (c && Date.now() - c.at < 60000) return c;
  const r = await dbFetch('/rest/v1/profiles?connect_key=eq.' + encodeURIComponent(key) + '&select=id,disabled', { headers: H });
  if (!r.ok) throw await dbError('key lookup', r);
  const rows = await r.json();
  const v = rows[0] ? { uid: rows[0].id, disabled: !!rows[0].disabled, at: Date.now() } : { uid: null, at: Date.now() };
  cache.set(key, v);
  if (cache.size > 5000) cache.clear();
  return v;
}

// Exact reason a payload is refused (the sender sees this in the 400 answer).
function badIdentity(p) {
  if (!p || typeof p !== 'object') return 'payload is not a JSON object';
  if (!/^(MT[45]|OANDA|EXNESS)$/.test(String(p.platform))) return 'platform must be MT4, MT5, OANDA or EXNESS (got "' + String(p.platform).slice(0, 12) + '")';
  if (!(p.platform === 'OANDA' ? /^[\d-]{6,30}$/ : /^\d{1,12}$/).test(String(p.login))) return 'login must be 1-12 digits (got "' + String(p.login).slice(0, 16) + '")';
  return '';
}
function badFull(p) {
  const id = badIdentity(p);
  if (id) return id;
  if (typeof p.csv !== 'string') return 'csv is missing or not text';
  return '';
}

async function store(uid, p) {
  const why = badFull(p);
  if (why) throw new RelayError(400, why, { stage: 'validate' });
  let m;
  try { m = toMessage(p); } catch (e) { throw new RelayError(400, 'payload could not be read: ' + e.message, { stage: 'validate' }); }
  const now = new Date().toISOString();
  const row = {
    user_id: uid, acct: m.acct, platform: p.platform, login: String(p.login),
    info: m.info, csv: String(p.csv || ''), candles: String(p.candles || ''), received_at: now, beat_at: now, state: 'running', state_at: now
  };
  const r = await dbFetch('/rest/v1/mt_accounts?on_conflict=user_id,acct', {
    method: 'POST', headers: Object.assign({ Prefer: 'resolution=merge-duplicates,return=minimal' }, H), body: JSON.stringify(row)
  });
  if (!r.ok) throw await dbError('store of ' + m.acct, r);
  return m.acct;
}

// Small "still running" ping from the agent: only refreshes the last-seen time of an account that already exists.
// select=acct keeps the answer tiny (without it Supabase sends the whole updated row back, trades and candles included, on every ping).
async function beat(uid, p) {
  const why = badIdentity(p);
  if (why) throw new RelayError(400, 'bad heartbeat: ' + why, { stage: 'validate' });
  const acct = p.platform + '-' + p.login;
  const now = new Date().toISOString();
  const r = await dbFetch('/rest/v1/mt_accounts?user_id=eq.' + encodeURIComponent(uid) + '&acct=eq.' + encodeURIComponent(acct) + '&select=acct', {
    method: 'PATCH', headers: Object.assign({ Prefer: 'return=representation' }, H), body: JSON.stringify({ beat_at: now, state: 'running', state_at: now })
  });
  if (!r.ok) throw await dbError('heartbeat of ' + acct, r);
  // no row updated = this account was never stored yet: tell the uploader so it sends the full data
  const rows = await r.json().catch(() => []);
  if (!Array.isArray(rows) || !rows.length) throw new RelayError(404, 'unknown account, send full data', { stage: 'heartbeat' });
  return acct;
}

// The Dabanks Uploader reports what it sees on the PC: closed (terminal not running), updating (terminal running, upload not confirmed yet) or agent_stopped.
async function setStatus(uid, p) {
  const why = badIdentity(p);
  if (why) throw new RelayError(400, 'bad status: ' + why, { stage: 'validate' });
  if (p.state !== 'agent_stopped' && p.state !== 'closed' && p.state !== 'updating') throw new RelayError(400, 'bad status: state must be closed, updating or agent_stopped', { stage: 'validate' });
  const acct = p.platform + '-' + p.login;
  const r = await dbFetch('/rest/v1/mt_accounts?user_id=eq.' + encodeURIComponent(uid) + '&acct=eq.' + encodeURIComponent(acct), {
    method: 'PATCH', headers: Object.assign({ Prefer: 'return=minimal' }, H), body: JSON.stringify({ state: p.state, state_at: new Date().toISOString() })
  });
  if (!r.ok) throw await dbError('status of ' + acct, r);
  return acct;
}

process.on('unhandledRejection', e => console.error('unhandled rejection:', e && e.message ? e.message : e));

http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Dabanks-Key, Authorization, apikey');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  const send = (code, obj) => { if (res.headersSent || res.writableEnded) return; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method === 'GET' && req.url === '/health') {
    // db:true only if the secret key really works against Supabase (not just that the settings exist)
    let db = false, why = '';
    try { const r = await dbFetch('/rest/v1/mt_accounts?select=id&limit=1', { headers: H }); db = r.ok; if (!r.ok) why = 'supabase answered ' + r.status; }
    catch (e) { why = 'cannot reach supabase'; }
    return send(200, db ? { ok: true, db: true } : { ok: true, db: false, why });
  }
  if (await portfolio.handle(req, res, { E: PE, send, owner, keyOk: KEY_OK })) return;
  if (await notify.handle(req, res, { E: NE, send })) return;
  if (await brokers.handle(req, res, { send, owner, keyOk: KEY_OK, dbFetch, H, store })) return;
  if (req.method !== 'POST' || req.url !== '/api/ingest') return send(404, { error: 'not found' });
  const key = String(req.headers['x-dabanks-key'] || '');
  if (!KEY_OK(key)) return send(401, { error: 'bad key' });
  let size = 0; const chunks = []; let dead = false;
  req.on('error', e => { dead = true; console.error('upload aborted by sender:', e && e.message); });
  req.on('data', c => { size += c.length; if (size > 2e7) { dead = true; send(413, { error: 'too large' }); req.destroy(); return; } chunks.push(c); });
  req.on('end', async () => {
    if (dead) return;
    const t0 = Date.now(); let tag = '-', kind = 'upload';
    try {
      const o = await owner(key);
      if (!o.uid) return send(401, { error: 'unknown key' });
      if (o.disabled) return send(403, { error: 'account disabled' });
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch (e) { throw new RelayError(400, 'invalid JSON: the upload arrived cut off or corrupted (' + size + ' bytes)', { stage: 'parse' }); }
      if (!body || typeof body !== 'object') throw new RelayError(400, 'payload is not a JSON object', { stage: 'parse' });
      tag = String(body.platform).replace(/[^\w]/g, '').slice(0, 6) + '-' + String(body.login).replace(/[^\w]/g, '').slice(0, 14);
      if (body.hb) { kind = 'heartbeat'; await beat(o.uid, body); }
      else if (body.status) { kind = 'status:' + String(body.state); await setStatus(o.uid, body); }
      else {
        await store(o.uid, body);
        portfolio.onIngest(PE, o.uid, body).catch(e => console.error('team sync:', e.message));
        notify.onIngest(NE, o.uid, body).catch(e => console.error('notify:', e.message));
      }
      if (LOG_OK) console.log('ok ' + kind + ' ' + tag + ' ' + (Date.now() - t0) + 'ms ' + size + 'B');
      send(200, { ok: true });
    } catch (e) {
      if (e instanceof RelayError) {
        // the full reason always goes to the relay log (fly logs); the sender gets stage + code, and the message only in debug mode
        console.error('refused ' + kind + ' ' + tag + ' -> HTTP ' + e.status + ': ' + e.reason + (e.extra.db_message ? ' | db: ' + e.extra.db_message : '') + (e.extra.pg_code ? ' | pg ' + e.extra.pg_code : ''));
        const out = { error: e.status === 404 ? e.reason : (e.status === 400 ? 'bad payload' : 'storage error'), reason: e.reason, stage: e.extra.stage };
        if (e.extra.pg_code) out.pg_code = e.extra.pg_code;
        if (e.extra.supabase_status) out.supabase_status = e.extra.supabase_status;
        if (DEBUG_ERRORS && e.extra.db_message) out.db_message = e.extra.db_message;
        if (DEBUG_ERRORS && e.extra.hint) out.hint = e.extra.hint;
        return send(e.status, out);
      }
      console.error('relay bug on ' + kind + ' ' + tag + ': ' + (e && e.stack ? e.stack : e));
      send(500, { error: 'relay error', reason: String((e && e.message) || e).slice(0, 120) });
    }
  });
}).listen(PORT, () => console.log('Dabanks relay (Supabase) listening on port ' + PORT));
const BK = brokers.create({ dbFetch, H, store });
setInterval(() => BK.tick().catch(e => console.error('broker poll:', e && e.message)), +process.env.BROKER_EVERY_MS || 15000);
const EXV = require('./exness').create({ dbFetch, H });
setInterval(() => EXV.tick().catch(e => console.error('exness verify:', e && e.message)), +process.env.EXNESS_VERIFY_EVERY_MS || 600000);
