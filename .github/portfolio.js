'use strict';
// DBC Investor Portfolio, relay side. Additive: relay.js only calls into this file; /api/ingest and /health are untouched.
//   1. Team feed   : turns the team members' MetaTrader data into sanitised positions + open/modify/close signals.
//   2. Copy engine : answers the DBC Receiver EA of each client with the commands it must execute (open / modify / close).
//   3. Payments    : optional Paystack checkout + webhook, which extends a client's access.
// Every decision is made here, on the server, on every poll: the EA never decides whether copying is allowed.
const crypto = require('crypto');
const { toMessage } = require('./bridge');

const MIN = 60000, DAY = 86400000;
const n = v => { if (v === '' || v == null) return null; const x = Number(v); return Number.isFinite(x) ? x : null; };
const pr = v => { const x = n(v); return x != null && x > 0 ? x : null; };            // price-like: 0 / empty means "not set"
const same = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < 1e-9);
const iso = ms => new Date(ms).toISOString();
const TICKET = /^\d{1,20}$/, SYMBOL = /^[A-Za-z0-9._#@+\/-]{1,24}$/;

/* ------------------------------------------------------------------ time helpers */
function parseNaive(s) {                      // "2026-11-26 14:03:05" / "2026.11.26 14:03:05" read as if it were UTC
  const m = /^(\d{4})[-.](\d{2})[-.](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || '').trim());
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) : null;
}
// The agent writes broker (server) time without a time zone. Compare its "updated" stamp with our clock to learn the offset.
function brokerOffsetMs(updated, nowMs) {
  const t = parseNaive(updated);
  if (t == null || Math.abs(t - nowMs) > 14 * 3600e3) return null;    // market closed (stale stamp): keep the last known offset
  return Math.round((t - nowMs) / (15 * MIN)) * 15 * MIN;
}
const brokerToIso = (s, off) => { const t = parseNaive(s); return t == null ? null : iso(t - off); };

/* ------------------------------------------------------------------ snapshots (what a team member's terminal looks like now) */
function snapFromIngest(rows, info, nowMs, off) {
  const open = [], closed = [], horizon = nowMs - 3 * DAY;
  for (const r of rows || []) {
    const side = /^s/i.test(r.Side) ? 'Sell' : /^b/i.test(r.Side) ? 'Buy' : null;
    const ticket = String(r.Ticket || ''), symbol = String(r.Instrument || '');
    if (!side || !TICKET.test(ticket) || !SYMBOL.test(symbol)) continue;
    const st = String(r.Status || '').toLowerCase(), opened_at = brokerToIso(r.OpenTime, off);
    if (st === 'open') open.push({ ticket, symbol, side, lots: n(r.Size) || 0, entry: pr(r.Entry), sl: pr(r.StopLoss), tp: pr(r.TakeProfit), price: pr(r.Current), floating: n(r.Floating), opened_at });
    else if (st === 'closed') {
      const closed_at = brokerToIso(r.CloseTime, off);
      if (closed_at && Date.parse(closed_at) >= horizon) closed.push({ ticket, symbol, side, lots: n(r.Size) || 0, entry: pr(r.Entry), exit: pr(r.Exit), pnl: n(r.PnL), opened_at, closed_at });
    }
  }
  return { open, closed, currency: String((info && info.currency) || 'USD').slice(0, 8) };
}
function snapFromFeed(b, nowMs) {              // compact payload of DabanksTeamFeed (times are UTC epoch seconds)
  const sec = v => (n(v) > 0 ? iso(n(v) * 1000) : null), open = [], closed = [];
  for (const x of (Array.isArray(b.pos) ? b.pos : []).slice(0, 200)) {
    const ticket = String(x.k || ''), symbol = String(x.s || '');
    if (!TICKET.test(ticket) || !SYMBOL.test(symbol)) continue;
    open.push({ ticket, symbol, side: x.d === 'Sell' ? 'Sell' : 'Buy', lots: n(x.l) || 0, entry: pr(x.e), sl: pr(x.sl), tp: pr(x.tp), price: pr(x.c), floating: n(x.f), opened_at: sec(x.o) });
  }
  for (const x of (Array.isArray(b.cl) ? b.cl : []).slice(0, 100)) {
    const ticket = String(x.k || ''), symbol = String(x.s || '');
    if (!TICKET.test(ticket) || !SYMBOL.test(symbol)) continue;
    closed.push({ ticket, symbol, side: x.d === 'Sell' ? 'Sell' : 'Buy', lots: n(x.l) || 0, entry: pr(x.e), exit: pr(x.x), pnl: n(x.p), opened_at: sec(x.o), closed_at: sec(x.ct) || iso(nowMs) });
  }
  return { open, closed, currency: String(b.currency || 'USD').slice(0, 8) };
}

/* ------------------------------------------------------------------ lot presets
   'exact'        : the client copies the team's lot as it is (the receiver gets multiplier x1). Balance is ignored.
   'proportional' : the team's lot is scaled by (client balance / team member's balance), so 0.60 lot on a 600 account becomes
                    0.06 lot on a 60 account. Stop loss and take profit are always the team's own prices, never scaled.
   The scaling happens here, so the MetaTrader receivers need no update: they get the scaled lot as src_lots and apply the
   client's own multiplier (default 1) and maximum lot on top. If a balance is unknown the trade is NOT opened (never guess a size). */
