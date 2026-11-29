'use strict';
// Exness TRADER API connector (READ-ONLY). The client creates an API key + Ed25519 key pair in their own Exness account,
// pastes the API key id and the PRIVATE key into the web app, and the relay polls their account and writes the same rows the
// MetaTrader agents write (platform = EXNESS), so Journal, calendar and review work unchanged. No EA, no PC, no uploader.
//
// Safety: this module only ever sends HTTP GET. It has no code path that places, modifies or closes an order, so even a key that
// has trading rights cannot be used to trade through Dabanks. Clients should still create the key with read-only scopes.
//
// Spec: Exness Trader API v1.0.2 (trading_public.yaml). Endpoints used:
//   GET /v1/configuration/accounts/{id}/account   currency
//   GET /v1/configuration/accounts/{id}/limits    history range / age limits
//   GET /v1/trading/accounts/{id}/snapshot        open positions, pending orders, balance/equity
//   GET /v1/history/accounts/{id}/deals           open/close/swap deals (paged, windowed)
//   GET /v1/history/accounts/{id}/orders          sl/tp prices of closed positions (paged, windowed)
//
// The spec says only `servers: /`, so the host comes from EXNESS_TRADER_API_BASE (or EXNESS_API_BASE), default https://api.exness.com.
const crypto = require('crypto');

const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const base = () => (process.env.EXNESS_TRADER_API_BASE || process.env.EXNESS_API_BASE || 'https://api.exness.com').replace(/\/+$/, '');
const DAY = 86400000;
const DEFAULT_RANGE_DAYS = 30, DEFAULT_AGE_DAYS = 90, MAX_WINDOWS = 40, MAX_PAGES = 60;
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// Accepts a PEM (with real or "\n"-escaped line breaks), the bare base64 of a PKCS8 DER, or the bare base64 of a 32-byte seed.
function parsePrivateKey(input) {
  let s = String(input || '').trim().replace(/\\n/g, '\n');
  if (!s) throw new Error('the private key is empty');
  let key;
  try {
    if (/-----BEGIN/.test(s)) key = crypto.createPrivateKey(s);
    else {
      const raw = Buffer.from(s.replace(/\s+/g, ''), 'base64');
      key = raw.length === 32
        ? crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' })
        : crypto.createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' });
    }
  } catch (e) { throw new Error('the private key could not be read (paste the whole private key, including the BEGIN/END lines)'); }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the private key must be an Ed25519 key');
  return key;
}

// EXN-* headers exactly as the spec describes. `idempotency_key` is empty for GET. `path` includes the query string as sent.
function signedHeaders(apiKey, privateKey, method, pathWithQuery, body, nowMs) {
  const ts = nowMs || Date.now();
  const payload = Buffer.from(JSON.stringify({
    api_key: apiKey, idempotency_key: '', timestamp: ts, sign_version: 1, method: String(method).toUpperCase(), path: pathWithQuery,
    body_hash: b64u(crypto.createHash('sha256').update(Buffer.from(body || '')).digest())
  }));
  return {
    'EXN-API-KEY': apiKey, 'EXN-IDEMPOTENCY-KEY': '', 'EXN-TIMESTAMP': String(ts), 'EXN-SIGN-VERSION': '1',
    'EXN-DATA': b64u(payload), 'EXN-SIGN': b64u(crypto.sign(null, payload, privateKey)), Accept: 'application/json'
  };
}

// One signed GET. Query strings are built by the caller and signed exactly as sent (no re-ordering, no re-encoding).
async function get(creds, pathWithQuery, f) {
  const r = await (f || fetch)(base() + pathWithQuery, { method: 'GET', headers: signedHeaders(creds.apiKey, creds.key, 'GET', pathWithQuery), signal: AbortSignal.timeout(20000) });
  if (r.ok) return r.json();
  let code = ''; try { const j = await r.json(); code = String((j && ((j.error && j.error.code) || j.code)) || '').slice(0, 60); } catch (e) { /* no body */ }
  if (r.status === 401 || r.status === 403) throw new Error('Exness refused the API key (HTTP ' + r.status + (code ? ', ' + code : '') + '). Check the key, its account access and its allowed IP address');
  if (r.status === 404) throw new Error('Exness does not know this account number for this key (HTTP 404' + (code ? ', ' + code : '') + ')');
  if (r.status === 429) throw new Error('Exness rate limit reached (HTTP 429), will retry');
  throw new Error('Exness answered HTTP ' + r.status + (code ? ' ' + code : ''));
}

