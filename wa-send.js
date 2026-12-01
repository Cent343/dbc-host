// Sends the reset code over WhatsApp using whatever the relay already has:
//   1. Meta WhatsApp Cloud API (WA_TOKEN + WA_PHONE_ID: the same settings alerts use)  -> sent with an approved template
//   2. Apiwap (APIWAP_KEY)                                                              -> free-form text
// Force one with WA_RESET_PROVIDER=meta or apiwap. Default: Meta if it is set up, otherwise Apiwap.
// Meta only allows template messages to people who have not messaged you in the last 24 h, so the code goes in a template:
//   WA_RESET_TEMPLATE  (default: WA_TEMPLATE, then dbc_alert). It must have ONE body variable; the whole sentence is put in it.
//   WA_RESET_LANG      (default: WA_LANG, then en)
const apiwap = require('./apiwap');
const env = (k, d = '') => process.env[k] || d;

const metaReady = () => !!(env('WA_TOKEN') && env('WA_PHONE_ID'));
function provider() {
  const want = env('WA_RESET_PROVIDER').toLowerCase();
  if (want === 'meta') return metaReady() ? 'meta' : null;
  if (want === 'apiwap') return apiwap.configured() ? 'apiwap' : null;
  return metaReady() ? 'meta' : apiwap.configured() ? 'apiwap' : null;
}
const configured = () => !!provider();

async function sendMeta(phone, code) {
  // one line, no new lines or tabs (Meta rejects them inside template variables)
  const text = 'Your password reset code is ' + code + '. It expires in 10 minutes. Never share this code. If you did not ask for it, ignore this message.';
  const body = { messaging_product: 'whatsapp', to: String(phone).replace(/\D/g, ''), type: 'template',
    template: { name: env('WA_RESET_TEMPLATE') || env('WA_TEMPLATE') || 'dbc_alert', language: { code: env('WA_RESET_LANG') || env('WA_LANG') || 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text }] }] } };
  try {
    const r = await fetch('https://graph.facebook.com/' + env('WA_API_VERSION', 'v21.0') + '/' + encodeURIComponent(env('WA_PHONE_ID')) + '/messages', {
      method: 'POST', headers: { Authorization: 'Bearer ' + env('WA_TOKEN'), 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => null);
    if (r.ok && j && j.messages && j.messages[0]) return { ok: true, status: 'sent' };
    return { ok: false, status: 'failed', error: String((j && j.error && j.error.message) || ('HTTP ' + r.status)).slice(0, 200) };
  } catch (e) { return { ok: false, status: 'failed', error: e && e.name === 'TimeoutError' ? 'WhatsApp timed out' : String((e && e.message) || e).slice(0, 200) }; }
}

// Resolves { ok, status, error? }. Never throws.
async function sendCode(phone, code) {
  const p = provider();
  if (p === 'meta') return sendMeta(phone, code);
  if (p === 'apiwap') return apiwap.sendWhatsApp(phone, 'Dabanks Capital: your password reset code is ' + code + '. It expires in 10 minutes. Never share this code. If you did not ask for it, ignore this message.');
  return { ok: false, status: 'failed', error: 'No WhatsApp sender is set up on the relay (WA_TOKEN + WA_PHONE_ID, or APIWAP_KEY)' };
}
module.exports = { configured, provider, sendCode };