const CENT = /^(USC|EUC|GBC|AUC|JPC)$/i;                              // cent-account currencies: 100 units = 1 main unit
const balKey = (mid, acct) => mid + '|' + acct;
function noteBalance(E, mid, acct, v, now) { v = n(v); if (v != null && v > 0) E.mbal.set(balKey(mid, acct), { v, at: now }); }
async function warmBalances(E, team, now) {                          // refresh (at most every 60 s) the balance of every team account that has an open trade
  const seen = new Set();
  for (const sp of team.open) {
    const k = balKey(sp.member_id, sp.acct); if (seen.has(k)) continue; seen.add(k);
    const c = E.mbal.get(k); if (c && now - c.at < 60000) continue;
    try { const v = n(await E.db.masterBalance(sp.member_id, sp.acct)); if (v != null && v > 0) E.mbal.set(k, { v, at: now }); } catch (e) { /* keep the last known value */ }
  }
}
const isPreset = cs => !!cs && (cs.lot_mode === 'exact' || cs.lot_mode === 'proportional');
const syncOn = cs => !cs || cs.sync_sltp !== false || isPreset(cs);        // both presets promise "same SL and TP", so they always keep it in sync
function presetErr(cs, err) {                                              // the receiver's wording talks about multipliers; say what is true for the preset
  const m = /^Lot size ([\d.]+) is below your broker's minimum \(([\d.]+)\)/.exec(err || '');
  if (!m || !cs) return err;
  if (cs.lot_mode === 'proportional') return 'The matched lot (' + m[1] + ') is below your broker\'s minimum (' + m[2] + '): your balance is too small for this team lot. Nothing was opened.';
  if (cs.lot_mode === 'exact') return 'The team lot (' + m[1] + ') is below your broker\'s minimum (' + m[2] + '). Nothing was opened.';
  return err;
}
function presetLots(cs, rx, srcLots, mb, cap) {                           // -> { lots } | { err }
  const src = n(srcLots) || 0;
  if (cs && cs.lot_mode === 'exact' && cap > 0 && src > cap + 1e-9) return { err: 'Exact copy is not possible: the team lot (' + src + ') is above your maximum lot per trade (' + cap + '). Raise that limit (or ask the administrator to) to copy this trade. Nothing was opened.' };
  if (!cs || cs.lot_mode !== 'proportional') return { lots: src };
  const mine = (n(rx.bal) || 0) / (CENT.test(String(rx.cur || '')) ? 100 : 1), theirs = mb && mb.v;
  if (!(mine > 0)) return { err: 'Your receiver did not report your account balance, so the lot could not be matched to it. Nothing was opened.' };
  if (!(theirs > 0)) return { err: "The team account's balance is not known yet, so the lot could not be matched to your balance. Nothing was opened." };
  return { lots: Math.round(src * mine / theirs * 10000) / 10000 };
}

