'use strict';
// Offline test of the Exness trader connector (no network, no Exness account): `node exness-trader-test.js`
const assert = require('assert');
const crypto = require('crypto');
const XT = require('./exness-trader');
const { toMessage, rowsFromCsv } = require('./bridge');
let n = 0; const ok = m => { n++; console.log('  ok  ' + m); };
const b64uDec = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const der = privateKey.export({ type: 'pkcs8', format: 'der' });
const seed = der.subarray(der.length - 32);

console.log('keys');
assert(XT.parsePrivateKey(pem)); ok('PEM accepted');
assert(XT.parsePrivateKey(pem.replace(/\n/g, '\\n'))); ok('PEM with escaped \\n accepted');
assert(XT.parsePrivateKey(der.toString('base64'))); ok('bare base64 PKCS8 accepted');
assert(XT.parsePrivateKey(seed.toString('base64'))); ok('bare 32-byte seed accepted');
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
assert.throws(() => XT.parsePrivateKey(rsa), /Ed25519/); ok('RSA key refused');
assert.throws(() => XT.parsePrivateKey('not a key'), /could not be read/); ok('garbage refused');
assert.throws(() => XT.parsePrivateKey(''), /empty/); ok('empty refused');

console.log('signing (spec rules)');
const key = XT.parsePrivateKey(pem);
const h = XT.signedHeaders('exnsk-live-example', key, 'get', '/v1/configuration/accounts/123456789/account?a=1&b=2', '', 1773656070123);
const payloadBytes = b64uDec(h['EXN-DATA']), payload = JSON.parse(payloadBytes.toString());
assert(!/[=+/]/.test(h['EXN-DATA'] + h['EXN-SIGN'])); ok('EXN-DATA and EXN-SIGN are base64url without padding');
assert(crypto.verify(null, payloadBytes, publicKey, b64uDec(h['EXN-SIGN']))); ok('EXN-SIGN is a valid Ed25519 signature over the DECODED payload');
assert.strictEqual(payload.body_hash, '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU'); ok('empty-body hash equals the value printed in the Exness spec');
assert.strictEqual(payload.method, 'GET'); assert.strictEqual(payload.idempotency_key, ''); assert.strictEqual(payload.sign_version, 1); assert.strictEqual(payload.timestamp, 1773656070123);
assert.strictEqual(payload.path, '/v1/configuration/accounts/123456789/account?a=1&b=2'); ok('payload carries uppercase method, empty idempotency key, version 1 and the path WITH its query string');
assert.strictEqual(h['EXN-IDEMPOTENCY-KEY'], ''); assert.strictEqual(h['EXN-SIGN-VERSION'], '1'); assert.strictEqual(h['EXN-TIMESTAMP'], '1773656070123'); ok('header values match the payload');

