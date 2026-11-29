'use strict';
// Dabanks Capital notifications (SMS + WhatsApp), relay side. Additive, like portfolio.js:
//   relay.js only calls notify.onIngest(...) after a successful store and notify.handle(...) for /api/notify/*.
//   /api/ingest and /health are untouched, and every call here is wrapped so a failure can never affect an upload.
//
// NOTIFY_MODE (env)   off  (default) : this file does nothing at all, no database reads, no messages.
//                     dry            : decides and records what it WOULD send (status "dry_run" in the log). No provider is called.
//                     live           : really sends.
// SMS  (Africa's Talking) : AT_USERNAME, AT_API_KEY, optional AT_SENDER_ID.  AT_USERNAME=sandbox uses their sandbox.
// WhatsApp (Meta Cloud API): WA_TOKEN, WA_PHONE_ID, WA_TEMPLATE (default dbc_alert), WA_LANG (default en), WA_API_VERSION (default v21.0).
//   The WhatsApp template must be approved by Meta first: category Utility, one body variable, e.g.
//   "Dabanks Capital alert: {{1}}  Manage your alerts in the Dabanks Capital app."
//
// Design rules
//   * Nobody is messaged unless they switched a channel on AND ticked consent in the app (notify_prefs).
//   * Stateless and safe to run on 2 machines: every alert has a dedupe key and the database refuses a second row with the same key.
//     The row is written BEFORE sending, so a crash can lose an alert but can never send it twice.
//   * Alerts only cover things that happen after the user enabled them, and only the last 15 minutes of activity.
//   * A per-user daily cap (NOTIFY_DAILY_CAP, default 40 per channel) and optional quiet hours.
const { toMessage, rowsFromCsv } = require('./bridge');
const portfolio = require('./portfolio');

const MIN = 60000, DAY = 86400000, WINDOW_MS = 15 * MIN;
const MODE = () => { const m = String(process.env.NOTIFY_MODE || 'off').toLowerCase(); return m === 'live' || m === 'dry' ? m : 'off'; };
const CAP = () => +process.env.NOTIFY_DAILY_CAP || 40;
const DEFAULT_CC = () => String(process.env.NOTIFY_DEFAULT_CC || '254').replace(/\D/g, '');

let F = (...a) => fetch(...a);                    // replaceable in tests
const _setFetch = f => { F = f; };

/* ------------------------------------------------------------------ small helpers */
const iso = ms => new Date(ms).toISOString();
function normPhone(p) {                           // "0716 110 354" -> "+254716110354"; "+254..." kept; anything else -> null
  let s = String(p || '').trim().replace(/[\s().-]/g, '');
  if (/^\+\d{8,15}$/.test(s)) return s;
  if (/^00\d{8,15}$/.test(s)) return '+' + s.slice(2);
  if (/^0\d{8,10}$/.test(s) && DEFAULT_CC()) return '+' + DEFAULT_CC() + s.slice(1);
  return null;
}
const maskPhone = p => { p = String(p || ''); return p.length > 8 ? p.slice(0, 5) + '*****' + p.slice(-3) : '***'; };
const acctLabel = a => { const m = /^(MT[45])-(\d+)$/.exec(String(a || '')); return m ? m[1] + ' ***' + m[2].slice(-4) : String(a || 'account').slice(0, 12); };
function localParts(ms, tz) {
  try {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
    const p = {}; f.formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
    return { date: p.year + '-' + p.month + '-' + p.day, hour: +p.hour };
  } catch (e) { const d = new Date(ms); return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() }; }
}
const money = (v, cur, sign) => { const x = Number(v) || 0; return (sign && x > 0 ? '+' : '') + x.toFixed(2) + ' ' + (cur || ''); };
const px = v => (v == null ? '' : String(+Number(v).toFixed(5)));