/* ------------------------------------------------------------------ 1. team sync */
function newEngine(db, opts) {
  return { db, opts: opts || {}, books: new Map(), feedAt: new Map(), offs: new Map(), lastPoll: new Map(), recvAt: new Map(), missHeld: new Map(), mbal: new Map(),
           mem: { at: 0, map: new Map() }, teamCache: { at: 0, v: null }, prefs: new Map() };
}
async function memberMap(E, now) {
  if (now - E.mem.at > 10000) { E.mem = { at: now, map: new Map((await E.db.teamMembers()).map(m => [m.user_id, m])) }; }
  return E.mem.map;
}
async function loadBook(E, mid, acct, key, now) {
  let b = E.books.get(key);
  if (b) return b;
  const rows = await E.db.teamPositions({ member: mid, acct, sinceIso: iso(now - 3 * DAY) });
  b = { open: new Map(), closed: new Set(), miss: new Map(), first: rows.length === 0 };
  for (const r of rows) {
    if (r.status === 'open') b.open.set(String(r.ticket), { symbol: r.symbol, side: r.side, lots: n(r.lots) || 0, entry: n(r.entry), sl: n(r.sl), tp: n(r.tp), price: n(r.price_now), floating: n(r.floating), opened_at: r.opened_at, w: 0 });
    else b.closed.add(String(r.ticket));
  }
  E.books.set(key, b);
  return b;
}
async function syncTeam(E, member, acct, snap, now) {
  const key = member.user_id + '|' + acct;
  const book = await loadBook(E, member.user_id, acct, key, now);
  const ins = [], upd = [], sigs = [], cur = snap.currency, mid = member.user_id;
  const rowOf = (q, extra) => Object.assign({ member_id: mid, acct, ticket: q.ticket, symbol: q.symbol, side: q.side, lots: q.lots, entry: q.entry, sl: q.sl, tp: q.tp,
    price_now: q.price, floating: q.floating, exit_price: null, pnl: null, currency: cur, status: 'open', opened_at: q.opened_at || null, closed_at: null, updated_at: iso(now) }, extra || {});
  const sigOf = (event, q, price, pnl) => ({ member_id: mid, event, acct, ticket: q.ticket, symbol: q.symbol, side: q.side, lots: q.lots, price, sl: q.sl, tp: q.tp, pnl: pnl == null ? null : pnl, currency: cur });
  const closedBy = new Map(snap.closed.map(c => [c.ticket, c]));
  const openNow = new Set();
  try {
    for (const q of snap.open) {
      if (book.closed.has(q.ticket)) continue;                       // an older snapshot that still lists a position we already closed
      openNow.add(q.ticket); book.miss.delete(q.ticket);
      const prev = book.open.get(q.ticket);
      if (!prev) {
        // The first snapshot ever seen from an account is a baseline: those positions are recorded but marked old, so they are never copied or announced.
        ins.push(rowOf(q, { seen_at: iso(book.first ? now - DAY : now) }));
        book.open.set(q.ticket, { symbol: q.symbol, side: q.side, lots: q.lots, entry: q.entry, sl: q.sl, tp: q.tp, price: q.price, floating: q.floating, opened_at: q.opened_at, w: now });
        if (!book.first && (!q.opened_at || now - Date.parse(q.opened_at) < 10 * MIN)) sigs.push(sigOf('open', q, q.entry, null));
        continue;
      }
      const slTp = !same(prev.sl, q.sl) || !same(prev.tp, q.tp);
      const moved = !same(prev.floating, q.floating) || !same(prev.price, q.price);
      if (slTp) sigs.push(sigOf('modify', q, q.price, null));
      if (slTp || !same(prev.lots, q.lots) || (moved && now - prev.w >= 3000)) {
        upd.push(rowOf(q, { opened_at: q.opened_at || prev.opened_at || null }));
        Object.assign(prev, { lots: q.lots, sl: q.sl, tp: q.tp, price: q.price, floating: q.floating, w: now });
      }
    }
    const closeRow = (t, prev, c) => {
      const q = { ticket: t, symbol: prev.symbol, side: prev.side, lots: prev.lots, entry: prev.entry, sl: prev.sl, tp: prev.tp, price: prev.price, floating: null, opened_at: prev.opened_at };
      upd.push(rowOf(q, { status: 'closed', exit_price: c ? c.exit : null, pnl: c ? c.pnl : null, closed_at: c ? c.closed_at : iso(now) }));
      sigs.push(sigOf('close', q, c ? c.exit : prev.price, c ? c.pnl : null));
      book.open.delete(t); book.closed.add(t); book.miss.delete(t);
    };
    for (const [t, prev] of Array.from(book.open)) {
      if (openNow.has(t)) continue;
      const c = closedBy.get(t);
      if (c) closeRow(t, prev, c);
      else { const k = (book.miss.get(t) || 0) + 1; book.miss.set(t, k); if (k >= 3) closeRow(t, prev, null); }   // gone, but never seen in history: wait for 3 snapshots
    }
    for (const c of snap.closed) {                                    // a trade that opened and closed between two snapshots
      if (book.closed.has(c.ticket) || book.open.has(c.ticket)) continue;
      const ca = Date.parse(c.closed_at);
      if (!(now - ca < 15 * MIN)) continue;
      ins.push(rowOf({ ticket: c.ticket, symbol: c.symbol, side: c.side, lots: c.lots, entry: c.entry, sl: null, tp: null, price: c.exit, floating: null, opened_at: c.opened_at },
        { status: 'closed', exit_price: c.exit, pnl: c.pnl, closed_at: c.closed_at, seen_at: iso(now - DAY) }));
      sigs.push(sigOf('close', { ticket: c.ticket, symbol: c.symbol, side: c.side, lots: c.lots, sl: null, tp: null }, c.exit, c.pnl));
      book.closed.add(c.ticket);
    }
    if (ins.length) await E.db.insertPositions(ins);
    if (upd.length) await E.db.updatePositions(upd);
    if (sigs.length) await E.db.insertSignals(sigs);
    book.first = false;
  } catch (e) { E.books.delete(key); throw e; }                       // memory and database may disagree now: reload on the next snapshot
  return { inserted: ins.length, updated: upd.length, signals: sigs.length };
}
// Slow path: the normal agent upload. Only used when the member is not running the fast DabanksTeamFeed.
async function onIngest(E, uid, body, now) {
  now = now || Date.now();
  const member = (await memberMap(E, now)).get(uid);
  if (!member) return null;
  const acct = body.platform + '-' + body.login, fk = uid + '|' + acct;
  if (now - (E.feedAt.get(fk) || 0) < 30000) return null;           // the fast feed is alive: it is newer than this snapshot
  const msg = toMessage(body), est = brokerOffsetMs(msg.info.updated, now);
  noteBalance(E, uid, acct, msg.info.balance, now);
  if (est != null) E.offs.set(fk, est);
  return syncTeam(E, member, acct, snapFromIngest(msg.rows, msg.info, now, E.offs.get(fk) || 0), now);
}
// Fast path: POST /api/team/push from DabanksTeamFeed.
async function teamPush(E, uid, body, now) {
  now = now || Date.now();
  const member = (await memberMap(E, now)).get(uid);
  if (!member) { const e = new Error('not a team member'); e.code = 403; throw e; }
  if (body.m === 1) {                                              // sent by the Dabanks Master EA: honour the switch in the web app
    const P = await prefsOf(E, uid, now).catch(() => null);
    if (!P || !P.feed_on) { const e = new Error('The live team feed is switched off in your dashboard (Portfolio > Master EA).'); e.code = 403; throw e; }
  }
  if (!/^MT[45]$/.test(String(body.platform)) || !/^\d{1,12}$/.test(String(body.login))) { const e = new Error('bad payload'); e.code = 400; throw e; }
  const acct = body.platform + '-' + body.login;
  E.feedAt.set(uid + '|' + acct, now); noteBalance(E, uid, acct, body.bal, now);   // body.bal is optional (newer feeds)
  return syncTeam(E, member, acct, snapFromFeed(body, now), now);
}

/* ------------------------------------------------------------------ 2. copy engine */
function accessInfo(S, now) {
  const a = S.access, cfg = S.cfg || {}, prof = S.profile;
  const disabled = !prof || !!prof.disabled;
  const notExpired = !!a && (!a.expires_at || Date.parse(a.expires_at) > now);
  const copyPerm = !disabled && !!a && !a.revoked && notExpired && a.copy_enabled === true;   // admins need an explicit grant to copy
  let endedText = '';
  if (!copyPerm) {
    if (disabled) endedText = 'Your account is disabled.';
    else if (!a) endedText = 'Automatic copying has not been activated for your account.';
    else if (a.revoked) endedText = 'Your access was revoked by the administrator.';
    else if (!notExpired) endedText = 'Your access expired on ' + String(a.expires_at).slice(0, 10) + '. No new trades are copied.';
    else endedText = 'Automatic copying is suspended for your account.';
  }
  return { copyPerm, endedText, policy: (a && a.on_expiry) || cfg.expiry_policy || 'follow_exit' };
}
const keyOf = (m, a, t) => m + '|' + a + '|' + t;

