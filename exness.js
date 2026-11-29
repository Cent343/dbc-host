'use strict';
// Exness PARTNER API: confirms automatically that a client's Exness account number is under YOUR partner link.
// Uses GET /v1/partnership/reports/clients/accounts (scope partnership.all:read), signed with Ed25519 EXN-* headers
// (https://www.exness-api.com/authentication/request-signing). Inert unless the three secrets below are set on Fly:
//   fly secrets set EXNESS_PARTNER_KEY=exnsk_...  EXNESS_PARTNER_PRIVATE_KEY="$(cat private.pem)"  [EXNESS_API_BASE=https://api.exness.com]
// It only ever marks an account VERIFIED (found in your report). It never rejects: an account not found stays "pending".
const crypto = require('crypto');
const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const EVERY = +process.env.EXNESS_VERIFY_EVERY_MS || 600000;
const cfg = () => ({ key: process.env.EXNESS_PARTNER_KEY || '', pem: (process.env.EXNESS_PARTNER_PRIVATE_KEY || '').replace(/\\n/g, '\n'), base: (process.env.EXNESS_API_BASE || 'https://api.exness.com').replace(/\/+$/, '') });

function signedHeaders(c, method, pathWithQuery, body) {
  const ts = Date.now(), bodyBuf = Buffer.from(body || '');
  const payload = Buffer.from(JSON.stringify({ api_key: c.key, idempotency_key: '', timestamp: ts, sign_version: 1, method: method.toUpperCase(), path: pathWithQuery,
    body_hash: b64u(crypto.createHash('sha256').update(bodyBuf).digest()) }));
  const sig = crypto.sign(null, payload, crypto.createPrivateKey(c.pem));
  return { 'EXN-API-KEY': c.key, 'EXN-IDEMPOTENCY-KEY': '', 'EXN-TIMESTAMP': String(ts), 'EXN-SIGN-VERSION': '1', 'EXN-DATA': b64u(payload), 'EXN-SIGN': b64u(sig) };
}
// The report's response schema is not published, so collect account numbers from any field whose NAME looks like an account/login.
function collect(node, out) {
  if (Array.isArray(node)) node.forEach(n => collect(n, out));
  else if (node && typeof node === 'object') Object.keys(node).forEach(k => {
    const v = node[k];
    if (/acc|login/i.test(k) && /^\d{5,12}$/.test(String(v))) out.add(String(v)); else collect(v, out);
  });
  return out;
}
async function partnerAccounts(c, fetchImpl) {
  const out = new Set(); const f = fetchImpl || fetch;
  for (let off = 0, page = 0; page < 200; page++) {
    const path = '/v1/partnership/reports/clients/accounts?limit=100&offset=' + off;
    const r = await f(c.base + path, { headers: signedHeaders(c, 'GET', path, ''), signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('Exness partner API answered HTTP ' + r.status);
    const j = await r.json(), before = out.size, rows = Array.isArray(j) ? j : (j.data || j.items || j.accounts || j.results || []);
    collect(j, out);
    if (!rows.length || rows.length < 100) break;
    off += 100; if (out.size === before && page > 3) break;
  }
  return out;
}
function create(ctx) {
  const { dbFetch, H } = ctx;
  async function tick() {
    const c = cfg(); if (!c.key || !c.pem) return;
    let pend = [];
    try { const r = await dbFetch('/rest/v1/broker_accounts?broker=eq.exness&status=eq.pending&select=id,account_no', { headers: H }); if (r.ok) pend = await r.json(); } catch (e) { return; }
    if (!pend.length) return;
    const have = await partnerAccounts(c);
    for (const p of pend) if (have.has(String(p.account_no)))
      await dbFetch('/rest/v1/broker_accounts?id=eq.' + p.id, { method: 'PATCH', headers: Object.assign({ Prefer: 'return=minimal' }, H), body: JSON.stringify({ status: 'verified', verified_at: new Date().toISOString(), note: 'Confirmed by Exness partner report' }) });
  }
  return { tick };
}
module.exports = { create, signedHeaders, partnerAccounts, collect };
