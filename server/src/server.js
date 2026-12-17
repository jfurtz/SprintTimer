'use strict';
const http = require('http'), fs = require('fs'), crypto = require('crypto');
const cfg = require('./config');
const vault = require('./vault')(cfg.TOKEN_KEY);
const auth = require('./auth');
const dbm = require('./db');

let db, CLIENT_HTML = '';
const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rnd = (n = 32) => crypto.randomBytes(n).toString('base64url');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const isAdmin = (u) => !!(u && u.email && cfg.ADMIN_EMAILS.includes(u.email.toLowerCase()));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function audit(userId, action, detail) {
  try { await db.run('INSERT INTO audit(id,ts,user_id,action,detail) VALUES (?,?,?,?,?)', [rnd(9), Date.now(), userId || null, action, detail ? String(detail).slice(0, 300) : null]); } catch (e) {}
}

// ---------- tiny rate limiter (per client address) ----------
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(); let h = hits.get(key);
  if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
  return ++h.n > max;
}
setInterval(() => { const n = Date.now(); for (const [k, h] of hits) if (h.reset < n) hits.delete(k); }, 60000).unref();

// ---------- http helpers ----------
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
};
if (cfg.SECURE) SEC_HEADERS['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
const send = (res, code, body, type = 'text/plain; charset=utf-8', extra = {}) => {
  const b = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': type, 'Content-Length': b.length, 'Cache-Control': 'no-store', ...extra }); res.end(b);
};
const json = (res, code, obj, extra) => send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8', extra);
const html = (res, code, body, extra) => send(res, code, body, 'text/html; charset=utf-8', extra);
const redirect = (res, to, extra = {}) => { res.writeHead(302, { ...SEC_HEADERS, Location: to, 'Cache-Control': 'no-store', ...extra }); res.end(); };
const readBody = (req, max) => new Promise((resolve, reject) => {
  const chunks = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > max) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))); req.on('error', reject);
});
const parseCookies = (h) => Object.fromEntries(String(h || '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), c.slice(i + 1)]; }));
const SID = cfg.SECURE ? '__Host-st_sid' : 'st_sid', LOGIN = cfg.SECURE ? '__Host-st_login' : 'st_login';
const cookie = (name, val, maxAge) => `${name}=${val}; Path=/; HttpOnly; SameSite=Lax${cfg.SECURE ? '; Secure' : ''}; Max-Age=${maxAge}`;
const clientIp = (req) => (cfg.TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';

const page = (title, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font:16px system-ui,sans-serif;background:#f4f6f9;color:#14171f;display:grid;place-items:center;min-height:100vh;margin:0}@media(prefers-color-scheme:dark){body{background:#12161c;color:#e6e8ec}.c{background:#1c2229!important;border-color:#2b333c!important}}.c{background:#fff;border:1px solid #e4e7ec;border-radius:14px;padding:32px;max-width:420px;text-align:center}h1{font-size:22px;margin:0 0 8px}p{color:#5b6472;margin:0 0 20px}a.b{display:inline-block;background:#0b6bcb;color:#fff;text-decoration:none;padding:10px 20px;border-radius:8px;font-weight:600}</style></head><body><div class="c">${body}</div></body></html>`;

// ---------- sessions ----------
async function getSession(req) {
  const id = parseCookies(req.headers.cookie)[SID]; if (!id) return null;
  const rows = await db.q('SELECT s.id,s.csrf,s.expires_at,s.created_at,u.id AS uid,u.name,u.email,u.enabled FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=?', [sha(id)]);
  const s = rows[0];
  if (!s || s.expires_at < Date.now() || !s.enabled) return null;
  const life = cfg.SESSION_HOURS * 3600e3;
  if (s.expires_at - Date.now() < life / 2 && Date.now() - s.created_at < 7 * 86400e3) { s.expires_at = Date.now() + life; await db.run('UPDATE sessions SET expires_at=? WHERE id=?', [s.expires_at, s.id]); }
  return { sid: s.id, csrf: s.csrf, user: { id: s.uid, name: s.name, email: s.email } };
}

// ---------- Azure DevOps tokens (encrypted at rest) ----------
async function saveTokens(uid, t) {
  const now = Date.now(), exp = now + Math.max(60, (t.expires_in || 3600) - 120) * 1000;
  const old = (await db.q('SELECT refresh_enc FROM credentials WHERE user_id=?', [uid]))[0];
  const refresh_enc = t.refresh_token ? vault.enc(t.refresh_token, uid) : old && old.refresh_enc;
  await db.run('INSERT INTO credentials(user_id,refresh_enc,access_enc,access_exp,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET refresh_enc=excluded.refresh_enc, access_enc=excluded.access_enc, access_exp=excluded.access_exp, updated_at=excluded.updated_at',
    [uid, refresh_enc, vault.enc(t.access_token, uid), exp, now]);
}
const inflight = new Map();
async function accessToken(uid) {
  const c = (await db.q('SELECT * FROM credentials WHERE user_id=?', [uid]))[0];
  if (!c || !c.refresh_enc) return null;
  if (c.access_enc && c.access_exp > Date.now()) { try { return vault.dec(c.access_enc, uid); } catch (e) {} }
  if (inflight.has(uid)) return inflight.get(uid);
  const p = (async () => {
    try { const t = await auth.refresh(vault.dec(c.refresh_enc, uid)); await saveTokens(uid, t); return t.access_token; }
    catch (e) {
      if (e.invalid || /ciphertext|auth/i.test(e.message)) { await db.run('DELETE FROM credentials WHERE user_id=?', [uid]); await audit(uid, 'devops_token_expired'); return null; }
      throw e;
    }
  })().finally(() => inflight.delete(uid));
  inflight.set(uid, p); return p;
}

// ---------- routes ----------
async function handle(req, res) {
  const ip = clientIp(req), url = new URL(req.url, cfg.ORIGIN), p = url.pathname;
  const host = String((cfg.TRUST_PROXY && req.headers['x-forwarded-host']) || req.headers.host || '').toLowerCase();
  if (p === '/healthz') return json(res, 200, { ok: true });
  if (host !== cfg.HOSTNAME.toLowerCase()) return send(res, 421, 'Wrong host name');
  if (limited('g:' + ip, 600, 60000)) return send(res, 429, 'Too many requests');

  if (p === '/login' || p === '/auth/callback' || p === '/signin') { if (limited('a:' + ip, 30, 60000)) return send(res, 429, 'Too many requests'); }

  if (p === '/signin') return html(res, 200, page('Sign in', '<h1>Sprint Time Tracker</h1><p>Sign in with your Microsoft work account.</p><a class="b" href="/login">Sign in with Microsoft</a>'));

  if (p === '/login') {
    const { verifier, challenge } = auth.pkce(), state = rnd(24), nonce = rnd(24);
    const c = vault.enc(JSON.stringify({ s: state, n: nonce, v: verifier, t: Date.now() }), 'login');
    return redirect(res, auth.authorizeUrl({ state, nonce, challenge }), { 'Set-Cookie': cookie(LOGIN, c, 600) });
  }

  if (p === '/auth/callback') {
    const clear = cookie(LOGIN, '', 0);
    try {
      if (url.searchParams.get('error')) throw Object.assign(new Error(url.searchParams.get('error_description') || url.searchParams.get('error')), { show: true });
      const raw = parseCookies(req.headers.cookie)[LOGIN]; if (!raw) throw new Error('Login session missing (cookies blocked or expired)');
      const l = JSON.parse(vault.dec(raw, 'login'));
      if (Date.now() - l.t > 600e3 || !safeEq(l.s, url.searchParams.get('state') || '')) throw new Error('Invalid state');
      const code = url.searchParams.get('code'); if (!code) throw new Error('Missing code');
      const t = await auth.exchangeCode(code, l.v);
      const c = await auth.verifyIdToken(t.id_token, l.n);
      const email = String(c.preferred_username || c.email || '').toLowerCase(), name = c.name || email || 'User';
      if (cfg.ALLOWED_USERS.length && !cfg.ALLOWED_USERS.includes(email) && !cfg.ADMIN_EMAILS.includes(email)) {
        await audit(c.oid, 'login_denied', email);
        return html(res, 403, page('Not allowed', '<h1>Access denied</h1><p>Your account is not on the list of allowed users. Ask the administrator.</p>'), { 'Set-Cookie': clear });
      }
      const now = Date.now(), uid = c.oid;
      await db.run('INSERT INTO users(id,tenant,name,email,enabled,created_at,last_login) VALUES (?,?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, email=excluded.email, last_login=excluded.last_login', [uid, c.tid, name, email, now, now]);
      const u = (await db.q('SELECT enabled FROM users WHERE id=?', [uid]))[0];
      if (!u.enabled) { await audit(uid, 'login_denied_disabled', email); return html(res, 403, page('Disabled', '<h1>Account disabled</h1><p>Your account has been disabled by the administrator.</p>'), { 'Set-Cookie': clear }); }
      await saveTokens(uid, t);
      const sid = rnd(32);
      await db.run('INSERT INTO sessions(id,user_id,csrf,created_at,expires_at) VALUES (?,?,?,?,?)', [sha(sid), uid, rnd(24), now, now + cfg.SESSION_HOURS * 3600e3]);
      await audit(uid, 'login', email);
      res.writeHead(302, { ...SEC_HEADERS, Location: '/', 'Cache-Control': 'no-store', 'Set-Cookie': [clear, cookie(SID, sid, Math.round(cfg.SESSION_HOURS * 3600))] }); return res.end();
    } catch (e) {
      log({ ev: 'login_failed', err: e.message });
      await audit(null, 'login_failed', e.message);
      return html(res, 400, page('Sign-in failed', `<h1>Sign-in failed</h1><p>${e.show ? esc(e.message) : 'Please try again.'}</p><a class="b" href="/login">Try again</a>`), { 'Set-Cookie': clear });
    }
  }

  const ses = await getSession(req);

  if (p === '/' || p === '/index.html' || p === '/admin') {
    if (!ses) return redirect(res, '/signin');
    if (p === '/admin') { if (!isAdmin(ses.user)) return send(res, 403, 'Forbidden'); return html(res, 200, ADMIN_HTML.split('__TOKEN__').join(ses.csrf)); }
    return html(res, 200, CLIENT_HTML.split('__TOKEN__').join(ses.csrf).split('__MU__').join('1'));
  }
  if (!p.startsWith('/api/')) return send(res, 404, 'Not found');

  // ---- API: needs a valid session and the CSRF token in X-Token ----
  if (!ses) return json(res, 401, { message: 'Not signed in' }, { 'X-Auth': 'login' });
  if (!safeEq(req.headers['x-token'] || '', ses.csrf)) return json(res, 403, { message: 'forbidden' });
  const mutating = req.method !== 'GET' && req.method !== 'HEAD';
  if (mutating && req.headers.origin && req.headers.origin !== cfg.ORIGIN) return json(res, 403, { message: 'bad origin' });
  const uid = ses.user.id;

  if (p === '/api/me') return json(res, 200, { name: ses.user.name, email: ses.user.email, admin: isAdmin(ses.user) });

  if (p === '/api/logout' && req.method === 'POST') {
    await db.run('DELETE FROM sessions WHERE id=?', [ses.sid]); await audit(uid, 'logout');
    return json(res, 200, { ok: true }, { 'Set-Cookie': cookie(SID, '', 0) });
  }

  if (p === '/api/state') {
    if (req.method === 'PUT') {
      const body = await readBody(req, cfg.MAX_STATE_BYTES);
      try { JSON.parse(body); } catch (e) { return json(res, 400, { message: 'invalid JSON' }); }
      await db.run('INSERT INTO user_state(user_id,data,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at', [uid, body, Date.now()]);
      return json(res, 200, { ok: true });
    }
    const r = (await db.q('SELECT data FROM user_state WHERE user_id=?', [uid]))[0];
    return send(res, 200, r ? r.data : '{}', 'application/json; charset=utf-8');
  }

  if (p === '/api/pat') { // kept for client compatibility: "has" means a DevOps token exists for this user
    if (req.method === 'POST') return json(res, 400, { message: 'Personal access tokens are not used here. You are connected with your Microsoft account.' });
    if (req.method === 'DELETE') { await db.run('DELETE FROM credentials WHERE user_id=?', [uid]); await audit(uid, 'devops_disconnect'); }
    const c = (await db.q('SELECT refresh_enc FROM credentials WHERE user_id=?', [uid]))[0];
    return json(res, 200, { has: !!(c && c.refresh_enc) });
  }

  if (p.startsWith('/api/az/')) {
    if (!['GET', 'POST', 'PATCH'].includes(req.method)) return json(res, 405, { message: 'method not allowed' });
    const rest = req.url.substring(8), m = /^([A-Za-z0-9._-]{1,100})\/([^?#]*)(\?.*)?$/.exec(rest);
    let dec = ''; try { dec = decodeURIComponent(m ? m[2] : ''); } catch (e) {}
    if (!m || /(^|[\\/])\.\.?([\\/]|$)/.test(dec) || dec.includes('\\')) return json(res, 400, { message: 'bad path' });
    if (cfg.ALLOWED_ORGS.length && !cfg.ALLOWED_ORGS.includes(m[1].toLowerCase())) return json(res, 403, { message: 'This DevOps organization is not allowed on this server' });
    if (limited('az:' + uid, 300, 60000)) return json(res, 429, { message: 'Too many requests' });
    const body = mutating ? await readBody(req, 5 * 1048576) : '';
    let token; try { token = await accessToken(uid); } catch (e) { return json(res, 502, { message: 'Could not refresh the Microsoft token' }); }
    if (!token) return json(res, 401, { message: 'DevOps sign-in expired. Sign in again.' });
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
    if (body) headers['Content-Type'] = (req.headers['content-type'] || 'application/json').split(';')[0];
    const r = await fetch(cfg.AZ_BASE + rest, { method: req.method, headers, body: body || undefined, signal: AbortSignal.timeout(60000), redirect: 'manual' });
    return send(res, r.status, Buffer.from(await r.arrayBuffer()), 'application/json; charset=utf-8');
  }

  // ---- admin API ----
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(ses.user)) return json(res, 403, { message: 'forbidden' });
    if (p === '/api/admin/users' && req.method === 'GET') {
      const rows = await db.q('SELECT u.id,u.name,u.email,u.enabled,u.created_at,u.last_login,(SELECT COUNT(*) FROM credentials c WHERE c.user_id=u.id AND c.refresh_enc IS NOT NULL) AS devops,(SELECT LENGTH(data) FROM user_state s WHERE s.user_id=u.id) AS bytes FROM users u ORDER BY u.name');
      return json(res, 200, rows.map((r) => ({ ...r, enabled: !!r.enabled, devops: !!+r.devops, bytes: +r.bytes || 0 })));
    }
    const m = /^\/api\/admin\/users\/([^/]+)(\/(enabled|disconnect))?$/.exec(p);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (m[3] === 'enabled' && req.method === 'POST') {
        const on = !!JSON.parse(await readBody(req, 1000) || '{}').enabled;
        if (id === uid && !on) return json(res, 400, { message: 'You cannot disable yourself' });
        await db.run('UPDATE users SET enabled=? WHERE id=?', [on ? 1 : 0, id]);
        if (!on) await db.run('DELETE FROM sessions WHERE user_id=?', [id]);
        await audit(uid, on ? 'admin_enable' : 'admin_disable', id); return json(res, 200, { ok: true });
      }
      if (m[3] === 'disconnect' && req.method === 'POST') { await db.run('DELETE FROM credentials WHERE user_id=?', [id]); await audit(uid, 'admin_disconnect', id); return json(res, 200, { ok: true }); }
      if (!m[2] && req.method === 'DELETE') {
        if (id === uid) return json(res, 400, { message: 'You cannot delete yourself' });
        await db.run('DELETE FROM sessions WHERE user_id=?', [id]); await db.run('DELETE FROM credentials WHERE user_id=?', [id]); await db.run('DELETE FROM user_state WHERE user_id=?', [id]); await db.run('DELETE FROM users WHERE id=?', [id]);
        await audit(uid, 'admin_delete_user', id); return json(res, 200, { ok: true });
      }
    }
    if (p === '/api/admin/audit' && req.method === 'GET') return json(res, 200, await db.q('SELECT a.ts,a.action,a.detail,u.email FROM audit a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.ts DESC LIMIT 200'));
  }
  return json(res, 404, { message: 'not found' });
}

const ADMIN_HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin - Sprint Time Tracker</title><style>body{font:14px system-ui,sans-serif;margin:24px;background:#f4f6f9;color:#14171f}@media(prefers-color-scheme:dark){body{background:#12161c;color:#e6e8ec}th,td{border-color:#2b333c!important}}table{border-collapse:collapse;width:100%;max-width:1000px}th,td{text-align:left;padding:8px;border-bottom:1px solid #e4e7ec}button{padding:4px 10px;margin-right:4px;cursor:pointer}h2{margin-top:32px}.mu{color:#5b6472}</style></head><body><p><a href="/">&larr; Back to the app</a></p><h1>Users</h1><table id="u"></table><h2>Recent activity</h2><table id="a"></table>
<script>const T="__TOKEN__",H={"X-Token":T,"Content-Type":"application/json"},E=s=>String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])),D=t=>t?new Date(t).toLocaleString():"-";
async function load(){const us=await(await fetch("/api/admin/users",{headers:H})).json();document.getElementById("u").innerHTML="<tr><th>Name</th><th>Email</th><th>Last login</th><th>Data</th><th>DevOps</th><th>Status</th><th></th></tr>"+us.map(u=>"<tr><td>"+E(u.name)+"</td><td>"+E(u.email)+"</td><td>"+D(u.last_login)+"</td><td>"+Math.round(u.bytes/1024)+" KB</td><td>"+(u.devops?"connected":"-")+"</td><td>"+(u.enabled?"active":"<b>disabled</b>")+"</td><td><button data-a='en' data-id='"+E(u.id)+"' data-on='"+(u.enabled?0:1)+"'>"+(u.enabled?"Disable":"Enable")+"</button><button data-a='dc' data-id='"+E(u.id)+"'>Disconnect DevOps</button><button data-a='del' data-id='"+E(u.id)+"'>Delete user and data</button></td></tr>").join("");
const au=await(await fetch("/api/admin/audit",{headers:H})).json();document.getElementById("a").innerHTML="<tr><th>Time</th><th>User</th><th>Event</th><th>Detail</th></tr>"+au.map(a=>"<tr><td>"+D(a.ts)+"</td><td>"+E(a.email)+"</td><td>"+E(a.action)+"</td><td class='mu'>"+E(a.detail)+"</td></tr>").join("")}
document.getElementById("u").onclick=async e=>{const b=e.target.closest("button");if(!b)return;const id=encodeURIComponent(b.dataset.id),a=b.dataset.a;if(a==="del"&&!confirm("Delete this user and all their saved time data?"))return;
if(a==="en")await fetch("/api/admin/users/"+id+"/enabled",{method:"POST",headers:H,body:JSON.stringify({enabled:b.dataset.on==="1"})});else if(a==="dc")await fetch("/api/admin/users/"+id+"/disconnect",{method:"POST",headers:H});else await fetch("/api/admin/users/"+id,{method:"DELETE",headers:H});load()};load();</script></body></html>`;

async function main() {
  db = await dbm.open(cfg.DB_URL);
  CLIENT_HTML = fs.readFileSync(cfg.CLIENT_FILE, 'utf8');
  setInterval(() => db.run('DELETE FROM sessions WHERE expires_at<?', [Date.now()]).catch(() => {}), 3600e3).unref();
  setInterval(() => db.run('DELETE FROM audit WHERE ts<?', [Date.now() - 180 * 86400e3]).catch(() => {}), 86400e3).unref();
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log({ ev: 'error', path: String(req.url).split('?')[0], err: String(e && e.message || e).replace(/[\r\n]+/g, ' ').slice(0, 200) });
      if (!res.headersSent) { try { json(res, e && e.status || 500, { message: e && e.status === 413 ? 'Request too large' : 'Server error' }); } catch (x) {} }
    });
  });
  server.requestTimeout = 120000; server.headersTimeout = 20000;
  server.listen(cfg.PORT, cfg.HOST, () => log({ ev: 'listening', url: cfg.BASE_URL, port: cfg.PORT, db: db.kind }));
  const stop = () => { server.close(() => db.close().finally(() => process.exit(0))); setTimeout(() => process.exit(0), 5000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
main().catch((e) => { console.error('Could not start: ' + e.message); process.exit(1); });