const DEFAULT_RULES = {
  opened: true, closed: 'all',                    // closed: all | losses | off
  big_loss: { on: false, amount: 50 },            // one trade lost at least this much (account currency)
  daily_loss: { on: true, pct: 3 },               // today's result is a loss of at least this % of the balance
  daily_summary: { on: true, hour: 20 },          // once a day at this local hour
  offline: { on: false, mins: 20 },               // MetaTrader open but the agent stopped sending
  quiet: { on: false, start: 22, end: 6 },        // no routine alerts in these local hours (loss-limit and agent alerts still go out)
  announcements: false                            // messages from the Dabanks Capital team (separate consent)
};
function mergeRules(r) {
  const out = JSON.parse(JSON.stringify(DEFAULT_RULES)); r = r && typeof r === 'object' ? r : {};
  for (const k of Object.keys(out)) {
    if (r[k] === undefined) continue;
    if (out[k] && typeof out[k] === 'object') { if (r[k] && typeof r[k] === 'object') for (const j of Object.keys(out[k])) if (r[k][j] !== undefined) out[k][j] = r[k][j]; }
    else out[k] = r[k];
  }
  out.big_loss.amount = Math.max(0, +out.big_loss.amount || 0); out.daily_loss.pct = Math.min(100, Math.max(0.1, +out.daily_loss.pct || 3));
  out.daily_summary.hour = Math.min(23, Math.max(0, Math.floor(+out.daily_summary.hour) || 0)); out.offline.mins = Math.min(1440, Math.max(5, Math.floor(+out.offline.mins) || 20));
  out.quiet.start = Math.min(23, Math.max(0, Math.floor(+out.quiet.start) || 0)); out.quiet.end = Math.min(23, Math.max(0, Math.floor(+out.quiet.end) || 0));
  if (!['all', 'losses', 'off'].includes(out.closed)) out.closed = 'all';
  return out;
}
const inQuiet = (q, hour) => !!(q && q.on) && (q.start === q.end ? false : q.start < q.end ? hour >= q.start && hour < q.end : hour >= q.start || hour < q.end);

/* ------------------------------------------------------------------ message texts (plain ASCII, short: an emoji would make an SMS cost more) */
const T = {
  opened: (t, cur, acct) => `${t.side.toUpperCase()} ${t.lots} ${t.symbol} opened at ${px(t.entry)}` + (t.sl ? `, SL ${px(t.sl)}` : '') + (t.tp ? `, TP ${px(t.tp)}` : '') + ` (${acctLabel(acct)})`,
  closed: (t, cur, acct) => `${t.symbol} ${t.side.toUpperCase()} ${t.lots} closed at ${px(t.exit)}, result ${money(t.pnl, cur, true)} (${acctLabel(acct)})`,
  big_loss: (t, cur, acct) => `Large loss: ${t.symbol} ${t.side.toUpperCase()} ${t.lots} closed at ${money(t.pnl, cur, true)} (${acctLabel(acct)}). Take a moment before the next trade.`,
  daily_loss: (net, pct, limit, cur) => `Daily loss limit reached: today is ${money(net, cur, true)} (${pct.toFixed(1)}% of balance, your limit is ${limit}%). Review your plan before trading again.`,
  daily_summary: (date, s) => `Daily summary ${date}: ${s.closed} closed, ${s.wins} won, net ${money(s.net, s.cur, true)}` + (s.open ? `. ${s.open} open now, floating ${money(s.floating, s.cur, true)}` : '') + '.',
  offline: (acct, mins) => `No data from ${acctLabel(acct)} for ${mins} min. Check MetaTrader is open and the DabanksAgent is running.`,
  test: () => 'Test message: your alerts are working.',
};
const wrapSms = text => 'Dabanks: ' + text;