const ts = s => (s ? new Date(s).toISOString().replace('T', ' ').slice(0, 19) : '');
const session = s => { const h = new Date(s).getUTCHours(); return h < 7 ? 'Asia' : h < 13 ? 'London' : h < 21 ? 'New York' : 'Other'; };
const csvq = v => { v = String(v == null ? '' : v); return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const fix = (n, d) => (Number.isFinite(n) ? n.toFixed(d) : '');
const trimNum = n => (Number.isFinite(n) ? String(+n.toFixed(8)) : '');

// Per-account cache so a poll only asks Exness for what changed. Memory only: after a restart the first poll reloads the history window.
const cache = new Map(); // account -> { limits, limitsAt, deals: Map, orders: Map, dealsUpto, ordersUpto }

async function getLimits(creds, st, f) {
  if (st.limits && Date.now() - st.limitsAt < 6 * 3600000) return st.limits;
  let range = DEFAULT_RANGE_DAYS, age = DEFAULT_AGE_DAYS;
  try {
    const j = await get(creds, '/v1/configuration/accounts/' + creds.account + '/limits', f);
    const m = ((j.limits || {}).rest || {}).methods || [];
    const one = m.find(x => x.api_operation_id === 'getDealsHistory') || {};
    if (one.limits && one.limits.history_range_days > 0) range = one.limits.history_range_days;
    if (one.limits && one.limits.history_age_days > 0) age = one.limits.history_age_days;
  } catch (e) { if (/refused|rate limit/.test(e.message)) throw e; /* otherwise fall back to the defaults */ }
  st.limits = { range: Math.min(range, 90), age: Math.min(age, 365) }; st.limitsAt = Date.now();
  return st.limits;
}

// Reads one history collection (deals or orders) in windows of at most `range` days, following cursors. Returns the items as they arrive.
async function history(creds, kind, from, to, lim, f) {
  const items = [], rangeMs = (lim.range * DAY) - 60000;
  let windows = 0;
  for (let a = from; a < to && windows < MAX_WINDOWS; a += rangeMs, windows++) {
    const b = Math.min(a + rangeMs, to);
    let path = '/v1/history/accounts/' + creds.account + '/' + kind + '?from=' + encodeURIComponent(new Date(a).toISOString()) + '&to=' + encodeURIComponent(new Date(b).toISOString()) + '&limit=200';
    for (let page = 0; page < MAX_PAGES; page++) {
      const j = await get(creds, path, f);
      (j.items || []).forEach(x => items.push(x));
      if (!j.has_more || !j.next_cursor) break;
      path = '/v1/history/accounts/' + creds.account + '/' + kind + '?cursor=' + encodeURIComponent(j.next_cursor) + '&limit=200'; // cursor can only be combined with limit
    }
  }
  return items;
}

async function refresh(creds, st, kind, lim, now, f) {
  const key = kind + 'Upto', map = st[kind] || (st[kind] = new Map());
  const from = st[key] ? st[key] - DAY : now - (lim.age * DAY) + 3600000; // one day of overlap so late-arriving events are never missed
  const items = await history(creds, kind, Math.max(from, now - (lim.age * DAY) + 3600000), now, lim, f);
  items.forEach(it => { const o = kind === 'deals' ? it.deal : it.order; const id = o && (kind === 'deals' ? o.deal_id : o.order_id); if (id) map.set(String(id), o); });
  st[key] = now;
}

// Pairs the flat deal list into round-trip trades per position_id.
//   open deals  -> side, size, volume-weighted entry, open time
//   close deals -> volume-weighted exit, realised P&L (sum of profit.amount), close time
//   swap_fee / admin_fee / dividend deals linked to the position -> added to Fees (signed values exactly as Exness reports them)
// A position whose open deal is outside the history window is skipped (its side cannot be known for certain); `skipped` counts them.
function buildTrades(deals, orders, openIds) {
  const pos = new Map(); let skipped = 0;
  deals.forEach(d => {
    if (!d.position_id) return;
    const p = pos.get(d.position_id) || { id: d.position_id, opens: [], closes: [], fees: 0, instrument: '' };
    pos.set(d.position_id, p);
    if (d.instrument) p.instrument = d.instrument;
    if (d.type === 'open') p.opens.push(d);
    else if (d.type === 'close') p.closes.push(d);
    else if (d.type === 'swap_fee' || d.type === 'admin_fee' || d.type === 'dividend') p.fees += num(d.profit && d.profit.amount);
  });
  // last known SL/TP per position from the order history
  const sltp = new Map();
  Array.from(orders.values()).sort((a, b) => String(a.update_time || a.create_time).localeCompare(String(b.update_time || b.create_time))).forEach(o => {
    if (!o.position_id) return;
    const c = sltp.get(o.position_id) || {};
    if (o.stop_loss_price != null && o.stop_loss_price !== '') c.sl = o.stop_loss_price;
    if (o.take_profit_price != null && o.take_profit_price !== '') c.tp = o.take_profit_price;
    sltp.set(o.position_id, c);
  });
  const out = [];
  pos.forEach(p => {
    if (openIds.has(p.id) || !p.closes.length) return;          // still open (or partially closed): the snapshot reports it as open
    if (!p.opens.length) { skipped++; return; }
    const ov = p.opens.reduce((s, d) => s + num(d.volume), 0), cv = p.closes.reduce((s, d) => s + num(d.volume), 0);
    const w = (arr, f) => { const v = arr.reduce((s, d) => s + num(d.volume), 0); return v > 0 ? arr.reduce((s, d) => s + num(d.price) * num(d.volume), 0) / v : num(arr[0].price); };
    const first = p.opens.slice().sort((a, b) => String(a.create_time).localeCompare(String(b.create_time)))[0];
    const last = p.closes.slice().sort((a, b) => String(b.create_time).localeCompare(String(a.create_time)))[0];
    const fees = p.fees + p.opens.concat(p.closes).reduce((s, d) => s + num(d.commission), 0);
    const pnl = p.closes.reduce((s, d) => s + num(d.profit && d.profit.amount), 0);
    const c = sltp.get(p.id) || {};
    out.push({ id: p.id, open: first.create_time, close: last.create_time, instrument: p.instrument || first.instrument, side: first.direction === 'sell' ? 'Sell' : 'Buy',
      entry: w(p.opens), exit: w(p.closes), size: ov || cv, sl: c.sl || '', tp: c.tp || '', fees, pnl, partial: ov > 0 && cv + 1e-9 < ov });
  });
  out.sort((a, b) => String(a.close).localeCompare(String(b.close)));
  return { trades: out, skipped };
}

function toCsv(account, trades, snap, sltpOpen) {
  let csv = 'Ticket,Account,OpenTime,CloseTime,Instrument,Side,Entry,Exit,Size,StopLoss,TakeProfit,Fees,Session,Status,PnL,Comment,Floating,Current\r\n';
  trades.forEach(t => {
    csv += [t.id, account, ts(t.open), ts(t.close), t.instrument, t.side, trimNum(t.entry), trimNum(t.exit), trimNum(t.size), t.sl, t.tp, fix(t.fees, 2), session(t.open), 'closed', fix(t.pnl, 2), ''].map(csvq).join(',') + '\r\n';
  });
  (snap.positions || []).filter(p => p.state !== 'closed').forEach(p => {
    const c = sltpOpen.get(p.position_id) || {};
    csv += [p.position_id, account, ts(p.create_time), '', p.instrument, p.direction === 'sell' ? 'Sell' : 'Buy', p.open_price || '', '', p.volume || p.initial_volume || '', c.sl || '', c.tp || '',
      fix(num(p.commission) + num(p.swap), 2), session(p.create_time), 'open', '', '', '', ''].map(csvq).join(',') + '\r\n';
  });
  return csv;
}

// One poll of one Exness account -> a payload in the exact shape /api/ingest takes (platform EXNESS).
async function pull(creds, f) {
  const now = Date.now();
  const st = cache.get(creds.account) || {}; cache.set(creds.account, st);
  if (cache.size > 500) { cache.clear(); cache.set(creds.account, st); }
  const [acc, snap] = await Promise.all([get(creds, '/v1/configuration/accounts/' + creds.account + '/account', f), get(creds, '/v1/trading/accounts/' + creds.account + '/snapshot', f)]);
  const lim = await getLimits(creds, st, f);
  await refresh(creds, st, 'deals', lim, now, f);
  await refresh(creds, st, 'orders', lim, now, f);
  const open = (snap.positions || []).filter(p => p.state !== 'closed');
  const openIds = new Set(open.map(p => p.position_id));
  const sltpOpen = new Map();
  (snap.orders || []).forEach(o => { if (o.position_id && (o.stop_loss_price || o.take_profit_price)) { const c = sltpOpen.get(o.position_id) || {}; if (o.stop_loss_price) c.sl = o.stop_loss_price; if (o.take_profit_price) c.tp = o.take_profit_price; sltpOpen.set(o.position_id, c); } });
  const { trades, skipped } = buildTrades(Array.from(st.deals.values()), st.orders, openIds);
  const a = snap.account_state || {}, s = acc.settings || {};
  return { platform: 'EXNESS', login: creds.account, server: 'Exness API', company: 'Exness', currency: s.currency || '', cent: '0', balance: a.balance, equity: a.equity,
    updated: new Date(now).toISOString().replace('T', ' ').slice(0, 19), connected: '1', agent: 'broker-api', csv: toCsv(creds.account, trades, snap, sltpOpen), candles: '', _skipped: skipped };
}

// What the relay stores (encrypted) in broker_links.token_enc for an Exness link.
const pack = (apiKey, pem) => JSON.stringify({ k: apiKey, pem });
function unpack(txt, account) { const j = JSON.parse(txt); return { apiKey: j.k, key: parsePrivateKey(j.pem), account: String(account) }; }

const validApiKey = k => /^[A-Za-z0-9_.~-]{8,200}$/.test(String(k || ''));
const validAccount = a => /^\d{5,12}$/.test(String(a || ''));

module.exports = { parsePrivateKey, signedHeaders, get, pull, buildTrades, toCsv, pack, unpack, validApiKey, validAccount, _cache: cache };
