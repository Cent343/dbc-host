// Apiwap WhatsApp gateway (https://docs.apiwap.com). Sends from the WhatsApp account linked (QR scan) to your Apiwap instance.
// Free-form text, no Meta templates. No delivery webhooks are documented, so status is only sent/failed.
// Fly.io secrets:  fly secrets set APIWAP_KEY=your_api_key -a dbcx-relay-2026
// Optional:        APIWAP_BASE (default https://api.apiwap.com/api/v1)
const BASE = (process.env.APIWAP_BASE || 'https://api.apiwap.com/api/v1').replace(/\/+$/, '');

const configured = () => !!process.env.APIWAP_KEY;

// phone: any format with country code ("254712345678", "+254 712 345 678"); returns +E.164
const normalize = (p) => '+' + String(p || '').replace(/\D/g, '');

// Resolves { ok, status: 'sent' | 'failed', error?, raw? }. Never throws.
async function sendWhatsApp(phone, text) {
  if (!configured()) return { ok: false, status: 'failed', error: 'APIWAP_KEY is not set on the relay' };
  const to = normalize(phone);
  if (to.length < 9) return { ok: false, status: 'failed', error: 'Invalid phone number' };
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 20000);
    const r = await fetch(BASE + '/whatsapp/send-message', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.APIWAP_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: to, message: String(text).slice(0, 4000), type: 'text' }),
      signal: ctl.signal,
    });
    clearTimeout(t);
    const raw = await r.text();
    let j = {}; try { j = JSON.parse(raw); } catch (_) {}
    const msg = String(j.message || j.error || raw || '').slice(0, 300);
    if (r.ok && /success/i.test(msg || 'success')) return { ok: true, status: 'sent', raw: msg };
    return { ok: false, status: 'failed', error: msg || ('HTTP ' + r.status) };
  } catch (e) {
    return { ok: false, status: 'failed', error: e.name === 'AbortError' ? 'Apiwap timed out' : String(e.message || e) };
  }
}

// Is this number on WhatsApp? Returns true / false, or null if the check itself failed (then just try sending).
async function checkNumber(phone) {
  if (!configured()) return null;
  try {
    const r = await fetch(BASE + '/whatsapp/check-number', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.APIWAP_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: normalize(phone) }),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok && typeof j.status === 'boolean' ? j.status : null;
  } catch (_) { return null; }
}

module.exports = { configured, sendWhatsApp, checkNumber, normalize };
