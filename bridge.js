'use strict';
// Shared by the desktop app (local receiver) and the relay server.
const crypto = require('crypto');

function parseCsv(text) {
  const rows = []; let r = [], c = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { r.push(c); c = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      r.push(c); c = '';
      if (r.some(x => x.trim())) rows.push(r);
      r = [];
    } else c += ch;
  }
  r.push(c);
  if (r.some(x => x.trim())) rows.push(r);
  return rows;
}

function rowsFromCsv(text) {
  const rows = parseCsv(String(text).replace(/^\uFEFF/, ''));
  if (!rows.length) return [];
  const H = rows[0].map(h => h.trim());
  return rows.slice(1)
    .map(r => { const o = {}; H.forEach((h, i) => { o[h] = (r[i] || '').trim(); }); return o; })
    .filter(o => o.Ticket && o.Instrument);
}

// Candles sent by the agent: Symbol,TF,Time,Open,High,Low,Close  ->  { SYMBOL: { tf, bars: [[time,o,h,l,c], ...] } }
function candlesFromCsv(text) {
  const out = {};
  if (typeof text !== 'string' || !text) return out;
  const rows = parseCsv(text.replace(/^\uFEFF/, ''));
  let syms = 0;
  rows.slice(1).forEach(r => {
    const f = r.map(x => x.trim());
    const O = +f[3], H = +f[4], L = +f[5], C = +f[6];
    if (!f[0] || !f[2] || !(O > 0) || !(H > 0) || !(L > 0) || !(C > 0)) return;
    const k = f[0].toUpperCase();
    if (!out[k]) { if (syms >= 50) return; syms++; out[k] = { tf: +f[1] || 0, bars: [] }; }
    if (out[k].bars.length < 500) out[k].bars.push([f[2], O, H, L, C]);
  });
  return out;
}

// Validate a payload sent by the agent and turn it into what the app understands.
function toMessage(p) {
  if (!p || !/^(MT[45]|OANDA|EXNESS)$/.test(p.platform) || !(p.platform === 'OANDA' ? /^[\d-]{6,30}$/ : /^\d{1,12}$/).test(String(p.login)) || typeof p.csv !== 'string') {
    throw new Error('bad payload');
  }
  const info = {};
  ['platform', 'login', 'server', 'company', 'currency', 'cent', 'balance', 'equity', 'updated', 'connected', 'agent'].forEach(k => {
    info[k] = String(p[k] == null ? '' : p[k]).slice(0, 80);
  });
  return { acct: p.platform + '-' + p.login, info, rows: rowsFromCsv(p.csv), candles: candlesFromCsv(p.candles) };
}

function authOK(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// HTTP handler for POST /api/ingest.  opts.authorize(key) -> boolean, opts.onPayload(key, payload)
function ingestHandler(opts) {
  return function (req, res) {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true });
    if (req.method !== 'POST' || req.url !== '/api/ingest') return send(404, { error: 'not found' });
    const key = String(req.headers['x-dabanks-key'] || '');
    if (!opts.authorize(key)) return send(401, { error: 'bad key' });
    let size = 0; const chunks = []; let dead = false;
    req.on('data', c => {
      size += c.length;
      if (size > 2e7) { dead = true; send(413, { error: 'too large' }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (dead) return;
      try {
        const p = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        toMessage(p); // validates
        opts.onPayload(key, p);
        send(200, { ok: true });
      } catch (e) { send(400, { error: 'bad payload' }); }
    });
  };
}

module.exports = { parseCsv, rowsFromCsv, candlesFromCsv, toMessage, authOK, ingestHandler };
