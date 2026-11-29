'use strict';
// Run:  node relay/concurrency-test.js
// Starts a fake Supabase (PostgREST style) and the REAL relay.js, then drives it like two terminals (MT4 + MT5) at the same time.
const http = require('http'), assert = require('assert'), { spawn } = require('child_process'), path = require('path');
const KEY = 'ABCDEFGHIJKLMNOP1234', UID = 'user-1';
let pass = 0;
const t = async (n, f) => { try { await f(); pass++; console.log('  ok  ' + n); } catch (e) { console.error('  FAIL ' + n + '\n' + (e.stack || e)); process.exitCode = 1; } };

// ---------- fake Supabase ----------
const db = { rows: new Map(), rule: null, down: false, calls: [], delay: 0 };
const fake = http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    const u = new URL(req.url, 'http://x'), body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const out = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    db.calls.push(req.method + ' ' + u.pathname + u.search);
    if (db.delay) await new Promise(r => setTimeout(r, db.delay));
    if (db.down) return out(503, { message: 'db down' });
    if (u.pathname === '/rest/v1/profiles') return out(200, [{ id: UID, disabled: false }]);
    if (u.pathname !== '/rest/v1/mt_accounts') return out(404, {});
    const q = k => (u.searchParams.get(k) || '').replace(/^eq\./, '');
    const violates = (acct, st) => db.rule && db.rule(db.rows, acct, st);
    if (req.method === 'POST') {
      const v = violates(body.acct, body.state);
      if (v) return out(409, { code: '23505', message: v });
      db.rows.set(body.acct, Object.assign(db.rows.get(body.acct) || {}, body)); return out(201, {});
    }
    if (req.method === 'PATCH') {
      const r = db.rows.get(q('acct'));
      if (!r) return out(200, []);
      const v = violates(q('acct'), body.state);
      if (v) return out(409, { code: '23505', message: v });
      Object.assign(r, body);
      const sel = u.searchParams.get('select');
      return out(200, req.headers.prefer.includes('representation') ? [sel ? { acct: r.acct } : r] : []);
    }
    out(200, []);
  });
});

const post = (obj, key) => new Promise(ok => {
  const b = typeof obj === 'string' ? obj : JSON.stringify(obj);
  const r = http.request({ port: 18787, method: 'POST', path: '/api/ingest', headers: { 'Content-Type': 'application/json', 'X-Dabanks-Key': key || KEY } }, res => {
    let s = ''; res.on('data', c => s += c); res.on('end', () => ok({ code: res.statusCode, json: (() => { try { return JSON.parse(s); } catch (e) { return s; } })() }));
  }); r.end(b);
});
const csv = 'Ticket,Account,OpenTime,CloseTime,Instrument,Side\r\n1,1,2026-11-27 10:00:00,,EURUSD,Buy\r\n';
const full = (p, l, extra) => Object.assign({ platform: p, login: l, server: 's', currency: 'USD', csv, candles: '', updated: '2026-11-27 10:00:00' }, extra || {});
const hb = (p, l) => ({ hb: 1, platform: p, login: l });
const st = (p, l, s) => ({ status: 1, platform: p, login: l, state: s });