/* ------------------------------------------------------------------ providers */
async function sendSms(phone, text) {
  const user = process.env.AT_USERNAME, key = process.env.AT_API_KEY;
  if (!user || !key) return { ok: false, error: 'SMS provider is not set up on the relay (AT_USERNAME / AT_API_KEY)' };
  const host = user === 'sandbox' ? 'api.sandbox.africastalking.com' : 'api.africastalking.com';
  const form = new URLSearchParams({ username: user, to: phone, message: text });
  if (process.env.AT_SENDER_ID) form.set('from', process.env.AT_SENDER_ID);
  const r = await F('https://' + host + '/version1/messaging', { method: 'POST', headers: { apiKey: key, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body: form, signal: AbortSignal.timeout(15000) });
  const raw = await r.text(); let j = null; try { j = JSON.parse(raw); } catch (e) { /* plain text error */ }
  const rec = j && j.SMSMessageData && j.SMSMessageData.Recipients && j.SMSMessageData.Recipients[0];
  if (r.ok && rec && [100, 101, 102].includes(+rec.statusCode)) return { ok: true, id: String(rec.messageId || '') };
  return { ok: false, error: String((rec && rec.status) || (j && j.SMSMessageData && j.SMSMessageData.Message) || raw || ('HTTP ' + r.status)).slice(0, 200) };
}
async function sendWhatsapp(phone, text) {
  const tok = process.env.WA_TOKEN, pid = process.env.WA_PHONE_ID;
  if (!tok || !pid) return { ok: false, error: 'WhatsApp is not set up on the relay (WA_TOKEN / WA_PHONE_ID)' };
  const param = String(text).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').slice(0, 900);   // Meta rejects newlines/tabs in template variables
  const body = { messaging_product: 'whatsapp', to: phone.replace(/^\+/, ''), type: 'template', template: { name: process.env.WA_TEMPLATE || 'dbc_alert', language: { code: process.env.WA_LANG || 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: param }] }] } };
  const r = await F('https://graph.facebook.com/' + (process.env.WA_API_VERSION || 'v21.0') + '/' + encodeURIComponent(pid) + '/messages', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => null);
  if (r.ok && j && j.messages && j.messages[0]) return { ok: true, id: String(j.messages[0].id || '') };
  return { ok: false, error: String((j && j.error && j.error.message) || ('HTTP ' + r.status)).slice(0, 200) };
}
async function dispatch(channel, phone, text) {
  try { return channel === 'sms' ? await sendSms(phone, text) : await sendWhatsapp(phone, text); }
  catch (e) { return { ok: false, error: (e && e.name === 'TimeoutError' ? 'provider timed out' : String((e && e.message) || e)).slice(0, 200) }; }
}

/* ------------------------------------------------------------------ database (PostgREST with the relay's secret key) */
function restDb(opts) {
  const call = (path, o) => F(opts.url + '/rest/v1' + path, Object.assign({ signal: AbortSignal.timeout(15000) }, o, { headers: Object.assign({}, opts.headers, (o && o.headers) || {}) }));
  const json = async r => { if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error('db ' + r.status + ' ' + t.slice(0, 160)); } return r.json(); };
  return {
    get: async path => json(await call(path)),
    // returns the new row, or null when the dedupe key already exists
    insertOnce: async row => { const a = await json(await call('/notify_outbox?on_conflict=dedupe_key', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify(row) })); return a && a[0] ? a[0] : null; },
    patch: async (path, body) => { const r = await call(path, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error('db ' + r.status); },
    post: async (path, body) => json(await call(path, { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(body) })),
  };
}

function create(opts, db) {                       // opts: { url, serviceKey, headers }
  const E = { opts, db: db || restDb(opts), prefs: new Map(), seen: new Set(), counts: new Map(), tests: new Map(), timer: null };
  return E;
}

