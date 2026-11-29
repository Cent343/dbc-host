'use strict';
// Broker-side API connector: the client gives a READ-ONLY broker API token, the relay polls the broker and writes the same rows
// the MT agents write (platform = OANDA), so Journal, calendar and review work unchanged. No EA, no PC, no uploader.
// Providers: oanda (bearer token) and exness (see exness-trader.js). Needs: migration/broker-links.sql (+ migration/broker-links-exness.sql for Exness) and  fly secrets set BROKER_SECRET=<64 hex chars>   (openssl rand -hex 32)
const crypto = require('crypto');
const XT = require('./exness-trader');       // Exness trader API (read-only, Ed25519-signed GETs)
const HOSTS = { practice: 'https://api-fxpractice.oanda.com', live: 'https://api-fxtrade.oanda.com' };
const EVERY_MS = +process.env.BROKER_EVERY_MS || 15000;
const EXNESS_EVERY_MS = +process.env.EXNESS_TRADER_EVERY_MS || 60000;   // Exness accounts are polled less often than OANDA (several signed requests per poll)
const secret = () => { const s = process.env.BROKER_SECRET || ''; return /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, 'hex') : null; };

function enc(txt) { const k = secret(), iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv); const b = Buffer.concat([c.update(txt, 'utf8'), c.final()]); return [iv, c.getAuthTag(), b].map(x => x.toString('base64')).join('.'); }
function dec(s) { const k = secret(), [iv, tag, b] = s.split('.').map(x => Buffer.from(x, 'base64')), d = crypto.createDecipheriv('aes-256-gcm', k, iv); d.setAuthTag(tag); return Buffer.concat([d.update(b), d.final()]).toString('utf8'); }

