'use strict';
// Offline self-test of the portfolio logic (no Supabase, no network): `node selftest.js`
const assert = require('assert');
const crypto = require('crypto');
const P = require('./portfolio');

const iso = ms => new Date(ms).toISOString();
const T0 = Date.parse('2026-11-26T10:00:00Z');
const ADMIN = 'a0000000-0000-0000-0000-000000000001', M1 = 'm1000000-0000-0000-0000-000000000001', M2 = 'm2000000-0000-0000-0000-000000000002', C1 = 'c1000000-0000-0000-0000-000000000001';

function memDb() {
  const d = { members: [], positions: [], signals: [], orders: [], settings: [], access: [], receivers: [], payments: [], cfg: { signal_ttl: 120, require_demo: true, demo_min_trades: 2 }, oid: 0, pid: 0, ext: [], prefs: [] };
  const k = r => r.member_id + '|' + r.acct + '|' + r.ticket;
  return Object.assign(d, {
    teamMembers: async () => d.members.map(x => ({ ...x })),
    teamPositions: async ({ member, acct }) => d.positions.filter(p => p.member_id === member && p.acct === acct).map(x => ({ ...x })),
    allTeamPositions: async () => d.positions.map(x => ({ ...x })),
    insertPositions: async rows => { const keys = Object.keys(rows[0]); rows.forEach(r => assert.deepStrictEqual(Object.keys(r).sort(), keys.sort(), 'bulk rows must have identical keys')); rows.forEach(r => { if (!d.positions.some(p => k(p) === k(r))) d.positions.push({ ...r }); }); },
    updatePositions: async rows => { const keys = Object.keys(rows[0]); rows.forEach(r => assert.deepStrictEqual(Object.keys(r).sort(), keys.sort())); rows.forEach(r => { const p = d.positions.find(x => k(x) === k(r)); if (p) Object.assign(p, r); else d.positions.push({ ...r }); }); },
    insertSignals: async rows => rows.forEach(r => d.signals.push({ id: d.signals.length + 1, ...r })),
    copyState: async uid => ({ profile: { disabled: false, role: 'user' }, access: d.access.find(a => a.user_id === uid) || null, settings: d.settings.find(s => s.user_id === uid) || null, cfg: d.cfg,
      orders: d.orders.filter(o => o.user_id === uid).map(x => ({ ...x })), members: d.members.map(x => ({ ...x })) }),
    insertOrders: async rows => { const made = []; for (const r of rows) { if (d.orders.some(o => o.user_id === r.user_id && o.member_id === r.member_id && o.src_acct === r.src_acct && o.src_ticket === r.src_ticket)) continue; const o = { id: ++d.oid, client_ticket: null, ...r }; d.orders.push(o); made.push({ ...o }); } return made; },
    patchOrder: async (id, p) => Object.assign(d.orders.find(o => o.id === id), p),
    patchSettings: async (uid, p) => Object.assign(d.settings.find(s => s.user_id === uid), p),
    upsertReceiver: async r => { const i = d.receivers.findIndex(x => x.user_id === r.user_id && x.acct === r.acct); if (i < 0) d.receivers.push(r); else d.receivers[i] = r; },
    portfolioCfg: async () => d.cfg,
    insertPayment: async r => d.payments.push({ id: ++d.pid, ...r }),
    paymentByRef: async (pv, ref) => d.payments.find(p => p.provider === pv && p.reference === ref) || null,
    settlePayment: async ref => { const p = d.payments.find(x => x.reference === ref && x.status === 'pending'); if (!p) return null; p.status = 'paid'; return { ...p }; },
    extendAccess: async (uid, days, m) => d.ext.push({ uid, days, m }),
    modulePrefs: async uid => { const r = d.prefs.find(x => x.user_id === uid); return r ? { ...r } : null; },
    patchPrefs: async (uid, p) => { const r = d.prefs.find(x => x.user_id === uid); if (r) Object.assign(r, p); },
    pruneSignals: async () => {}
  });
}
const feed = (pos, cl) => ({ platform: 'MT5', login: '111', currency: 'USD', pos, cl: cl || [] });
const bp = (o) => Object.assign({ k: '1001', s: 'XAUUSD', d: 'Buy', l: 0.5, e: 2650.1, sl: 2640, tp: 2670, c: 2651, f: 25, o: Math.floor(T0 / 1000) }, o);
let pass = 0;
const t = async (name, fn) => { try { await fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.error('FAIL  ' + name + '\n', e); process.exitCode = 1; } };