/* ------------------------------------------------------------------ preferences */
async function loadPrefs(E, uid, force) {
  const c = E.prefs.get(uid);
  if (c && !force && Date.now() - c.at < 60000) return c.v;
  const rows = await E.db.get('/notify_prefs?user_id=eq.' + encodeURIComponent(uid) + '&select=*');
  const v = rows[0] ? shapePrefs(rows[0]) : null;
  E.prefs.set(uid, { v, at: Date.now() }); if (E.prefs.size > 5000) E.prefs.clear();
  return v;
}
function shapePrefs(row) {
  const phone = normPhone(row.phone), ok = !!(phone && row.consent_at && row.enabled_at);
  const channels = []; if (ok && row.sms_on) channels.push('sms'); if (ok && row.wa_on) channels.push('whatsapp');
  return { uid: row.user_id, phone, channels, since: ok ? Date.parse(row.enabled_at) || 0 : 0, tz: row.tz || 'Africa/Nairobi', rules: mergeRules(row.rules) };
}

/* ------------------------------------------------------------------ the one place that records and sends a message */
// opt: { uid, prefs, channel, event, key, text, critical }  -> 'sent' | 'failed' | 'dry_run' | 'skipped' | 'duplicate'
async function deliver(E, o) {
  const mode = MODE(); if (mode === 'off') return 'off';
  const dk = o.key + ':' + o.channel;
  if (E.seen.has(dk)) return 'duplicate';
  const now = Date.now(), lp = localParts(now, o.prefs.tz);
  const body = o.channel === 'sms' ? wrapSms(o.text) : o.text;
  const row = { user_id: o.uid, channel: o.channel, event: o.event, to_hint: maskPhone(o.prefs.phone), body, status: 'queued', dedupe_key: dk, campaign_id: o.campaign || null };
  let skip = '';
  const ck = o.uid + ':' + o.channel + ':' + lp.date, used = E.counts.get(ck) || 0;
  if (!o.critical && inQuiet(o.prefs.rules.quiet, lp.hour)) skip = 'quiet hours';
  else if (!o.bypassCap && used >= CAP()) skip = 'daily message limit reached';
  if (skip) { row.status = 'skipped'; row.error = skip; }
  let rec;
  try { rec = await E.db.insertOnce(row); }        // the database decides if this alert was already handled (even by the other machine)
  catch (e) { throw e; }                           // database down: the key is NOT remembered, so a later upload can still send it
  E.seen.add(dk); if (E.seen.size > 20000) E.seen.clear();
  if (!rec) return 'duplicate';
  if (skip) return 'skipped';
  E.counts.set(ck, used + 1); if (E.counts.size > 20000) E.counts.clear();
  return finish(E, rec.id, o.channel, o.prefs.phone, body, mode, 0);
}
async function finish(E, id, channel, phone, body, mode, attempts) {
  let st, err = null, pid = null;
  if (mode === 'dry') st = 'dry_run';
  else { const r = await dispatch(channel, phone, body); st = r.ok ? 'sent' : 'failed'; err = r.ok ? null : r.error; pid = r.id || null; }
  await E.db.patch('/notify_outbox?id=eq.' + id, { status: st, error: err, provider_id: pid, attempts: attempts + 1, sent_at: iso(Date.now()) }).catch(e => console.error('notify: could not update log row', id, e.message));
  if (st === 'failed') console.error('notify: ' + channel + ' failed: ' + err);
  return st;
}