console.log('pull against a mock Exness');
const ACC = '152706877', iso = s => s + ':00+00:00';
const dealsAll = [
  { event_time: iso('2026-11-20T08:00'), deal: { deal_id: '1', position_id: 'P1', type: 'open', direction: 'buy', instrument: 'EURUSD', volume: '1.0', price: '1.0800', create_time: iso('2026-11-20T08:00'), commission: '-3.5' } },
  { event_time: iso('2026-11-20T15:30'), deal: { deal_id: '2', position_id: 'P1', type: 'close', direction: 'sell', instrument: 'EURUSD', volume: '1.0', price: '1.0850', profit: { amount: '50.00', currency: 'USD' }, create_time: iso('2026-11-20T15:30'), commission: '0' } },
  { event_time: iso('2026-11-20T23:00'), deal: { deal_id: '3', position_id: 'P1', type: 'swap_fee', profit: { amount: '-1.20', currency: 'USD' }, create_time: iso('2026-11-20T23:00') } },
  { event_time: iso('2026-11-21T09:00'), deal: { deal_id: '4', position_id: 'P2', type: 'open', direction: 'sell', instrument: 'XAUUSD', volume: '0.2', price: '2000.0', create_time: iso('2026-11-21T09:00'), commission: '0' } },
  { event_time: iso('2026-11-21T10:00'), deal: { deal_id: '5', position_id: 'P2', type: 'close', direction: 'buy', instrument: 'XAUUSD', volume: '0.1', price: '1990.0', profit: { amount: '100', currency: 'USD' }, create_time: iso('2026-11-21T10:00') } },
  { event_time: iso('2026-11-21T11:00'), deal: { deal_id: '6', position_id: 'P2', type: 'close', direction: 'buy', instrument: 'XAUUSD', volume: '0.1', price: '2010.0', profit: { amount: '-100', currency: 'USD' }, create_time: iso('2026-11-21T11:00') } },
  { event_time: iso('2026-11-21T12:00'), deal: { deal_id: '7', position_id: 'P3', type: 'close', direction: 'sell', instrument: 'GBPUSD', volume: '1', price: '1.3', profit: { amount: '5', currency: 'USD' }, create_time: iso('2026-11-21T12:00') } }, // open deal outside window
  { event_time: iso('2026-11-22T09:00'), deal: { deal_id: '8', position_id: 'P4', type: 'open', direction: 'buy', instrument: 'USDJPY', volume: '1', price: '150', create_time: iso('2026-11-22T09:00') } },
  { event_time: iso('2026-11-22T10:00'), deal: { deal_id: '9', type: 'balance', profit: { amount: '1000', currency: 'USD' }, create_time: iso('2026-11-22T10:00') } }
];
const ordersAll = [
  { event_time: iso('2026-11-20T08:00'), order: { order_id: 'o1', position_id: 'P1', order_type: 'sltp', state: 'filled', stop_loss_price: '1.0750', take_profit_price: '1.0900', create_time: iso('2026-11-20T08:00') } }
];
const calls = []; let pagedOnce = false;
const mock = (opts = {}) => async (url, init) => {
  const u = new URL(url), path = u.pathname + u.search; calls.push({ method: init.method, path, headers: init.headers });
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  if (opts.status) return json(opts.status, { error: { code: 'AUTH_INVALID_SIGNATURE' } });
  const p = u.pathname;
  if (p.endsWith('/account')) return json(200, { account_id: ACC, create_date: iso('2024-01-01T00:00'), settings: { currency: 'USD', leverage: '500' } });
  if (p.endsWith('/limits')) return json(200, { limits: { rest: { methods: [{ api_operation_id: 'getDealsHistory', http_method: 'GET', path: '/x', rate_limit: { limit: 5, window_seconds: 1 }, limits: { history_range_days: 30, history_age_days: 60 } }] }, websocket: {} } });
  if (p.endsWith('/snapshot')) return json(200, { orders: [{ order_id: 'o9', position_id: 'P4', order_type: 'sltp', state: 'placed', stop_loss_price: '149.5', take_profit_price: '151', create_time: iso('2026-11-22T09:00') }],
    positions: [{ position_id: 'P4', direction: 'buy', instrument: 'USDJPY', initial_volume: '1', volume: '1', open_price: '150', state: 'open', create_time: iso('2026-11-22T09:00'), commission: '-1', swap: '0' }], account_state: { balance: '11000.00', equity: '11010.50', used_margin: '300' } });
  if (p.endsWith('/deals') || p.endsWith('/orders')) {
    const src = p.endsWith('/deals') ? dealsAll : ordersAll;
    if (u.searchParams.has('cursor')) { assert(!u.searchParams.has('from') && !u.searchParams.has('to'), 'cursor must not be combined with filters'); return json(200, { items: src.slice(3), has_more: false }); }
    if (p.endsWith('/deals') && !pagedOnce) { pagedOnce = true; return json(200, { items: src.slice(0, 3), has_more: true, next_cursor: 'CUR1' }); }
    return json(200, { items: p.endsWith('/deals') ? [] : src, has_more: false });
  }
  return json(404, {});
};