// Apply what the EA reported (results of earlier commands + the positions it currently holds). Pure: mutates S.orders, returns DB patches.
function applyReport(S, rx, now, miss) {
  const patches = [], byId = new Map(S.orders.map(o => [String(o.id), o])), held = new Map();
  let demoDone = 0;
  const put = (o, p) => { Object.assign(o, p, { updated_at: iso(now) }); patches.push({ id: o.id, patch: Object.assign({}, p, { updated_at: iso(now) }) }); };
  for (const h of Array.isArray(rx.held) ? rx.held.slice(0, 300) : []) held.set(String(h.oid), h);
  for (const r of Array.isArray(rx.results) ? rx.results.slice(0, 100) : []) {
    const o = byId.get(String(r.oid)); if (!o) continue;
    const err = presetErr(S.settings, String(r.err || '').slice(0, 200)), live = o.status === 'pending' || o.status === 'sent';
    if (r.st === 'filled' && (live || o.status === 'failed')) put(o, { status: 'filled', client_ticket: String(r.ticket || ''), lots: n(r.lots), entry: pr(r.price), sl: pr(r.sl), tp: pr(r.tp), opened_at: iso(now), error: '' });
    else if (r.st === 'failed' && live) put(o, r.retry && o.attempts < 3 ? { status: 'pending', error: err } : { status: 'failed', error: err || 'Execution failed.' });
    else if (r.st === 'closed' && o.status === 'filled') { put(o, { status: 'closed', exit_price: pr(r.price), pnl: n(r.pnl), closed_at: iso(now), error: '' }); if (o.acct_mode === 'demo') demoDone++; }
    else if (r.st === 'modified' && o.status === 'filled') put(o, { sl: pr(r.sl), tp: pr(r.tp), error: '' });
    else if (r.st === 'modify_failed' && o.status === 'filled') put(o, { sl: pr(r.sl), tp: pr(r.tp), error: 'SL/TP sync failed: ' + (err || 'rejected by the broker') });
  }
  for (const o of S.orders) {                                          // recover from lost results using the EA's own list of positions
    const h = held.get(String(o.id)), k = String(o.id);
    if (h && (o.status === 'pending' || o.status === 'sent')) put(o, { status: 'filled', client_ticket: String(h.ticket || ''), lots: n(h.lots), opened_at: iso(now), error: '' });
    if (o.status === 'filled' && o.acct === rx.acct) {
      if (h) miss.delete(k);
      else { const c = (miss.get(k) || 0) + 1; miss.set(k, c); if (c >= 3) { miss.delete(k); put(o, { status: 'closed', closed_at: iso(now), error: 'Closed on your account (price and P/L not reported).' }); if (o.acct_mode === 'demo') demoDone++; } }
    }
  }
  return { patches, demoDone };
}