/* ------------------------------------------------------------------ 1. events seen in an upload */
function planFromSnapshot(snap, acct, balance, prefs, nowMs) {
  const R = prefs.rules, since = Math.max(prefs.since, nowMs - WINDOW_MS), out = [], cur = snap.currency;
  const at = s => (s ? Date.parse(s) : NaN);
  if (R.opened) for (const t of snap.open) { const a = at(t.opened_at); if (a >= since) out.push({ key: `open:${acct}:${t.ticket}`, event: 'opened', text: T.opened(t, cur, acct) }); }
  for (const t of snap.closed) {
    const a = at(t.closed_at); if (!(a >= since) || t.pnl == null) continue;
    if (R.big_loss.on && R.big_loss.amount > 0 && t.pnl <= -R.big_loss.amount) out.push({ key: `bigloss:${acct}:${t.ticket}`, event: 'big_loss', text: T.big_loss(t, cur, acct), critical: true });
    else if (R.closed === 'all' || (R.closed === 'losses' && t.pnl < 0)) out.push({ key: `close:${acct}:${t.ticket}`, event: 'closed', text: T.closed(t, cur, acct) });
  }
  if (R.daily_loss.on && balance > 0 && snap.closed.some(t => at(t.closed_at) >= since)) {   // only when something new just closed
    const day = localParts(nowMs, prefs.tz).date;
    const net = snap.closed.filter(t => t.closed_at && localParts(at(t.closed_at), prefs.tz).date === day).reduce((s, t) => s + (t.pnl || 0), 0), pct = -net / balance * 100;
    if (net < 0 && pct >= R.daily_loss.pct) out.push({ key: `dloss:${day}`, event: 'daily_loss', text: T.daily_loss(net, pct, R.daily_loss.pct, cur), critical: true, acctWide: true });
  }
  return out;
}
async function onIngest(E, uid, body) {
  if (MODE() === 'off') return;
  const prefs = await loadPrefs(E, uid); if (!prefs || !prefs.channels.length) return;
  const m = toMessage(body), now = Date.now(), off = portfolio.brokerOffsetMs(m.info.updated, now);
  if (off == null) return;                          // stale broker clock (market closed): nothing new can have happened
  const snap = portfolio.snapFromIngest(m.rows, m.info, now, off), bal = Number(m.info.balance) || 0;
  for (const ev of planFromSnapshot(snap, m.acct, bal, prefs, now))
    for (const ch of prefs.channels) await deliver(E, { uid, prefs, channel: ch, event: ev.event, key: uid + ':' + ev.key, text: ev.text, critical: ev.critical });
}

/* ------------------------------------------------------------------ 2. scheduled checks (daily summary, agent offline) */
function summaryFor(rows, info, tz, day, nowMs, off) {
  const snap = portfolio.snapFromIngest(rows, info, nowMs, off);
  const today = snap.closed.filter(t => t.closed_at && localParts(Date.parse(t.closed_at), tz).date === day);
  return { closed: today.length, wins: today.filter(t => t.pnl > 0).length, net: today.reduce((s, t) => s + (t.pnl || 0), 0), open: snap.open.length, floating: snap.open.reduce((s, t) => s + (t.floating || 0), 0), cur: snap.currency };
}
async function sweep(E) {
  if (MODE() === 'off') return;
  const rows = await E.db.get('/notify_prefs?or=(sms_on.eq.true,wa_on.eq.true)&select=*&limit=1000'), now = Date.now();
  for (const row of rows) {
    const prefs = shapePrefs(row); E.prefs.set(prefs.uid, { v: prefs, at: now });
    if (!prefs.channels.length) continue;
    const R = prefs.rules, lp = localParts(now, prefs.tz);
    const sumKey = prefs.uid + ':sum:' + lp.date + ':' + prefs.channels[0];
    const wantSum = R.daily_summary.on && lp.hour >= R.daily_summary.hour && !E.seen.has(sumKey);
    if (!wantSum && !R.offline.on) continue;
    const accts = await E.db.get('/mt_accounts?user_id=eq.' + encodeURIComponent(prefs.uid) + '&select=acct,info,csv,beat_at,state&limit=10');
    if (wantSum) {
      let tot = { closed: 0, wins: 0, net: 0, open: 0, floating: 0, cur: '' };
      for (const a of accts) {
        const info = a.info || {}, off = portfolio.brokerOffsetMs(info.updated, now); if (off == null) continue;
        const s = summaryFor(rowsFromCsv(a.csv || ''), info, prefs.tz, lp.date, now, off);
        tot.closed += s.closed; tot.wins += s.wins; tot.net += s.net; tot.open += s.open; tot.floating += s.floating; tot.cur = tot.cur || s.cur;
      }
      if (tot.closed || tot.open) for (const ch of prefs.channels) await deliver(E, { uid: prefs.uid, prefs, channel: ch, event: 'daily_summary', key: prefs.uid + ':sum:' + lp.date, text: T.daily_summary(lp.date, tot) });
      else prefs.channels.forEach(ch => E.seen.add(prefs.uid + ':sum:' + lp.date + ':' + ch));
    }
    if (R.offline.on) for (const a of accts) {
      const beat = Date.parse(a.beat_at), mins = Math.round((now - beat) / MIN);
      if (!(beat > 0) || a.state === 'closed' || mins < R.offline.mins || now - beat > DAY) continue;
      for (const ch of prefs.channels) await deliver(E, { uid: prefs.uid, prefs, channel: ch, event: 'offline', key: prefs.uid + ':off:' + a.acct + ':' + a.beat_at, text: T.offline(a.acct, mins), critical: true });
    }
  }
}
function start(E) {
  if (MODE() === 'off' || E.timer) return;
  E.timer = setInterval(() => { sweep(E).catch(e => console.error('notify sweep:', e.message)); }, MIN);
  if (E.timer.unref) E.timer.unref();
  console.log('notifications: mode ' + MODE());
}

