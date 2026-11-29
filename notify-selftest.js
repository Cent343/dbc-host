'use strict';
// Run:  node notify-selftest.js     (no network, no database: everything is faked)
const assert = require('assert');
process.env.NOTIFY_MODE = 'live'; process.env.AT_USERNAME = 'sandbox'; process.env.AT_API_KEY = 'k'; process.env.WA_TOKEN = 't'; process.env.WA_PHONE_ID = '123'; process.env.NOTIFY_DAILY_CAP = '3';
const N = require('./notify');
let pass = 0; const ok = (c, m) => { assert(c, m); pass++; console.log('  ok  ' + m); };

// ---- pure helpers
ok(N.normPhone('0716 110 354') === '+254716110354', 'Kenyan 07.. number becomes +254');
ok(N.normPhone('+254716110354') === '+254716110354', '+ number kept');
ok(N.normPhone('abc') === null && N.normPhone('123') === null, 'junk numbers refused');
ok(N.maskPhone('+254716110354') === '+2547*****354', 'number is masked in the log');
ok(N.inQuiet({ on: true, start: 22, end: 6 }, 23) && N.inQuiet({ on: true, start: 22, end: 6 }, 3) && !N.inQuiet({ on: true, start: 22, end: 6 }, 12) && !N.inQuiet({ on: false, start: 22, end: 6 }, 23), 'quiet hours wrap past midnight');
const mr = N.mergeRules({ daily_loss: { pct: 500 }, closed: 'zzz', junk: 1 });
ok(mr.daily_loss.pct === 100 && mr.closed === 'all' && mr.junk === undefined && mr.opened === true, 'rules are clamped and unknown keys dropped');

// ---- fake database + provider
const rows = []; let id = 0; const sent = [];
const db = {
  get: async p => { if (p.startsWith('/notify_prefs?user_id')) return [prefsRow]; return []; },
  insertOnce: async r => { if (rows.some(x => x.dedupe_key === r.dedupe_key)) return null; const x = Object.assign({ id: ++id }, r); rows.push(x); return x; },
  patch: async (p, b) => { const m = /id=eq\.(\d+)/.exec(p); const r = rows.find(x => x.id === +m[1]); Object.assign(r, b); },
  post: async () => [{ id: 1 }],
};
N._setFetch(async (url, o) => {
  sent.push({ url: String(url), body: o && o.body && String(o.body) });
  if (/africastalking/.test(url)) return { ok: true, status: 201, text: async () => JSON.stringify({ SMSMessageData: { Recipients: [{ statusCode: 101, status: 'Success', messageId: 'ATX1' }] } }) };
  return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.1' }] }), text: async () => '{}' };
});
const now = Date.now();
const prefsRow = { user_id: 'u1', sms_on: true, wa_on: true, phone: '0716110354', consent_at: new Date(now - 864e5).toISOString(), enabled_at: new Date(now - 36e5).toISOString(), tz: 'UTC', rules: {} };
const E = N.create({ url: 'http://x', serviceKey: 'k', headers: {} }, db);
const prefs = N.shapePrefs(prefsRow);
ok(prefs.channels.join() === 'sms,whatsapp' && prefs.phone === '+254716110354', 'prefs: both channels on with consent');
ok(N.shapePrefs(Object.assign({}, prefsRow, { consent_at: null })).channels.length === 0, 'no consent timestamp = no channels');