function planCopy(S, team, rx, now) {
  const cfg = S.cfg || {}, cs = S.settings, A = accessInfo(S, now), ttl = (+cfg.signal_ttl > 0 ? +cfg.signal_ttl : 120) * 1000;
  const mem = new Map((S.members || []).map(m => [m.user_id, m]));
  const out = { status: 'halted', reason: '', newRows: [], patches: [], cmds: [], link: null };
  const put = (o, p) => { Object.assign(o, p, { updated_at: iso(now) }); out.patches.push({ id: o.id, patch: Object.assign({}, p, { updated_at: iso(now) }) }); };

  let reason = '';
  if (cs && !cs.target_acct && A.copyPerm) { out.link = rx.acct; cs.target_acct = rx.acct; }       // first receiver of this client links itself
  if (!S.profile) reason = 'Unknown user.';
  else if (S.profile.disabled) reason = 'Your account is disabled.';
  else if (cfg.copy_global === false) reason = 'Copying is paused by the administrator.';
  else if (!A.copyPerm) reason = A.endedText;
  else if (!cs || !cs.enabled) reason = 'Auto-copy is switched off in your dashboard.';
  else if (!cs.risk_ack_at) reason = 'Open your dashboard and confirm the risk notice to start copying.';
  else if (cs.target_acct && cs.target_acct !== rx.acct) reason = 'This is not the copy account selected in your dashboard (' + cs.target_acct + ').';
  else if (rx.mode === 'live' && cfg.require_demo !== false && !cs.live_unlocked) reason = 'Live copying is locked until the demo test is completed. Run this receiver on a demo account first.';
  const allowOpen = !reason;
  out.status = allowOpen ? 'active' : 'halted'; out.reason = reason;

  // What happens to trades that are already copied when copying ends (expiry, revoke, suspend).
  let manage = 'follow';
  if (!A.copyPerm && A.policy === 'close_all') manage = 'close'; else if (!A.copyPerm && A.policy === 'leave') manage = 'leave';

  const capLot = Math.min(cs ? +cs.max_lot || 1 : 1, (A.copyPerm && S.access && +S.access.cap_max_lot) || Infinity);
  const active = () => S.orders.filter(o => o.acct === rx.acct && (o.status === 'pending' || o.status === 'sent' || o.status === 'filled'));
  for (const o of active()) {
    const sp = team.byKey.get(keyOf(o.member_id, o.src_acct, o.src_ticket)), srcClosed = !!sp && sp.status === 'closed';
    if (o.status !== 'filled') {
      if (srcClosed) { put(o, { status: 'skipped', error: 'The team closed this trade before it was copied.' }); continue; }
      if (!allowOpen) { put(o, { status: 'skipped', error: reason || 'Copying stopped before this trade was executed.' }); continue; }
      if (now - Date.parse(o.created_at) > ttl + 15000 || o.attempts >= 4) { put(o, { status: 'failed', error: 'Your receiver did not execute this trade in time.' }); continue; }
      if (o.status === 'pending' || now - Date.parse(o.sent_at || o.created_at) >= 4000) {
        const lp = presetLots(cs, rx, o.src_lots, rx.mbal && rx.mbal.get(balKey(o.member_id, o.src_acct)), capLot);
        if (lp.err) { put(o, { status: 'failed', error: lp.err }); continue; }
        out.cmds.push({ op: 'open', oid: o.id, symbol: o.symbol, side: o.side, src_lots: lp.lots, sl: syncOn(cs) ? pr(sp && sp.sl) : null, tp: syncOn(cs) ? pr(sp && sp.tp) : null, src_entry: pr(sp && sp.entry) });
        put(o, { status: 'sent', sent_at: iso(now), attempts: o.attempts + 1 });
      }
      continue;
    }
    if (!o.client_ticket) continue;
    if (srcClosed || manage === 'close') { out.cmds.push({ op: 'close', oid: o.id, ticket: o.client_ticket, symbol: o.symbol }); continue; }
    if (manage === 'leave') continue;
    if (sp && sp.status === 'open' && (!cs || syncOn(cs)) && (!same(pr(sp.sl), pr(o.sl)) || !same(pr(sp.tp), pr(o.tp))))
      out.cmds.push({ op: 'modify', oid: o.id, ticket: o.client_ticket, symbol: o.symbol, sl: pr(sp.sl), tp: pr(sp.tp) });
  }

  const row = A.copyPerm ? S.access : null;
  const capPos = Math.min(cs ? cs.max_positions || 5 : 5, (row && row.cap_max_positions) || Infinity, +cfg.max_positions_global || Infinity);
  const maxLot = Math.min(cs ? +cs.max_lot || 1 : 1, (row && +row.cap_max_lot) || Infinity);
  if (allowOpen) {
    const authIds = row && row.member_ids && row.member_ids.length ? new Set(row.member_ids) : null;
    const selIds = row && row.can_select && cs.selected_members && cs.selected_members.length ? new Set(cs.selected_members) : null;
    const have = new Set(S.orders.map(o => keyOf(o.member_id, o.src_acct, o.src_ticket)));
    let count = active().length;
    for (const sp of team.open) {
      const m = mem.get(sp.member_id), key = keyOf(sp.member_id, sp.acct, sp.ticket);
      if (!m || !m.enabled || !m.visible || !m.copy_allowed || have.has(key)) continue;
      if ((authIds && !authIds.has(sp.member_id)) || (selIds && !selIds.has(sp.member_id))) continue;
      const seen = Date.parse(sp.seen_at), opened = sp.opened_at ? Date.parse(sp.opened_at) : seen;
      if (cs.enabled_at && seen < Date.parse(cs.enabled_at)) continue;   // it was already open when the client switched copying on
      if (seen - opened > 3 * ttl || now - seen > ttl) continue;           // already old when first seen, or too late to enter now
      const r = { user_id: S.uid, member_id: sp.member_id, src_acct: sp.acct, src_ticket: String(sp.ticket), acct: rx.acct, acct_mode: rx.mode, symbol: sp.symbol, side: sp.side,
        src_lots: n(sp.lots), sl: null, tp: null, status: 'pending', error: '', attempts: 0, created_at: iso(now), updated_at: iso(now) };
      if (count >= capPos) { r.status = 'skipped'; r.error = 'Maximum simultaneous positions reached (' + capPos + ').'; } else count++;
      out.newRows.push(r);
    }
  }
  out.cfg = cs ? { lot_mode: cs.lot_mode === 'exact' || cs.lot_mode === 'proportional' ? 'multiplier' : cs.lot_mode, lot_value: cs.lot_mode === 'exact' ? 1 : +cs.lot_value, risk_pct: +cs.risk_pct, max_lot: maxLot, max_positions: capPos, slippage: cs.slippage_pts, suffix: cs.symbol_suffix || '', sync_sltp: syncOn(cs) } : null;
  out.track = S.orders.filter(o => o.status === 'filled' && o.acct === rx.acct && o.client_ticket).map(o => ({ oid: o.id, ticket: o.client_ticket }));
  return out;
}

async function teamState(E, now) {
  if (E.teamCache.v && now - E.teamCache.at < 1000) return E.teamCache.v;
  const rows = await E.db.allTeamPositions(iso(now - 2 * DAY));
  const v = { open: rows.filter(r => r.status === 'open'), byKey: new Map(rows.map(r => [keyOf(r.member_id, r.acct, r.ticket), r])) };
  E.teamCache = { at: now, v };
  return v;
}