/* ------------------------------------------------------------------ 3. endpoints used by the website */
async function readJson(req, max) {
  return new Promise((ok, no) => { const c = []; let n = 0; req.on('data', d => { n += d.length; if (n > max) { no(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else c.push(d); }); req.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString('utf8') || '{}')); } catch (e) { no(Object.assign(new Error('invalid JSON'), { code: 400 })); } }); req.on('error', no); });
}
async function bearerUser(E, req) {
  const auth = String(req.headers.authorization || ''); if (!/^Bearer\s+\S+/i.test(auth)) return null;
  const r = await F(E.opts.url + '/auth/v1/user', { headers: { apikey: String(req.headers.apikey || E.opts.serviceKey), Authorization: auth }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) return null; const u = await r.json(); return u && u.id ? { id: u.id } : null;
}
async function isAdmin(E, uid) { const r = await E.db.get('/profiles?id=eq.' + encodeURIComponent(uid) + '&select=role,disabled'); return !!(r[0] && r[0].role === 'admin' && !r[0].disabled); }
const hit = (E, uid, max, perMs) => { const now = Date.now(), a = (E.tests.get(uid) || []).filter(t => now - t < perMs); if (a.length >= max) return false; a.push(now); E.tests.set(uid, a); return true; };

async function resend(E, user, id) {
  const rows = await E.db.get('/notify_outbox?id=eq.' + (+id || 0) + '&select=*');
  const row = rows[0]; if (!row) throw Object.assign(new Error('message not found'), { code: 404 });
  if (row.user_id !== user.id && !(await isAdmin(E, user.id))) throw Object.assign(new Error('not allowed'), { code: 403 });
  if (row.status !== 'failed' && row.status !== 'dry_run') throw Object.assign(new Error('only failed messages can be sent again'), { code: 409 });
  if (row.attempts >= 5) throw Object.assign(new Error('too many attempts'), { code: 429 });
  const prefs = await loadPrefs(E, row.user_id, true);
  if (!prefs || !prefs.channels.includes(row.channel)) throw Object.assign(new Error('the user has switched this channel off'), { code: 409 });
  const st = await finish(E, row.id, row.channel, prefs.phone, row.body, MODE(), row.attempts || 0);
  return { status: st };
}
async function broadcast(E, user, b) {
  const text = String(b.body || '').trim().replace(/\s+/g, ' ').slice(0, 320), title = String(b.title || '').slice(0, 80);
  const chans = (Array.isArray(b.channels) ? b.channels : []).filter(c => c === 'sms' || c === 'whatsapp');
  if (text.length < 5) throw Object.assign(new Error('write a message first'), { code: 400 });
  if (!chans.length) throw Object.assign(new Error('choose SMS and/or WhatsApp'), { code: 400 });
  const rows = (await E.db.get('/notify_prefs?or=(sms_on.eq.true,wa_on.eq.true)&select=*&limit=1000')).map(shapePrefs).filter(p => p.rules.announcements === true);
  const targets = []; rows.forEach(p => chans.forEach(ch => { if (p.channels.includes(ch)) targets.push({ p, ch }); }));
  const camp = (await E.db.post('/notify_campaigns', { created_by: user.id, title, body: text, channels: chans, total: targets.length }))[0];
  let sent = 0, failed = 0;
  for (const t of targets) {                       // one by one: simple, and gentle on the provider
    const r = await deliver(E, { uid: t.p.uid, prefs: t.p, channel: t.ch, event: 'broadcast', key: 'camp:' + camp.id + ':' + t.p.uid, text, critical: false, bypassCap: false, campaign: camp.id });
    if (r === 'sent' || r === 'dry_run') sent++; else if (r === 'failed') failed++;
  }
  await E.db.patch('/notify_campaigns?id=eq.' + camp.id, { sent, failed }).catch(() => {});
  return { campaign: camp.id, audience: targets.length, sent, failed };
}
async function handle(req, res, ctx) {
  const { E, send } = ctx, path = String(req.url || '').split('?')[0];
  if (!path.startsWith('/api/notify/')) return false;
  try {
    if (req.method === 'GET' && path === '/api/notify/config') { send(200, { mode: MODE(), sms: !!(process.env.AT_USERNAME && process.env.AT_API_KEY), whatsapp: !!(process.env.WA_TOKEN && process.env.WA_PHONE_ID) }); return true; }
    if (req.method !== 'POST') { send(404, { error: 'not found' }); return true; }
    if (MODE() === 'off') { send(501, { error: 'notifications are switched off on this relay (NOTIFY_MODE)' }); return true; }
    const user = await bearerUser(E, req); if (!user) { send(401, { error: 'sign in again' }); return true; }
    const b = await readJson(req, 2e4);
    if (path === '/api/notify/test') {
      if (!hit(E, user.id, 3, 3600e3)) { send(429, { error: 'only 3 test messages per hour' }); return true; }
      const prefs = await loadPrefs(E, user.id, true);
      if (!prefs || !prefs.channels.length) { send(409, { error: 'switch a channel on, add your number and tick the consent box first' }); return true; }
      const out = []; for (const ch of prefs.channels) out.push({ channel: ch, status: await deliver(E, { uid: user.id, prefs, channel: ch, event: 'test', key: 'test:' + user.id + ':' + Date.now(), text: T.test(), critical: true, bypassCap: true }) });
      send(200, { ok: true, results: out }); return true;
    }
    if (path === '/api/notify/resend') { send(200, Object.assign({ ok: true }, await resend(E, user, b.id))); return true; }
    if (path === '/api/notify/broadcast') {
      if (!(await isAdmin(E, user.id))) { send(403, { error: 'admins only' }); return true; }
      if (!hit(E, 'bc:' + user.id, 5, 3600e3)) { send(429, { error: 'too many broadcasts this hour' }); return true; }
      send(200, Object.assign({ ok: true }, await broadcast(E, user, b))); return true;
    }
    send(404, { error: 'not found' });
  } catch (e) {
    const code = e && e.code >= 400 && e.code < 600 ? e.code : 500;
    send(code, { error: code === 500 ? 'server error' : String(e.message) });
    if (code >= 500) console.error('notify:', path, e && e.message);
  }
  return true;
}

module.exports = { create, start, handle, onIngest, sweep, deliver, planFromSnapshot, mergeRules, normPhone, maskPhone, localParts, inQuiet, shapePrefs, T, _setFetch, MODE, DEFAULT_RULES };
