// Shared Supabase helpers for the relay (service role; never expose this key to the website).
const env = (k, d = '') => process.env[k] || d;
const base = () => env('SUPABASE_URL').replace(/\/+$/, '');
// Legacy JWT keys go in both headers; new-style sb_secret_ keys go in apikey only.
const keyHeaders = (key) => (/^eyJ/.test(key) ? { apikey: key, Authorization: 'Bearer ' + key } : { apikey: key });

async function sb(path, { method = 'GET', body, prefer } = {}) {
  const r = await fetch(base() + '/rest/v1/' + path, {
    method,
    headers: { ...keyHeaders(env('SUPABASE_SERVICE_KEY')), 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) {}
  if (!r.ok) throw new Error('Database ' + r.status + (j && j.message ? ': ' + j.message : ''));
  return j;
}

// Who is this signed-in user? (token from the website)
async function userFromToken(tok) {
  const key = env('SUPABASE_PUBLISHABLE_KEY') || env('SUPABASE_SERVICE_KEY');
  const r = await fetch(base() + '/auth/v1/user', { headers: { apikey: key, Authorization: 'Bearer ' + tok } });
  if (!r.ok) return null;
  const u = await r.json();
  return u && u.id ? u : null;
}

async function adminSetPassword(userId, password) {
  const r = await fetch(base() + '/auth/v1/admin/users/' + userId, {
    method: 'PUT',
    headers: { ...keyHeaders(env('SUPABASE_SERVICE_KEY')), 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (r.ok) return { ok: true };
  const j = await r.json().catch(() => ({}));
  return { ok: false, error: j.msg || j.message || j.error_description || 'Could not set the new password' };
}

module.exports = { env, sb, userFromToken, adminSetPassword };