async function copyPoll(E, uid, body, now) {
  now = now || Date.now();
  if (!/^MT[45]$/.test(String(body.platform)) || !/^\d{1,12}$/.test(String(body.login))) { const e = new Error('bad payload'); e.code = 400; throw e; }
  if (body.m === 1) {                                              // sent by the Dabanks Master EA: honour the switch in the web app
    const P = await prefsOf(E, uid, now).catch(() => null);
    if (!P || !P.receiver_on) return { ok: true, status: 'halted', reason: 'The copier is switched off in your dashboard (Portfolio > Master EA).', cmds: [], track: [], t: now };
  }
  if (now - (E.lastPoll.get(uid) || 0) < 700) return { ok: true, throttled: true, cmds: [] };
  E.lastPoll.set(uid, now); if (E.lastPoll.size > 5000) E.lastPoll.clear();
  const rx = { acct: body.platform + '-' + body.login, mode: body.mode === 'live' ? 'live' : 'demo', held: body.held, results: body.results, bal: body.balance, cur: String(body.currency || ''), mbal: E.mbal };
  const S = await E.db.copyState(uid);
  if (!S) { const e = new Error('setup'); e.code = 503; throw e; }
  S.uid = uid; S.orders = S.orders || [];
  const team = await teamState(E, now);

  // receiver registration (at most every 10 s, or at once when the account type changes)
  const rk = uid + '|' + rx.acct, last = E.recvAt.get(rk);
  if (!last || now - last.at > 10000 || last.mode !== rx.mode) {
    E.recvAt.set(rk, { at: now, mode: rx.mode });
    await E.db.upsertReceiver({ user_id: uid, acct: rx.acct, platform: body.platform, login: String(body.login), server: String(body.server || '').slice(0, 80), currency: String(body.currency || '').slice(0, 8),
      mode: rx.mode, balance: n(body.balance), equity: n(body.equity), version: String(body.ver || '').slice(0, 16), trade_allowed: body.tradeAllowed === false ? false : true, last_seen: iso(now) });
  }
  if (S.settings && S.settings.lot_mode === 'proportional') await warmBalances(E, team, now);
  const rep = applyReport(S, rx, now, E.missHeld);
  const plan = planCopy(S, team, rx, now);
  const patches = rep.patches.concat(plan.patches);
  const merged = new Map();                                            // one PATCH per order even if it changed twice in this poll
  for (const p of patches) merged.set(p.id, Object.assign(merged.get(p.id) || {}, p.patch));
  for (const [id, p] of merged) await E.db.patchOrder(id, p);
  if (plan.newRows.length) {
    const made = await E.db.insertOrders(plan.newRows);                // the unique key drops duplicates: only genuinely new rows come back
    for (const o of made) {
      if (o.status !== 'pending') continue;
      const sp = team.byKey.get(keyOf(o.member_id, o.src_acct, o.src_ticket)), sync = syncOn(S.settings);
      const lp = presetLots(S.settings, rx, o.src_lots, E.mbal.get(balKey(o.member_id, o.src_acct)), plan.cfg && plan.cfg.max_lot);
      if (lp.err) { await E.db.patchOrder(o.id, { status: 'failed', error: lp.err, updated_at: iso(now) }); continue; }
      plan.cmds.push({ op: 'open', oid: o.id, symbol: o.symbol, side: o.side, src_lots: lp.lots, sl: sync ? pr(sp && sp.sl) : null, tp: sync ? pr(sp && sp.tp) : null, src_entry: pr(sp && sp.entry) });
      await E.db.patchOrder(o.id, { status: 'sent', sent_at: iso(now), attempts: 1, updated_at: iso(now) });
    }
  }
  const sp = {};
  if (plan.link) sp.target_acct = plan.link;
  if (rep.demoDone && S.settings) {
    const total = (S.settings.demo_done || 0) + rep.demoDone, need = +(S.cfg && S.cfg.demo_min_trades) || 2;
    sp.demo_done = total; if (total >= need && !S.settings.live_unlocked) sp.live_unlocked = true;
  }
  if (Object.keys(sp).length) await E.db.patchSettings(uid, sp);
  return { ok: true, status: plan.status, reason: plan.reason, cfg: plan.cfg, cmds: plan.cmds.slice(0, 20), track: plan.track, t: now };
}

/* ------------------------------------------------------------------ 2b. Master EA module switches */
// The Dabanks Master EA has no on/off inputs. The user flips two switches in the web app (dbc_module_prefs) and the EA asks
// this endpoint every ~10 s what to run. A switch only counts while the user still holds the right behind it, and it is
// reset to OFF the moment the right is gone (revoked, expired, disabled, removed from the team), so a re-grant never
// silently starts trading again. The Journal agent is always on.
function moduleRights(S, uid, now) {
  const A = accessInfo(S, now), cfg = S.cfg || {};
  const live = !!S.profile && !S.profile.disabled;
  const m = (S.members || []).find(x => x.user_id === uid);
  return { feedAllowed: live && !!m && m.enabled !== false, recvAllowed: A.copyPerm, paused: cfg.copy_global === false };
}
async function prefsOf(E, uid, now, fresh) {
  const c = E.prefs.get(uid);
  if (!fresh && c && now - c.at < 4000) return c.v;
  const v = await E.db.modulePrefs(uid);
  E.prefs.set(uid, { at: now, v }); if (E.prefs.size > 5000) E.prefs.clear();
  return v;
}
async function masterConfig(E, uid, now) {
  now = now || Date.now();
  const S = await E.db.copyState(uid);
  if (!S) { const e = new Error('setup'); e.code = 503; throw e; }
  const R = moduleRights(S, uid, now);
  let P;
  try { P = await prefsOf(E, uid, now, true); }
  catch (x) { const e = new Error('The module switches are not installed: run migration/dbc-module-prefs.sql in Supabase.'); e.code = 503; e.keep = true; throw e; }
  P = P || { feed_on: false, receiver_on: false };
  const reset = {};
  if (P.feed_on && !R.feedAllowed) reset.feed_on = false;
  if (P.receiver_on && !R.recvAllowed) reset.receiver_on = false;
  if (Object.keys(reset).length) { await E.db.patchPrefs(uid, reset); P = Object.assign({}, P, reset); E.prefs.set(uid, { at: now, v: P }); }
  return { ok: true, agent: true, feed: R.feedAllowed && !!P.feed_on, receiver: R.recvAllowed && !R.paused && !!P.receiver_on,
           feed_allowed: R.feedAllowed, receiver_allowed: R.recvAllowed, paused: R.paused, t: now };
}