async function oanda(env, token, path) {
  const r = await fetch(HOSTS[env] + path, { headers: { Authorization: 'Bearer ' + token, 'Accept-Datetime-Format': 'RFC3339' }, signal: AbortSignal.timeout(15000) });
  if (r.status === 401 || r.status === 403) throw new Error('the broker refused the token (HTTP ' + r.status + ')');
  if (!r.ok) throw new Error('broker answered HTTP ' + r.status);
  return r.json();
}
const ts = s => (s ? new Date(s).toISOString().replace('T', ' ').slice(0, 19) : '');
const session = s => { const h = new Date(s).getUTCHours(); return h < 7 ? 'Asia' : h < 13 ? 'London' : h < 21 ? 'New York' : 'Other'; };
const csvq = v => { v = String(v == null ? '' : v); return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
const lots = u => (Math.abs(+u) / 100000).toFixed(2);

// One poll of one OANDA account -> a payload in the exact shape /api/ingest takes (platform OANDA)
async function pull(link, token) {
  const id = link.account_id, env = link.env;
  const [sm, op, cl] = await Promise.all([
    oanda(env, token, '/v3/accounts/' + id + '/summary'),
    oanda(env, token, '/v3/accounts/' + id + '/openTrades'),
    oanda(env, token, '/v3/accounts/' + id + '/trades?state=CLOSED&count=500')]);
  const a = sm.account || {};
  let csv = 'Ticket,Account,OpenTime,CloseTime,Instrument,Side,Entry,Exit,Size,StopLoss,TakeProfit,Fees,Session,Status,PnL,Comment,Floating,Current\r\n';
  const inst = i => String(i || '').replace('_', '');
  (cl.trades || []).forEach(t => {
    const u = +t.initialUnits;
    csv += [t.id, id, ts(t.openTime), ts(t.closeTime), inst(t.instrument), u >= 0 ? 'Buy' : 'Sell', t.price, t.averageClosePrice || '', lots(u),
      t.stopLossOrder ? t.stopLossOrder.price : '', t.takeProfitOrder ? t.takeProfitOrder.price : '',
      (+t.financing || 0) + (+t.commission || 0), session(t.openTime), 'closed', (+t.realizedPL || 0).toFixed(2), ''].map(csvq).join(',') + '\r\n';
  });
  (op.trades || []).forEach(t => {
    const u = +t.currentUnits;
    csv += [t.id, id, ts(t.openTime), '', inst(t.instrument), u >= 0 ? 'Buy' : 'Sell', t.price, '', lots(u),
      t.stopLossOrder ? t.stopLossOrder.price : '', t.takeProfitOrder ? t.takeProfitOrder.price : '', '', session(t.openTime), 'open', '', '',
      (+t.unrealizedPL || 0).toFixed(2), ''].map(csvq).join(',') + '\r\n';
  });
  return { platform: 'OANDA', login: id, server: env === 'live' ? 'OANDA fxTrade' : 'OANDA fxPractice', company: 'OANDA', currency: a.currency || '',
    cent: '0', balance: a.balance, equity: a.NAV, updated: new Date().toISOString().replace('T', ' ').slice(0, 19), connected: '1', agent: 'broker-api', csv, candles: '' };
}

function create(ctx) {
  const { dbFetch, H, store } = ctx;
  const patch = (id, o) => dbFetch('/rest/v1/broker_links?id=eq.' + id, { method: 'PATCH', headers: Object.assign({ Prefer: 'return=minimal' }, H), body: JSON.stringify(o) }).catch(() => {});
  async function tick() {
    if (!secret()) return;
    let rows = [];
    try { const r = await dbFetch('/rest/v1/broker_links?select=id,user_id,provider,env,account_id,token_enc,last_ok', { headers: H }); if (r.ok) rows = await r.json(); } catch (e) { return; }
    for (const l of rows) {
      try {
        if (l.provider === 'exness') {
          if (l.last_ok && Date.now() - Date.parse(l.last_ok) < EXNESS_EVERY_MS) continue;
          const p = await XT.pull(XT.unpack(dec(l.token_enc), l.account_id)); delete p._skipped;
          await store(l.user_id, p);
        } else await store(l.user_id, await pull(l, dec(l.token_enc)));
        await patch(l.id, { last_ok: new Date().toISOString(), last_error: null });
      } catch (e) { await patch(l.id, { last_error: String((e && e.message) || e).slice(0, 200) }); }
    }
  }
  return { tick };
}

// HTTP: POST /api/broker/connect | /api/broker/remove | GET /api/broker/list    (header X-Dabanks-Key, same key as the agents)
async function handle(req, res, ctx) {
  if (!req.url.startsWith('/api/broker/')) return false;
  const { send, owner, keyOk, dbFetch, H, store } = ctx;
  const key = String(req.headers['x-dabanks-key'] || '');
  if (!keyOk(key)) { send(401, { error: 'bad key' }); return true; }
  const o = await owner(key).catch(() => null);
  if (!o || !o.uid) { send(401, { error: 'unknown key' }); return true; }
  if (o.disabled) { send(403, { error: 'account disabled' }); return true; }
  if (!secret()) { send(503, { error: 'broker connections are not switched on (BROKER_SECRET missing on the relay)' }); return true; }
  const read = () => new Promise(ok => { let s = ''; req.on('data', c => { s += c; if (s.length > 5e4) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { ok({}); } }); });
  try {
    if (req.method === 'GET' && req.url === '/api/broker/list') {
      const r = await dbFetch('/rest/v1/broker_links?user_id=eq.' + o.uid + '&select=id,provider,env,account_id,last_ok,last_error', { headers: H });
      send(200, { links: r.ok ? await r.json() : [] }); return true;
    }
    const b = await read();
    if (req.method === 'POST' && req.url === '/api/broker/remove') {
      await dbFetch('/rest/v1/broker_links?user_id=eq.' + o.uid + '&id=eq.' + encodeURIComponent(+b.id || 0), { method: 'DELETE', headers: H });
      send(200, { ok: true }); return true;
    }
    if (req.method === 'POST' && req.url === '/api/broker/connect') {
      if (b.provider === 'exness') {
        const apiKey = String(b.api_key || b.token || '').trim(), account = String(b.account_id || '').trim();
        if (!XT.validApiKey(apiKey)) { send(400, { error: 'bad key', reason: 'paste the Exness API key (the key id that starts with exnsk)' }); return true; }
        if (!XT.validAccount(account)) { send(400, { error: 'bad account', reason: 'enter your Exness account number (digits only)' }); return true; }
        let pem; try { XT.parsePrivateKey(b.private_key); pem = String(b.private_key).trim(); } catch (e) { send(400, { error: 'bad private key', reason: e.message }); return true; }
        const p = await XT.pull({ apiKey, key: XT.parsePrivateKey(pem), account });   // proves the key works and reads the account BEFORE anything is saved
        const skipped = p._skipped; delete p._skipped;
        await store(o.uid, p);
        const r = await dbFetch('/rest/v1/broker_links?on_conflict=user_id,provider,account_id', { method: 'POST', headers: Object.assign({ Prefer: 'resolution=merge-duplicates,return=minimal' }, H),
          body: JSON.stringify({ user_id: o.uid, provider: 'exness', env: 'live', account_id: account, token_enc: enc(XT.pack(apiKey, pem)), last_ok: new Date().toISOString(), last_error: null }) });
        if (!r.ok) { send(424, { error: 'storage error', reason: 'could not save the connection (did you run migration/broker-links-exness.sql?)' }); return true; }
        send(200, { ok: true, account, balance: p.balance, currency: p.currency, skipped_trades: skipped || 0 }); return true;
      }
      const env = b.env === 'live' ? 'live' : 'practice', token = String(b.token || '').trim();
      if (b.provider !== 'oanda') { send(400, { error: 'unsupported broker', reason: 'only oanda and exness are supported' }); return true; }
      if (!/^[\w-]{20,128}$/.test(token)) { send(400, { error: 'bad token', reason: 'paste the OANDA API token' }); return true; }
      let id = String(b.account_id || '').trim();
      if (!id) { const l = await oanda(env, token, '/v3/accounts'); id = l.accounts && l.accounts[0] && l.accounts[0].id; }
      if (!/^[\d-]{6,30}$/.test(id || '')) { send(400, { error: 'no account', reason: 'could not find an OANDA account for this token (check practice / live)' }); return true; }
      const link = { account_id: id, env };
      const p = await pull(link, token);                       // proves the token works and reads the account BEFORE anything is saved
      await store(o.uid, p);
      const r = await dbFetch('/rest/v1/broker_links?on_conflict=user_id,provider,account_id', { method: 'POST', headers: Object.assign({ Prefer: 'resolution=merge-duplicates,return=minimal' }, H),
        body: JSON.stringify({ user_id: o.uid, provider: 'oanda', env, account_id: id, token_enc: enc(token), last_ok: new Date().toISOString(), last_error: null }) });
      if (!r.ok) { send(424, { error: 'storage error' }); return true; }
      send(200, { ok: true, account: id, balance: p.balance, currency: p.currency }); return true;
    }
    send(404, { error: 'not found' }); return true;
  } catch (e) { send(400, { error: 'broker error', reason: String((e && e.message) || e).slice(0, 160) }); return true; }
}
module.exports = { handle, create };