(async () => {
  const creds = { apiKey: 'exnsk-live-example', key, account: ACC };
  // first page of deals comes with a cursor, second call follows it; the remaining deals are served by the mock on later windows
  const p = await XT.pull(creds, mock());
  assert(calls.every(c => c.method === 'GET')); ok('every request is a GET (read-only)');
  assert(calls.every(c => c.headers['EXN-SIGN'] && c.headers['EXN-DATA'] && c.headers['EXN-API-KEY'] === 'exnsk-live-example')); ok('every request is signed');
  assert(calls.some(c => /cursor=CUR1&limit=200$/.test(c.path))); ok('cursor pagination followed with only `limit` beside it');
  const hist = calls.filter(c => /\/history\/.*\/deals\?from=/.test(c.path));
  const f = new URL('http://x' + hist[0].path).searchParams; assert((Date.parse(f.get('to')) - Date.parse(f.get('from'))) <= 30 * 86400000); ok('history windows respect history_range_days from /limits');
  assert((Date.now() - Date.parse(f.get('from'))) <= 60 * 86400000); ok('first window starts within history_age_days');
  assert.strictEqual(p.platform, 'EXNESS'); assert.strictEqual(p.login, ACC); assert.strictEqual(p.balance, '11000.00'); assert.strictEqual(p.equity, '11010.50'); assert.strictEqual(p.currency, 'USD'); ok('account fields: balance, equity, currency');
  const m = toMessage(p); assert.strictEqual(m.acct, 'EXNESS-' + ACC); ok('payload is accepted by the relay validator (EXNESS-<login>)');
  const rows = m.rows;

  const rows2 = rows, by = id => rows2.find(r => r.Ticket === id);
  const t1 = by('P1');
  assert(t1 && t1.Status === 'closed' && t1.Side === 'Buy' && t1.Instrument === 'EURUSD' && t1.Entry === '1.08' && t1.Exit === '1.085' && t1.Size === '1'); ok('P1: open+close deals paired into one closed Buy trade');
  assert.strictEqual(t1.PnL, '50.00'); assert.strictEqual(t1.Fees, '-4.70'); ok('P1: PnL = close profit; Fees = commission + swap (-3.5 - 1.2)');
  assert.strictEqual(t1.StopLoss, '1.0750'); assert.strictEqual(t1.TakeProfit, '1.0900'); ok('P1: SL/TP taken from the order history');
  assert.strictEqual(t1.OpenTime, '2026-11-20 08:00:00'); assert.strictEqual(t1.CloseTime, '2026-11-20 15:30:00'); assert.strictEqual(t1.Session, 'London'); ok('P1: times in UTC, session derived from open time');
  const t2 = by('P2');
  assert(t2 && t2.Side === 'Sell' && t2.Size === '0.2' && t2.Exit === '2000' && t2.PnL === '0.00'); ok('P2: two partial closes combine (volume-weighted exit, summed PnL, side from the open deal)');
  assert(!by('P3')); ok('P3: close deal whose open deal is outside history is skipped, not guessed');
  const t4 = by('P4');
  assert(t4 && t4.Status === 'open' && t4.Side === 'Buy' && t4.StopLoss === '149.5' && t4.TakeProfit === '151' && t4.CloseTime === ''); ok('P4: open position from the snapshot, with SL/TP from its sltp order');
  assert(!rows2.some(r => r.Ticket === '9' || r.Instrument === '')); ok('balance deposits are not trades');
  assert.strictEqual(p._skipped, 1); ok('skipped (open outside window) is counted');

  await assert.rejects(() => XT.pull(creds, mock({ status: 401 })), /refused the API key \(HTTP 401, AUTH_INVALID_SIGNATURE\)/); ok('401 gives a plain "refused the API key" message with the Exness error code');
  await assert.rejects(() => XT.pull({ ...creds, account: '999999' }, mock({ status: 404 })), /does not know this account/); ok('404 gives a plain "unknown account" message');

  const enc = XT.pack('exnsk-live-example', pem.trim()), back = XT.unpack(enc, ACC);
  assert.strictEqual(back.apiKey, 'exnsk-live-example'); assert.strictEqual(back.account, ACC); assert(back.key.asymmetricKeyType === 'ed25519'); ok('pack/unpack round trip for the encrypted store');
  assert(XT.validApiKey('exnsk-live-example') && !XT.validApiKey('a b') && XT.validAccount('152706877') && !XT.validAccount('12ab')); ok('input validators');
  console.log(n + ' checks passed');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