/* ------------------------------------------------------------------ 3. payments (Paystack; the manual flow needs no code here) */
const PAYSTACK = () => process.env.PAYSTACK_SECRET || '';
async function bearerUser(E, req) {                                    // who is calling? Ask Supabase to validate the website token.
  const auth = String(req.headers.authorization || '');
  if (!/^Bearer\s+\S+/i.test(auth)) return null;
  const r = await fetch(E.opts.url + '/auth/v1/user', { headers: { apikey: String(req.headers.apikey || E.opts.serviceKey), Authorization: auth } });
  if (!r.ok) return null;
  const u = await r.json();
  return u && u.id ? { id: u.id, email: u.email } : null;
}
async function paystack(path, opt) {
  const r = await fetch('https://api.paystack.co' + path, Object.assign({ headers: { Authorization: 'Bearer ' + PAYSTACK(), 'Content-Type': 'application/json' } }, opt));
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && j.status !== false, j };
}
async function markPaid(E, ref, paid) {            // paid = { amount (minor units), currency } as reported by the gateway
  const row = await E.db.paymentByRef('paystack', ref);
  if (!row) return { ok: false, why: 'unknown reference' };
  if (row.status === 'paid') return { ok: true, already: true };
  if (paid && (Math.round(Number(row.amount) * 100) !== Number(paid.amount) || String(row.currency).toUpperCase() !== String(paid.currency).toUpperCase())) return { ok: false, why: 'amount mismatch' };
  const done = await E.db.settlePayment(ref);       // only one caller (webhook or verify) wins this race
  if (!done) return { ok: true, already: true };
  await E.db.extendAccess(done.user_id, done.days, 'paid');
  return { ok: true };
}
async function payInit(E, user, body) {
  const cfg = (await E.db.portfolioCfg()) || {}, plan = cfg.plan || {};
  const price = Number(plan.price);
  if (!(price > 0)) { const e = new Error('No price is configured.'); e.code = 400; throw e; }
  const ref = 'dbc_' + String(user.id).slice(0, 8) + '_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const cur = String(plan.currency || 'USD').toUpperCase(), days = Math.max(1, Math.min(3650, parseInt(plan.days, 10) || 30));
  await E.db.insertPayment({ user_id: user.id, provider: 'paystack', reference: ref, amount: price, currency: cur, days, status: 'pending', note: 'online checkout' });
  const cb = /^https?:\/\/[^\s]+$/.test(String(body.return_url || '')) ? String(body.return_url).split('#')[0] : undefined;
  const r = await paystack('/transaction/initialize', { method: 'POST', body: JSON.stringify({ email: user.email, amount: Math.round(price * 100), currency: cur, reference: ref, callback_url: cb ? cb + (cb.indexOf('?') < 0 ? '?' : '&') + 'dbcpay=' + ref : undefined, metadata: { user_id: user.id, days } }) });
  if (!r.ok || !r.j.data || !r.j.data.authorization_url) { const e = new Error('The payment provider refused the request: ' + String((r.j && r.j.message) || '').slice(0, 120)); e.code = 502; throw e; }
  return { url: r.j.data.authorization_url, reference: ref };
}
async function payVerify(E, user, ref) {
  const row = await E.db.paymentByRef('paystack', ref);
  if (!row || row.user_id !== user.id) { const e = new Error('Unknown payment.'); e.code = 404; throw e; }
  if (row.status === 'paid') return { status: 'paid' };
  const r = await paystack('/transaction/verify/' + encodeURIComponent(ref));
  if (r.ok && r.j.data && r.j.data.status === 'success') { const m = await markPaid(E, ref, { amount: r.j.data.amount, currency: r.j.data.currency }); return { status: m.ok ? 'paid' : 'pending', why: m.why }; }
  return { status: 'pending' };
}
function paystackSigOk(raw, sig) {
  if (!PAYSTACK() || !sig) return false;
  const want = crypto.createHmac('sha512', PAYSTACK()).update(raw).digest('hex'), a = Buffer.from(want), b = Buffer.from(String(sig));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ HTTP glue (called by relay.js before its own 404) */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
// ctx: { E, send, owner(key) -> {uid, disabled}, keyOk(key) }.  Returns true when the request belonged to this module.
async function handle(req, res, ctx) {
  const { E, send } = ctx, path = String(req.url || '').split('?')[0], q = new URLSearchParams(String(req.url || '').split('?')[1] || '');
  const mine = (req.method === 'POST' && (path === '/api/team/push' || path === '/api/copy/poll' || path === '/api/master/config' || path === '/api/pay/init' || path === '/api/pay/webhook'))
    || (req.method === 'GET' && (path === '/api/pay/config' || path === '/api/pay/verify'));
  if (!mine) return false;
  try {
    if (path === '/api/pay/config') { send(200, { paystack: !!PAYSTACK() }); return true; }
    if (path === '/api/pay/webhook') {
      const raw = await readBody(req, 1e6);
      if (!paystackSigOk(raw, req.headers['x-paystack-signature'])) { send(401, { error: 'bad signature' }); return true; }
      const ev = JSON.parse(raw.toString('utf8'));
      if (ev.event === 'charge.success' && ev.data && ev.data.reference) await markPaid(E, String(ev.data.reference), { amount: ev.data.amount, currency: ev.data.currency });
      send(200, { ok: true }); return true;
    }
    if (path === '/api/pay/init' || path === '/api/pay/verify') {
      if (!PAYSTACK()) { send(501, { error: 'online payments are not set up on this relay' }); return true; }
      const user = await bearerUser(E, req);
      if (!user) { send(401, { error: 'sign in again' }); return true; }
      if (path === '/api/pay/init') { const b = JSON.parse((await readBody(req, 1e5)).toString('utf8') || '{}'); send(200, await payInit(E, user, b)); }
      else send(200, await payVerify(E, user, String(q.get('ref') || '')));
      return true;
    }
    // team feed + copy receiver: authenticated with the user's personal Connect key, exactly like /api/ingest
    const key = String(req.headers['x-dabanks-key'] || '');
    if (!ctx.keyOk(key)) { send(401, { error: 'bad key' }); return true; }
    const raw = await readBody(req, path === '/api/copy/poll' ? 2e6 : 1e6);
    const o = await ctx.owner(key);
    if (!o.uid) { send(401, { error: 'unknown key' }); return true; }
    if (o.disabled) { send(403, { error: 'account disabled' }); return true; }
    const body = JSON.parse(raw.toString('utf8') || '{}');
    if (path === '/api/team/push') send(200, Object.assign({ ok: true }, await teamPush(E, o.uid, body)));
    else if (path === '/api/master/config') send(200, await masterConfig(E, o.uid));
    else send(200, await copyPoll(E, o.uid, body));
  } catch (e) {
    const code = e && e.code >= 400 && e.code < 600 ? e.code : 500;
    if (e && e.keep) send(code, { error: String(e.message) });
    else if (code === 503 || (e && /dbc_copy_state|404/.test(String(e.message)))) send(503, { error: 'portfolio database not set up: run migration/dbc-portfolio.sql in Supabase' });
    else send(code, { error: code === 500 ? 'server error' : String(e.message || 'error') });
    if (code >= 500) console.error('portfolio:', path, e && e.message);
  }
  return true;
}

/* ------------------------------------------------------------------ Supabase REST adapter */
function restDb(url, H) {
  const rq = async (path, o) => {
    o = o || {};
    const r = await fetch(url + '/rest/v1/' + path, { method: o.method || 'GET', headers: Object.assign({}, H, o.headers || {}), body: o.body == null ? undefined : JSON.stringify(o.body) });
    const t = await r.text();
    if (!r.ok) throw new Error(path.split('?')[0] + ' ' + r.status + ' ' + t.slice(0, 160));
    return t ? JSON.parse(t) : null;
  };
  const enc = encodeURIComponent, up = (conf, ret) => ({ Prefer: 'resolution=' + conf + ',return=' + ret });
  return {
    teamMembers: () => rq('dbc_team_members?select=*'),
    masterBalance: async (member, acct) => { const r = await rq('mt_accounts?select=info&user_id=eq.' + member + '&acct=eq.' + enc(acct) + '&limit=1'); let i = r && r[0] && r[0].info; if (typeof i === 'string') { try { i = JSON.parse(i); } catch (e) { i = null; } } return i ? n(i.balance) : null; },
    teamPositions: ({ member, acct, sinceIso }) => rq('dbc_team_positions?select=*&member_id=eq.' + member + '&acct=eq.' + enc(acct) + '&or=(status.eq.open,closed_at.gte.' + enc(sinceIso) + ')&limit=2000'),
    allTeamPositions: sinceIso => rq('dbc_team_positions?select=*&or=(status.eq.open,closed_at.gte.' + enc(sinceIso) + ')&limit=3000'),
    insertPositions: rows => rq('dbc_team_positions?on_conflict=member_id,acct,ticket', { method: 'POST', headers: up('ignore-duplicates', 'minimal'), body: rows }),
    updatePositions: rows => rq('dbc_team_positions?on_conflict=member_id,acct,ticket', { method: 'POST', headers: up('merge-duplicates', 'minimal'), body: rows }),
    insertSignals: rows => rq('dbc_signals', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: rows }),
    copyState: uid => rq('rpc/dbc_copy_state', { method: 'POST', body: { uid } }),
    insertOrders: rows => rq('dbc_copy_orders?on_conflict=user_id,member_id,src_acct,src_ticket', { method: 'POST', headers: up('ignore-duplicates', 'representation'), body: rows }),
    patchOrder: (id, patch) => rq('dbc_copy_orders?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: patch }),
    modulePrefs: async uid => { const r = await rq('dbc_module_prefs?select=*&user_id=eq.' + uid); return r && r[0] || null; },
    patchPrefs: (uid, patch) => rq('dbc_module_prefs?user_id=eq.' + uid, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: Object.assign({ updated_at: iso(Date.now()) }, patch) }),
    patchSettings: (uid, patch) => rq('dbc_copy_settings?user_id=eq.' + uid, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: patch }),
    upsertReceiver: row => rq('dbc_receivers?on_conflict=user_id,acct', { method: 'POST', headers: up('merge-duplicates', 'minimal'), body: row }),
    portfolioCfg: async () => { const r = await rq('site_settings?select=value&key=eq.portfolio'); return r && r[0] ? r[0].value : null; },
    insertPayment: row => rq('dbc_payments', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: row }),
    paymentByRef: async (provider, ref) => { const r = await rq('dbc_payments?select=*&provider=eq.' + provider + '&reference=eq.' + enc(ref)); return r && r[0] || null; },
    settlePayment: async ref => { const r = await rq('dbc_payments?provider=eq.paystack&reference=eq.' + enc(ref) + '&status=eq.pending', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { status: 'paid', decided_at: iso(Date.now()) } }); return r && r[0] || null; },
    extendAccess: (uid, days, m) => rq('rpc/dbc_extend_access', { method: 'POST', body: { uid, days, m } }),
    pruneSignals: () => rq('dbc_signals?created_at=lt.' + enc(iso(Date.now() - 30 * DAY)), { method: 'DELETE', headers: { Prefer: 'return=minimal' } })
  };
}

function create(opts) {                         // opts: { url, serviceKey, headers }
  const E = newEngine(restDb(opts.url, opts.headers), opts);
  const t = setInterval(() => { E.db.pruneSignals().catch(() => {}); }, 6 * 3600e3); if (t.unref) t.unref();
  return E;
}

module.exports = { create, handle, onIngest, teamPush, copyPoll, masterConfig, moduleRights, newEngine, syncTeam, planCopy, applyReport, accessInfo, snapFromIngest, snapFromFeed, brokerOffsetMs, brokerToIso, markPaid, paystackSigOk };