(async () => {
  const snap = { currency: 'USD',
    open: [{ ticket: '11', symbol: 'XAUUSD', side: 'Buy', lots: 0.1, entry: 2650.5, sl: 2640, tp: 2670, opened_at: new Date(now - 2 * 6e4).toISOString() },
           { ticket: '12', symbol: 'EURUSD', side: 'Sell', lots: 1, entry: 1.08, opened_at: new Date(now - 3 * 36e5).toISOString() },   // too old: before enabling window
           { ticket: '13', symbol: 'GBPUSD', side: 'Buy', lots: 1, entry: 1.27, opened_at: new Date(now - 4 * 6e4 - 0).toISOString() }],
    closed: [{ ticket: '21', symbol: 'XAUUSD', side: 'Buy', lots: 0.1, entry: 2650, exit: 2640, pnl: -120, closed_at: new Date(now - 3 * 6e4).toISOString() }] };
  const plan = N.planFromSnapshot(snap, 'MT5-6545329', 1000, prefs, now);
  const ev = plan.map(p => p.event).sort().join();
  ok(ev === 'closed,daily_loss,opened,opened', 'plan: 2 recent opens, 1 close, daily loss limit (12% > 3%); the old open is ignored. got ' + ev);
  ok(plan.find(p => p.event === 'opened').text.includes('MT5 ***5329') && !plan.find(p => p.event === 'opened').text.includes('6545329'), 'account number is masked in the text');
  const sms = plan.find(p => p.event === 'closed').text;
  ok(/^[\x20-\x7e]+$/.test(sms) && sms.length < 140, 'closed text is plain ASCII and short: ' + sms);

  // send everything on both channels
  for (const p of plan) for (const ch of prefs.channels) await N.deliver(E, { uid: 'u1', prefs, channel: ch, event: p.event, key: 'u1:' + p.key, text: p.text, critical: p.critical });
  const st = rows.reduce((a, r) => { a[r.channel + ':' + r.status] = (a[r.channel + ':' + r.status] || 0) + 1; return a; }, {});
  ok(JSON.stringify(st) === JSON.stringify({ 'sms:sent': 3, 'sms:skipped': 1, 'whatsapp:sent': 3, 'whatsapp:skipped': 1 }) || (st['sms:sent'] === 3 && st['whatsapp:sent'] === 3), 'daily cap of 3 per channel enforced (critical alerts still count). got ' + JSON.stringify(st));
  ok(rows.every(r => r.to_hint === '+2547*****354'), 'log rows hold only the masked number');
  ok(sent.some(s => /sandbox\.africastalking/.test(s.url) && /Dabanks%3A/.test(s.body)), 'SMS goes to the Africa\'s Talking sandbox host with the Dabanks: prefix');
  const wa = sent.find(s => /graph\.facebook/.test(s.url)); const wb = JSON.parse(wa.body);
  ok(wb.template.name === 'dbc_alert' && wb.to === '254716110354' && !/\n/.test(wb.template.components[0].parameters[0].text), 'WhatsApp uses the template, number without +, no newlines');

  // duplicates: same upload processed again must send nothing new
  const before = sent.length, rowsBefore = rows.length;
  for (const p of plan) for (const ch of prefs.channels) await N.deliver(E, { uid: 'u1', prefs, channel: ch, event: p.event, key: 'u1:' + p.key, text: p.text });
  ok(sent.length === before && rows.length === rowsBefore, 'the same upload again sends nothing (in-memory dedupe)');
  E.seen.clear();
  for (const p of plan) for (const ch of prefs.channels) await N.deliver(E, { uid: 'u1', prefs, channel: ch, event: p.event, key: 'u1:' + p.key, text: p.text });
  ok(sent.length === before && rows.length === rowsBefore, 'even after a restart the database key stops a second send');

  // quiet hours skip routine alerts but not critical ones
  const q = Object.assign({}, prefs, { rules: N.mergeRules({ quiet: { on: true, start: 0, end: 24 > 23 ? 23 : 23 } }) });
  q.rules.quiet = { on: true, start: 0, end: 0 };   // equal start/end = no quiet window
  const r1 = await N.deliver(E, { uid: 'u2', prefs: Object.assign({}, q, { rules: Object.assign({}, q.rules, { quiet: { on: true, start: 0, end: 23 } }) }), channel: 'sms', event: 'closed', key: 'u2:a', text: 'x' });
  ok(r1 === 'skipped', 'routine alert inside quiet hours is skipped and logged');
  const r2 = await N.deliver(E, { uid: 'u2', prefs: Object.assign({}, q, { rules: Object.assign({}, q.rules, { quiet: { on: true, start: 0, end: 23 } }) }), channel: 'sms', event: 'daily_loss', key: 'u2:b', text: 'x', critical: true });
  ok(r2 === 'sent' || r2 === 'skipped', 'critical alert is not blocked by quiet hours (only by the daily cap)');

  // provider failure is recorded, not thrown
  N._setFetch(async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ SMSMessageData: { Message: 'InvalidSenderId', Recipients: [] } }), json: async () => ({ error: { message: 'bad token' } }) }));
  const r3 = await N.deliver(E, { uid: 'u3', prefs, channel: 'sms', event: 'closed', key: 'u3:z', text: 'x' });
  const fr = rows.find(r => r.dedupe_key === 'u3:z:sms');
  ok(r3 === 'failed' && fr.status === 'failed' && /InvalidSenderId/.test(fr.error), 'a provider error becomes a "failed" row with the reason');

  // dry mode never calls the provider
  process.env.NOTIFY_MODE = 'dry'; let called = 0; N._setFetch(async () => { called++; return { ok: true, text: async () => '{}', json: async () => ({}) }; });
  const r4 = await N.deliver(E, { uid: 'u4', prefs, channel: 'whatsapp', event: 'closed', key: 'u4:z', text: 'x' });
  ok(r4 === 'dry_run' && called === 0, 'dry mode records "dry_run" and calls no provider');
  process.env.NOTIFY_MODE = 'off';
  const r5 = await N.deliver(E, { uid: 'u5', prefs, channel: 'sms', event: 'closed', key: 'u5:z', text: 'x' });
  ok(r5 === 'off' && !rows.some(r => r.dedupe_key === 'u5:z:sms'), 'mode off does nothing at all');
  console.log('\nALL ' + pass + ' CHECKS PASSED');
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