(async () => {
  console.log('team feed');
  const db = memDb(), E = P.newEngine(db, {});
  db.members.push({ user_id: M1, display_name: 'Alice', enabled: true, visible: true, copy_allowed: true }, { user_id: M2, display_name: 'Bob', enabled: true, visible: true, copy_allowed: true });
  let now = T0;

  await t('first snapshot is a baseline: recorded, silent, marked old', async () => {
    await P.teamPush(E, M1, feed([bp()]), now);
    assert.strictEqual(db.positions.length, 1); assert.strictEqual(db.signals.length, 0);
    assert(Date.parse(db.positions[0].seen_at) < now - 3600e3, 'baseline must look old so it is never copied');
  });
  await t('a new trade creates a position and an open signal', async () => {
    now += 5000; await P.teamPush(E, M1, feed([bp(), bp({ k: '1002', s: 'EURUSD', d: 'Sell', l: 0.2, e: 1.0850, sl: 1.09, tp: 1.07, c: 1.085, f: 0, o: Math.floor(now / 1000) })]), now);
    assert.strictEqual(db.positions.length, 2);
    const s = db.signals.filter(x => x.event === 'open'); assert.strictEqual(s.length, 1); assert.strictEqual(s[0].symbol, 'EURUSD'); assert.strictEqual(s[0].side, 'Sell');
    assert.strictEqual(db.positions[1].seen_at, iso(now));
  });
  await t('floating P/L updates are throttled but stored', async () => {
    const two = f => feed([bp({ f }), bp({ k: '1002', s: 'EURUSD', d: 'Sell', l: 0.2, e: 1.0850, sl: 1.09, tp: 1.07, c: 1.085, f: 0 })]);
    now += 1000; await P.teamPush(E, M1, two(28), now);                       // > 3 s since the last write of this position: stored
    assert.strictEqual(db.positions[0].floating, 28);
    now += 1000; await P.teamPush(E, M1, two(30), now);
    assert.strictEqual(db.positions[0].floating, 28, 'within 3 s: not rewritten');
    now += 3000; await P.teamPush(E, M1, two(31), now);
    assert.strictEqual(db.positions[0].floating, 31);
  });
  await t('changing stop loss creates a modify signal immediately', async () => {
    now += 500; await P.teamPush(E, M1, feed([bp({ f: 31, sl: 2645 }), bp({ k: '1002', s: 'EURUSD', d: 'Sell', l: 0.2, e: 1.0850, sl: 1.09, tp: 1.07, c: 1.085, f: 0 })]), now);
    assert(db.signals.some(x => x.event === 'modify' && x.ticket === '1001')); assert.strictEqual(db.positions[0].sl, 2645);
  });
  await t('closing a trade stores exit/pnl and a close signal; a stale snapshot cannot reopen it', async () => {
    now += 2000; await P.teamPush(E, M1, feed([bp({ k: '1002', s: 'EURUSD', d: 'Sell', l: 0.2, e: 1.0850, sl: 1.09, tp: 1.07, c: 1.085, f: 0 })], [{ k: '1001', s: 'XAUUSD', d: 'Buy', l: 0.5, e: 2650.1, x: 2660, p: 48.5, ct: Math.floor(now / 1000) }]), now);
    const p = db.positions.find(x => x.ticket === '1001'); assert.strictEqual(p.status, 'closed'); assert.strictEqual(p.pnl, 48.5); assert.strictEqual(p.exit_price, 2660);
    assert(db.signals.some(x => x.event === 'close' && x.pnl === 48.5));
    const n0 = db.positions.length; await P.teamPush(E, M1, feed([bp(), bp({ k: '1002', s: 'EURUSD', d: 'Sell', l: 0.2, e: 1.0850, sl: 1.09, tp: 1.07, c: 1.085, f: 0 })]), now + 100);
    assert.strictEqual(db.positions.find(x => x.ticket === '1001').status, 'closed'); assert.strictEqual(db.positions.length, n0);
  });
  await t('a trade that disappears without history is closed after 3 snapshots', async () => {
    for (let i = 0; i < 3; i++) { now += 2000; await P.teamPush(E, M1, feed([]), now); }
    assert.strictEqual(db.positions.find(x => x.ticket === '1002').status, 'closed');
  });
  await t('non-team users are refused', async () => { await assert.rejects(() => P.teamPush(E, C1, feed([]), now), /not a team member/); });
  await t('relay restart: book reloads from the database without duplicating', async () => {
    const E2 = P.newEngine(db, {}); const before = db.positions.length; now += 1000;
    await P.teamPush(E2, M1, feed([]), now); assert.strictEqual(db.positions.length, before);
  });
  await t('slow ingest path: broker time offset is learned from the agent', async () => {
    assert.strictEqual(P.brokerOffsetMs('2026-11-26 12:00:30', T0), 2 * 3600e3);
    assert.strictEqual(P.brokerOffsetMs('2026-11-20 12:00:30', T0), null);
    const csv = 'Ticket,Account,OpenTime,CloseTime,Instrument,Side,Entry,Exit,Size,StopLoss,TakeProfit,Fees,Session,Status,PnL,Comment,Floating,Current\r\n2001,5,2026-11-26 12:00:00,,GBPUSD,Buy,1.3,,0.1,1.29,1.32,,London,open,,x,3.5,1.301\r\n';
    const db2 = memDb(); db2.members.push({ user_id: M2, display_name: 'Bob', enabled: true, visible: true, copy_allowed: true }); const E3 = P.newEngine(db2, {});
    const body = { platform: 'MT4', login: '222', server: 's', currency: 'USD', updated: '2026-11-26 12:00:02', csv, candles: '' };
    await P.onIngest(E3, M2, body, T0 + 2000); assert.strictEqual(db2.positions.length, 1);
    assert.strictEqual(db2.positions[0].opened_at, '2026-11-26T10:00:00.000Z');
    const body2 = { ...body, csv: csv + '2002,5,2026-11-26 12:00:05,,USDJPY,Sell,150,,0.1,,,,London,open,,x,0,150\r\n', updated: '2026-11-26 12:00:07' };
    await P.onIngest(E3, M2, body2, T0 + 7000); assert.strictEqual(db2.signals.filter(s => s.event === 'open').length, 1);
    E3.feedAt.set(M2 + '|MT4-222', T0 + 7500); const n0 = db2.positions.length;
    await P.onIngest(E3, M2, { ...body2, csv }, T0 + 9000); assert.strictEqual(db2.positions.length, n0, 'ignored while fast feed is alive');
  });

  console.log('copy engine');
  const mk = () => {
    const db = memDb(), E = P.newEngine(db, {});
    db.members.push({ user_id: M1, display_name: 'Alice', enabled: true, visible: true, copy_allowed: true }, { user_id: M2, display_name: 'Bob', enabled: true, visible: true, copy_allowed: true });
    db.access.push({ user_id: C1, mode: 'paid', view_enabled: true, copy_enabled: true, revoked: false, expires_at: null, on_expiry: 'follow_exit', member_ids: [], can_select: false, cap_max_lot: null, cap_max_positions: null });
    db.settings.push({ user_id: C1, enabled: true, enabled_at: iso(T0 - 1000), risk_ack_at: iso(T0 - 1000), target_acct: null, selected_members: [], lot_mode: 'multiplier', lot_value: 1, risk_pct: 1, max_lot: 1, max_positions: 2, sync_sltp: true, slippage_pts: 30, symbol_suffix: '', live_unlocked: false, demo_done: 0 });
    return { db, E };
  };
  const poll = (E, o, now, extra) => P.copyPoll(E, C1, Object.assign({ platform: 'MT5', login: '999', mode: 'demo', held: [], results: [] }, extra || {}), now);
  const live = (E, T) => P.teamPush(E, M1, feed([bp({ o: Math.floor(T / 1000) })]), T);

  await t('a new team trade becomes exactly one open command; repeated polls never duplicate it', async () => {
    const { db, E } = mk(); let n = T0; await P.teamPush(E, M1, feed([]), n);              // baseline (empty)
    n += 5000; await live(E, n);
    n += 1000; const r1 = await poll(E, 0, n); assert.strictEqual(r1.status, 'active'); assert.strictEqual(r1.cmds.length, 1);
    assert.deepStrictEqual([r1.cmds[0].op, r1.cmds[0].symbol, r1.cmds[0].side, r1.cmds[0].sl, r1.cmds[0].tp], ['open', 'XAUUSD', 'Buy', 2640, 2670]);
    assert.strictEqual(db.settings[0].target_acct, 'MT5-999', 'first receiver links itself');
    n += 1000; const r2 = await poll(E, 0, n); assert.strictEqual(r2.cmds.length, 0, 'not resent within 4 s');
    n += 4000; const r3 = await poll(E, 0, n); assert.strictEqual(r3.cmds.length, 1, 'resent when no result arrived'); assert.strictEqual(db.orders.length, 1);
    n += 1000; const r4 = await poll(E, 0, n, { results: [{ oid: r1.cmds[0].oid, st: 'filled', ticket: 777, lots: 0.5, price: 2650.3, sl: 2640, tp: 2670 }], held: [{ oid: r1.cmds[0].oid, ticket: 777, lots: 0.5 }] });
    assert.strictEqual(db.orders[0].status, 'filled'); assert.strictEqual(r4.cmds.length, 0); assert.deepStrictEqual(r4.track, [{ oid: 1, ticket: '777' }]);
    n += 1000; await P.teamPush(E, M1, feed([bp({ sl: 2650, o: Math.floor((T0 + 5000) / 1000) })]), n);
    n += 1000; const r5 = await poll(E, 0, n, { held: [{ oid: 1, ticket: 777 }] }); assert.deepStrictEqual(r5.cmds.map(c => [c.op, c.ticket, c.sl]), [['modify', '777', 2650]]);
    n += 1000; await poll(E, 0, n, { held: [{ oid: 1, ticket: 777 }], results: [{ oid: 1, st: 'modified', sl: 2650, tp: 2670 }] });
    n += 1000; const r6 = await poll(E, 0, n, { held: [{ oid: 1, ticket: 777 }] }); assert.strictEqual(r6.cmds.length, 0, 'in sync');
    n += 1000; await P.teamPush(E, M1, feed([], [{ k: '1001', s: 'XAUUSD', d: 'Buy', l: 0.5, e: 2650.1, x: 2660, p: 48, ct: Math.floor(n / 1000) }]), n);
    n += 1000; const r7 = await poll(E, 0, n, { held: [{ oid: 1, ticket: 777 }] }); assert.deepStrictEqual(r7.cmds.map(c => [c.op, c.ticket]), [['close', '777']]);
    n += 1000; await poll(E, 0, n, { results: [{ oid: 1, st: 'closed', price: 2659.5, pnl: 47 }] });
    assert.strictEqual(db.orders[0].status, 'closed'); assert.strictEqual(db.orders[0].pnl, 47); assert.strictEqual(db.settings[0].demo_done, 1);
  });
  await t('live accounts stay locked until enough demo cycles are done', async () => {
    const { db, E } = mk(); let n = T0; await P.teamPush(E, M1, feed([]), n); n += 5000; await live(E, n);
    n += 1000; const r = await poll(E, 0, n, { mode: 'live' }); assert.strictEqual(r.status, 'halted'); assert(/demo/i.test(r.reason)); assert.strictEqual(r.cmds.length, 0);
    db.settings[0].live_unlocked = true; n += 1000; assert.strictEqual((await poll(E, 0, n, { mode: 'live' })).status, 'active');
  });
  await t('demo_min_trades completed demo cycles unlock live automatically', async () => {
    const { db, E } = mk(); db.settings[0].demo_done = 1; db.settings[0].max_positions = 5;
    db.orders.push({ id: 50, user_id: C1, member_id: M1, src_acct: 'MT5-111', src_ticket: '9', acct: 'MT5-999', acct_mode: 'demo', symbol: 'EURUSD', side: 'Buy', status: 'filled', client_ticket: '5', attempts: 1, created_at: iso(T0), updated_at: iso(T0) }); db.oid = 50;
    await poll(E, 0, T0 + 1000, { held: [{ oid: 50, ticket: 5 }], results: [{ oid: 50, st: 'closed', price: 1, pnl: 2 }] });
    assert.strictEqual(db.settings[0].demo_done, 2); assert.strictEqual(db.settings[0].live_unlocked, true);
  });
  await t('gates: no switch, no risk ack, paused, suspended, revoked, expired, wrong account', async () => {
    const cases = [['switch off', (db) => { db.settings[0].enabled = false; }, /switched off/], ['no ack', (db) => { db.settings[0].risk_ack_at = null; }, /risk/i],
      ['paused', (db) => { db.cfg.copy_global = false; }, /paused/], ['suspended', (db) => { db.access[0].copy_enabled = false; }, /suspended/],
      ['revoked', (db) => { db.access[0].revoked = true; }, /revoked/], ['expired', (db) => { db.access[0].expires_at = iso(T0 - 1000); }, /expired/],
      ['other account', (db) => { db.settings[0].target_acct = 'MT5-1'; }, /not the copy account/]];
    for (const [name, f, re] of cases) {
      const { db, E } = mk(); f(db); let n = T0; await P.teamPush(E, M1, feed([]), n); n += 5000; await live(E, n); n += 1000;
      const r = await poll(E, 0, n); assert.strictEqual(r.status, 'halted', name); assert(re.test(r.reason), name + ': ' + r.reason); assert.strictEqual(r.cmds.length, 0, name); assert.strictEqual(db.orders.length, 0, name);
    }
  });
  await t('trades opened before copying was switched on, or too long ago, are never copied', async () => {
    const { db, E } = mk(); db.settings[0].enabled_at = iso(T0 + 10000); let n = T0; await P.teamPush(E, M1, feed([]), n); n += 5000; await live(E, n); n += 1000;
    assert.strictEqual((await poll(E, 0, n)).cmds.length, 0, 'opened before enabled_at');
    const { db: d2, E: E2 } = mk(); let m = T0; await P.teamPush(E2, M1, feed([]), m); m += 5000; await live(E2, m); m += 200000;
    assert.strictEqual((await poll(E2, 0, m)).cmds.length, 0, 'older than the signal TTL'); assert.strictEqual(d2.orders.length, 0);
  });
  await t('max simultaneous positions is enforced and logged', async () => {
    const { db, E } = mk(); let n = T0; await P.teamPush(E, M1, feed([]), n); n += 3000;
    await P.teamPush(E, M1, feed([bp({ k: '1', o: Math.floor(n / 1000) }), bp({ k: '2', o: Math.floor(n / 1000) }), bp({ k: '3', o: Math.floor(n / 1000) })]), n); n += 1000;
    const r = await poll(E, 0, n); assert.strictEqual(r.cmds.length, 2); assert.strictEqual(db.orders.filter(o => o.status === 'skipped').length, 1); assert(/Maximum/.test(db.orders.find(o => o.status === 'skipped').error));
  });
  await t('admin cap and member authorisation narrow what is copied', async () => {
    const { db, E } = mk(); db.access[0].member_ids = [M2]; db.access[0].cap_max_lot = 0.1; let n = T0; await P.teamPush(E, M1, feed([]), n); n += 5000; await live(E, n); n += 1000;
    const r = await poll(E, 0, n); assert.strictEqual(r.cmds.length, 0, 'Alice is not authorised for this client'); assert.strictEqual(r.cfg.max_lot, 0.1);
  });
  await t('disabled / hidden / copy-forbidden members are not copied', async () => {
    for (const f of [m => { m.enabled = false; }, m => { m.visible = false; }, m => { m.copy_allowed = false; }]) {
      const { db, E } = mk(); f(db.members[0]); let n = T0; await P.teamPush(E, M1, feed([]), n); n += 5000; await live(E, n); n += 1000;
      assert.strictEqual((await poll(E, 0, n)).cmds.length, 0);
    }
  });
  await t('client picks members when the admin allows it', async () => {
    const { db, E } = mk(); db.access[0].can_select = true; db.settings[0].selected_members = [M2]; let n = T0; await P.teamPush(E, M1, feed([]), n); n += 5000; await live(E, n); n += 1000;
    assert.strictEqual((await poll(E, 0, n)).cmds.length, 0); db.access[0].can_select = false; n += 1000; assert.strictEqual((await poll(E, 0, n)).cmds.length, 1, 'selection ignored when not permitted');
  });
  const withOpenCopy = async (policy) => {
    const { db, E } = mk(); db.access[0].on_expiry = policy; let n = T0; await P.teamPush(E, M1, feed([]), n); n += 5000; await live(E, n); n += 1000;
    const r = await poll(E, 0, n); n += 1000; await poll(E, 0, n, { results: [{ oid: r.cmds[0].oid, st: 'filled', ticket: 5, lots: 0.5, price: 2650, sl: 2640, tp: 2670 }], held: [{ oid: r.cmds[0].oid, ticket: 5 }] });
    db.access[0].expires_at = iso(n - 1000); return { db, E, n };
  };
  await t('expiry policy close_all: no new trades, existing copies are closed', async () => {
    const { db, E, n } = await withOpenCopy('close_all'); await P.teamPush(E, M1, feed([bp({ o: Math.floor(n / 1000) }), bp({ k: '1003', o: Math.floor(n / 1000) })]), n + 500);
    const r = await poll(E, 0, n + 2000, { held: [{ oid: 1, ticket: 5 }] }); assert.strictEqual(r.status, 'halted'); assert.deepStrictEqual(r.cmds.map(c => c.op), ['close']); assert.strictEqual(db.orders.length, 1);
  });
  await t('expiry policy follow_exit: no new trades, but SL/TP and exits keep syncing', async () => {
    const { db, E, n } = await withOpenCopy('follow_exit'); await P.teamPush(E, M1, feed([bp({ sl: 2655, o: Math.floor((T0 + 5000) / 1000) })]), n + 500);
    const r = await poll(E, 0, n + 2000, { held: [{ oid: 1, ticket: 5 }] }); assert.strictEqual(r.status, 'halted'); assert.deepStrictEqual(r.cmds.map(c => [c.op, c.sl]), [['modify', 2655]]);
  });
  await t('expiry policy leave: copied trades are left alone', async () => {
    const { E, n } = await withOpenCopy('leave'); await P.teamPush(E, M1, feed([], [{ k: '1001', s: 'XAUUSD', d: 'Buy', l: 0.5, e: 2650.1, x: 2660, p: 48, ct: Math.floor(n / 1000) }]), n + 500);
    const r = await poll(E, 0, n + 2000, { held: [{ oid: 1, ticket: 5 }] }); assert.strictEqual(r.cmds.length, 1, 'a closed source still closes (positions the team has exited are not left dangling)');
  });
  await t('a position missing from the receiver for 3 polls is marked closed', async () => {
    const { db, E, n } = await withOpenCopy('follow_exit'); db.access[0].expires_at = null;
    for (let i = 0; i < 3; i++) await poll(E, 0, n + 2000 * (i + 1), { held: [] }); assert.strictEqual(db.orders[0].status, 'closed');
  });
  await t('failed execution is recorded; retryable failure goes back to pending', async () => {
    const { db, E } = mk(); let n = T0; await P.teamPush(E, M1, feed([]), n); n += 5000; await live(E, n); n += 1000;
    const r = await poll(E, 0, n); n += 1000; await poll(E, 0, n, { results: [{ oid: r.cmds[0].oid, st: 'failed', retry: 1, err: 'requote' }] }); assert.strictEqual(db.orders[0].status, 'sent', 'pending then immediately re-sent');
    n += 1000; await poll(E, 0, n, { results: [{ oid: 1, st: 'failed', err: 'not enough money' }] }); assert.strictEqual(db.orders[0].status, 'failed'); assert(/money/.test(db.orders[0].error));
  });


  console.log('master EA module switches');
  {
    const db = memDb(), E = P.newEngine(db, {}), now = T0, mc = u => P.masterConfig(E, u, now);
    db.members.push({ user_id: M1, display_name: 'Alice', enabled: true, visible: true, copy_allowed: true });
    const grant = (u, o) => { db.access = db.access.filter(a => a.user_id !== u); db.access.push(Object.assign({ user_id: u, view_enabled: true, copy_enabled: true, revoked: false, expires_at: null }, o || {})); };

    await t('a user who is neither team member nor copy client gets only the journal agent', async () => {
      const r = await mc(C1); assert.deepStrictEqual([r.agent, r.feed, r.receiver, r.feed_allowed, r.receiver_allowed], [true, false, false, false, false]);
    });
    await t('a switch that was never turned on stays off even when the right exists', async () => {
      const r = await mc(M1); assert.strictEqual(r.feed_allowed, true); assert.strictEqual(r.feed, false);
    });
    await t('team member turns the feed on: it runs; removed/disabled from the team: it stops AND the switch resets', async () => {
      db.prefs.push({ user_id: M1, feed_on: true, receiver_on: false });
      assert.strictEqual((await mc(M1)).feed, true);
      db.members[0].enabled = false;
      const r = await mc(M1); assert.strictEqual(r.feed, false); assert.strictEqual(db.prefs[0].feed_on, false, 'reset so a later re-enable does not silently restart it');
      db.members[0].enabled = true; assert.strictEqual((await mc(M1)).feed, false, 'stays off after the right returns');
    });
    await t('a user with a stale feed switch but no team membership never gets the feed', async () => {
      db.prefs.push({ user_id: C1, feed_on: true, receiver_on: false });
      const r = await mc(C1); assert.strictEqual(r.feed, false); assert.strictEqual(db.prefs.find(x => x.user_id === C1).feed_on, false);
    });
    await t('copy client: receiver follows the switch while the grant is valid', async () => {
      grant(C1); db.prefs.find(x => x.user_id === C1).receiver_on = true;
      const r = await mc(C1); assert.strictEqual(r.receiver, true); assert.strictEqual(r.receiver_allowed, true);
    });
    await t('admin pause stops the receiver but keeps the switch (the pause is temporary)', async () => {
      db.cfg.copy_global = false; const r = await mc(C1); assert.strictEqual(r.receiver, false); assert.strictEqual(r.paused, true); assert.strictEqual(db.prefs.find(x => x.user_id === C1).receiver_on, true);
      delete db.cfg.copy_global; assert.strictEqual((await mc(C1)).receiver, true);
    });
    await t('revoked, expired or not-copy-enabled grants switch the receiver off and reset it', async () => {
      for (const o of [{ revoked: true }, { expires_at: iso(T0 - 1000) }, { copy_enabled: false }]) {
        grant(C1, o); db.prefs.find(x => x.user_id === C1).receiver_on = true;
        const r = await mc(C1); assert.strictEqual(r.receiver, false, JSON.stringify(o)); assert.strictEqual(r.receiver_allowed, false); assert.strictEqual(db.prefs.find(x => x.user_id === C1).receiver_on, false, 'reset');
      }
    });
    await t('Master-flagged polls and pushes are refused while their switch is off; unflagged legacy EAs are unaffected', async () => {
      grant(C1); db.prefs.find(x => x.user_id === C1).receiver_on = false;
      const body = { platform: 'MT5', login: '555', mode: 'demo', held: [], results: [] };
      const off = await P.copyPoll(E, C1, Object.assign({ m: 1 }, body), T0 + 60000); assert.strictEqual(off.status, 'halted'); assert.deepStrictEqual(off.cmds, []); assert(/switched off/.test(off.reason));
      const legacy = await P.copyPoll(E, C1, body, T0 + 120000); assert(/Auto-copy|switched off in your dashboard|not|selected/i.test(legacy.reason) || legacy.status === 'halted'); assert(!/Master EA/.test(legacy.reason));
      db.prefs.find(x => x.user_id === M1).feed_on = false;
      await assert.rejects(() => P.teamPush(E, M1, Object.assign({ m: 1 }, feed([bp()])), T0 + 180000), e => e.code === 403 && /switched off/.test(e.message));
      await P.teamPush(E, M1, feed([bp()]), T0 + 181000);   // legacy TeamFeed (no m flag) still works
    });
  }

  console.log('payments');
  await t('paystack webhook: signature checked, access extended exactly once', async () => {
    const db = memDb(), E = P.newEngine(db, {}); process.env.PAYSTACK_SECRET = 'sk_test_x';
    db.payments.push({ id: 1, user_id: C1, provider: 'paystack', reference: 'ref1', amount: 20, currency: 'USD', days: 30, status: 'pending' });
    const raw = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'ref1', amount: 2000, currency: 'USD' } }));
    assert(P.paystackSigOk(raw, crypto.createHmac('sha512', 'sk_test_x').update(raw).digest('hex'))); assert(!P.paystackSigOk(raw, 'deadbeef'));
    assert.deepStrictEqual(await P.markPaid(E, 'ref1', { amount: 1999, currency: 'USD' }), { ok: false, why: 'amount mismatch' });
    assert.strictEqual((await P.markPaid(E, 'ref1', { amount: 2000, currency: 'USD' })).ok, true); assert.strictEqual((await P.markPaid(E, 'ref1', { amount: 2000, currency: 'USD' })).already, true);
    assert.deepStrictEqual(db.ext, [{ uid: C1, days: 30, m: 'paid' }]);
  });
  console.log(pass + ' checks passed' + (process.exitCode ? ' (with failures)' : ''));
})();