(async () => {
  await new Promise(r => fake.listen(19999, r));
  const relay = spawn(process.execPath, [path.join(__dirname, 'relay.js')], { env: Object.assign({}, process.env, { PORT: 18787, SUPABASE_URL: 'http://127.0.0.1:19999', SUPABASE_SERVICE_KEY: 'sb_secret_test', RELAY_LOG_OK: '0' }), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; relay.stdout.on('data', d => log += d); relay.stderr.on('data', d => log += d);
  for (let i = 0; i < 50 && !log.includes('listening'); i++) await new Promise(r => setTimeout(r, 100));

  console.log('simultaneous MT4 + MT5');
  await t('first full upload of both terminals at the same moment: both stored, separate rows', async () => {
    const [a, b] = await Promise.all([post(full('MT4', '1111')), post(full('MT5', '2222'))]);
    assert.strictEqual(a.code, 200); assert.strictEqual(b.code, 200);
    assert([...db.rows.keys()].sort().join() === 'MT4-1111,MT5-2222');
  });
  await t('same login number on MT4 and MT5 does not collide (acct = platform-login)', async () => {
    const [a, b] = await Promise.all([post(full('MT4', '5555')), post(full('MT5', '5555'))]);
    assert.strictEqual(a.code, 200); assert.strictEqual(b.code, 200);
    assert(db.rows.has('MT4-5555') && db.rows.has('MT5-5555'));
  });
  await t('200 interleaved heartbeats, full uploads and status pings from both terminals: all 200', async () => {
    const reqs = [];
    for (let i = 0; i < 50; i++) for (const [p, l] of [['MT4', '1111'], ['MT5', '2222']]) {
      reqs.push(post(hb(p, l)), post(full(p, l, { balance: String(i) })), post(st(p, l, i % 2 ? 'updating' : 'closed')), post(hb(p, l)));
    }
    const all = await Promise.all(reqs);
    assert.strictEqual(all.filter(x => x.code !== 200).length, 0);
  });
  await t('one terminal going closed/updating never changes the other terminal\'s row', async () => {
    await post(full('MT4', '1111')); await post(full('MT5', '2222'));
    await post(st('MT4', '1111', 'closed'));
    assert.strictEqual(db.rows.get('MT4-1111').state, 'closed');
    assert.strictEqual(db.rows.get('MT5-2222').state, 'running');
    const b = await post(hb('MT5', '2222')); assert.strictEqual(b.code, 200);
    assert.strictEqual(db.rows.get('MT4-1111').state, 'closed', 'MT5 heartbeat must not touch MT4');
  });
  await t('slow database for one request does not delay the other terminal', async () => {
    db.delay = 400; const t0 = Date.now();
    const [a, b] = await Promise.all([post(hb('MT4', '1111')), post(hb('MT5', '2222'))]);
    db.delay = 0; assert(Date.now() - t0 < 1500, 'requests ran one after another'); assert.strictEqual(a.code + b.code, 400);
  });
  await t('heartbeat asks Supabase for select=acct only (no whole row with trades/candles)', async () => {
    db.calls.length = 0; await post(hb('MT5', '2222'));
    assert(db.calls.some(c => c.startsWith('PATCH') && c.includes('select=acct')), db.calls.join('\n'));
  });

  console.log('the exact HTTP 400 is now explained');
  await t('cut-off / corrupted JSON -> 400 with reason', async () => {
    const r = await post('{"platform":"MT5","login":"2222","csv":"abc'); assert.strictEqual(r.code, 400); assert(/invalid JSON/.test(r.json.reason), JSON.stringify(r.json));
  });
  await t('wrong platform / login -> 400 names the bad field', async () => {
    let r = await post(full('MT6', '1')); assert.strictEqual(r.code, 400); assert(/platform must be/.test(r.json.reason));
    r = await post(hb('MT5', 'abc')); assert.strictEqual(r.code, 400); assert(/login must be/.test(r.json.reason));
    r = await post({ platform: 'MT5', login: '1' }); assert.strictEqual(r.code, 400); assert(/csv/.test(r.json.reason));
  });
  await t('heartbeat for an account never stored -> 404 (sender must send full data)', async () => {
    const r = await post(hb('MT5', '999999')); assert.strictEqual(r.code, 404);
  });
  await t('database refuses (unique/constraint) -> 409 + pg code, not a vague 400', async () => {
    db.rule = (rows, acct) => 'duplicate key value violates unique constraint "demo"';
    const r = await post(full('MT5', '2222')); db.rule = null;
    assert.strictEqual(r.code, 409); assert.strictEqual(r.json.pg_code, '23505'); assert(!('db_message' in r.json));
    assert(/store of MT5-2222/.test(r.json.reason)); assert(/duplicate key/.test(log), 'full DB message must be in the relay log');
  });
  await t('database down -> 424 (not 400, not 5xx "No contact")', async () => {
    db.down = true; const r = await post(full('MT5', '2222')); db.down = false; assert.strictEqual(r.code, 424);
  });

  console.log('what a database-side "one running terminal per user" rule would look like');
  await t('such a rule reproduces YOUR symptom exactly, and the relay now names it (409/23505)', async () => {
    db.rows.clear(); await post(full('MT4', '1111'));
    db.rule = (rows, acct, state) => { for (const [k, r] of rows) if (k !== acct && r.state === 'running' && state === 'running') return 'duplicate key value violates unique constraint "mt_accounts_one_running"'; };
    const a = await post(full('MT4', '1111')), b = await post(full('MT5', '2222')), h = await post(hb('MT5', '2222'));
    assert.strictEqual(a.code, 200); assert.strictEqual(b.code, 409); assert.strictEqual(h.code, 404);
    await post(st('MT4', '1111', 'closed'));
    const b2 = await post(full('MT5', '2222')); assert.strictEqual(b2.code, 200, 'MT5 works once MT4 is closed: same as reported');
    db.rule = null;
  });

  relay.kill(); fake.close(); console.log(pass + ' checks passed');
})();
