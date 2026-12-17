'use strict';
const { spawn } = require('child_process'), http = require('http'), fs = require('fs'), path = require('path');
const mock = require('./mock');
const MP = 9100, SP = 8788, B = `http://localhost:${SP}`, DB = '/tmp/stt-test.db', PG = process.env.TEST_PG_URL || '';
let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) pass++; else { fail++; console.log('FAIL', name, extra === undefined ? '' : extra); } };
const jar = () => ({ c: {} });
const cookies = (j, r) => { for (const sc of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) { const [kv, ...at] = sc.split(';'), i = kv.indexOf('='), k = kv.slice(0, i), v = kv.slice(i + 1); if (/Max-Age=0/i.test(at.join(';')) || v === '') delete j.c[k]; else j.c[k] = v; } };
const ck = (j) => Object.entries(j.c).map(([k, v]) => k + '=' + v).join('; ');
async function req(j, p, o = {}) { const r = await fetch(B + p, { redirect: 'manual', ...o, headers: { Cookie: ck(j), ...(o.headers || {}) } }); cookies(j, r); return r; }
async function login(j, user) {
  await fetch(`http://127.0.0.1:${MP}/__next?u=${user}`);
  let r = await req(j, '/login'); const auth = r.headers.get('location');
  const m = await fetch(auth, { redirect: 'manual' }); const cb = m.headers.get('location');
  r = await req(j, cb.replace(B, '')); return { r, auth, cb };
}
const csrfOf = async (j) => { const r = await req(j, '/'); const t = await r.text(); return { status: r.status, text: t, csrf: (/const TOKEN|let TOKEN="([^"]+)"/.exec(t) || [])[1] || (/TOKEN="([^"]+)"/.exec(t) || [])[1] }; };
const api = (j, csrf, p, o = {}) => req(j, p, { ...o, headers: { 'X-Token': csrf, 'Content-Type': 'application/json', ...(o.headers || {}) } });
const rawGet = (p, host) => new Promise((res) => http.get({ host: '127.0.0.1', port: SP, path: p, headers: { Host: host } }, (r) => { r.resume(); res(r.statusCode); }));

(async () => {
  try { fs.unlinkSync(DB); fs.unlinkSync(DB + '-wal'); fs.unlinkSync(DB + '-shm'); } catch (e) {}
  if (PG) { const { Client } = require('pg'); const c0 = new Client({ connectionString: PG }); await c0.connect(); await c0.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public'); await c0.end(); }
  const ms = await mock.start(MP);
  const env = { ...process.env, PORT: SP, HOST: '127.0.0.1', BASE_URL: B, ENTRA_TENANT_ID: mock.TENANT, ENTRA_CLIENT_ID: mock.CLIENT, ENTRA_CLIENT_SECRET: mock.SECRET, ENTRA_AUTHORITY: `http://127.0.0.1:${MP}`, AZ_BASE: `http://127.0.0.1:${MP}/devops/`,
    TOKEN_KEY: Buffer.alloc(32, 7).toString('base64'), DB_URL: PG || 'sqlite:' + DB, ADMIN_EMAILS: 'alice@x.com', ALLOWED_USERS: 'alice@x.com,bob@x.com', ALLOWED_ORGS: 'contoso,fabrikam', CLIENT_FILE: path.join(__dirname, '..', '..', 'index.html') };
  const sv = spawn('node', ['--disable-warning=ExperimentalWarning', path.join(__dirname, '..', 'src', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let slog = ''; sv.stdout.on('data', (d) => slog += d); sv.stderr.on('data', (d) => slog += d);
  for (let i = 0; i < 50; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch (e) {} await new Promise((r) => setTimeout(r, 100)); }

  // --- unauthenticated ---
  const a = jar(), b = jar();
  let r = await req(a, '/'); ok('root redirects to /signin', r.status === 302 && r.headers.get('location') === '/signin');
  r = await req(a, '/api/state'); ok('api needs login', r.status === 401 && r.headers.get('x-auth') === 'login');
  r = await req(a, '/signin'); ok('signin page', r.status === 200 && /Sign in with Microsoft/.test(await r.text()));
  r = await req(a, '/api/admin/users'); ok('admin api closed', r.status === 401);
  ok('security headers', (await req(a, '/signin')).headers.get('content-security-policy').includes("frame-ancestors 'none'"));
  ok('wrong host rejected', (await rawGet('/signin', 'evil.example.com')) === 421);

  // --- login flow ---
  let L = await login(a, 'alice');
  ok('authorize URL has PKCE+state+nonce', /code_challenge=/.test(L.auth) && /state=/.test(L.auth) && /nonce=/.test(L.auth) && /user_impersonation/.test(decodeURIComponent(L.auth)));
  ok('callback sets session cookie', L.r.status === 302 && L.r.headers.get('location') === '/' && !!a.c.st_sid, L.r.status);
  const A = await csrfOf(a);
  ok('app served with csrf + MU flag', A.status === 200 && !!A.csrf && A.text.includes('"1"==="1"') && !A.text.includes('__TOKEN__'));
  const sc = (await req(a, '/')).headers.get('set-cookie'); ok('no cookie on page', !sc);
  r = await api(a, A.csrf, '/api/me'); const me = await r.json(); ok('me', me.email === 'alice@x.com' && me.admin === true, JSON.stringify(me));
  ok('api without token = 403', (await req(a, '/api/me')).status === 403);
  ok('api wrong token = 403', (await api(a, 'nope', '/api/me')).status === 403);

  // --- per-user state ---
  r = await api(a, A.csrf, '/api/state'); ok('empty state', (await r.text()) === '{}');
  ok('save state', (await api(a, A.csrf, '/api/state', { method: 'PUT', body: JSON.stringify({ entries: [{ id: 1, min: 30 }], who: 'alice' }) })).status === 200);
  ok('invalid json rejected', (await api(a, A.csrf, '/api/state', { method: 'PUT', body: '{nope' })).status === 400);
  ok('cross-origin write rejected', (await api(a, A.csrf, '/api/state', { method: 'PUT', body: '{}', headers: { Origin: 'https://evil.example' } })).status === 403);
  L = await login(b, 'bob'); const Bc = await csrfOf(b);
  r = await api(b, Bc.csrf, '/api/state'); ok('bob does not see alice data', (await r.text()) === '{}');
  await api(b, Bc.csrf, '/api/state', { method: 'PUT', body: JSON.stringify({ who: 'bob' }) });
  r = await api(a, A.csrf, '/api/state'); ok('alice data intact', JSON.parse(await r.text()).who === 'alice');
  r = await api(a, A.csrf, '/api/state'); ok('alice state still has entries', JSON.parse(await r.text()).entries.length === 1);
  ok('bob csrf does not work for alice session', (await api(a, Bc.csrf, '/api/me')).status === 403);

  // --- DevOps proxy ---
  r = await api(a, A.csrf, '/api/pat'); ok('pat has=true after login', (await r.json()).has === true);
  ok('pat POST refused', (await api(a, A.csrf, '/api/pat', { method: 'POST', body: '{"pat":"x"}' })).status === 400);
  r = await api(a, A.csrf, '/api/az/contoso/_apis/connectionData?api-version=7.1-preview.1'); let j = await r.json();
  ok('proxy uses alice token', r.status === 200 && j.authenticatedUser.providerDisplayName === 'Alice Test', JSON.stringify(j));
  r = await api(b, Bc.csrf, '/api/az/fabrikam/_apis/connectionData'); j = await r.json(); ok('proxy uses bob token', j.authenticatedUser.providerDisplayName === 'Bob Test');
  r = await api(a, A.csrf, '/api/az/contoso/proj/_apis/wit/workitems/5?api-version=7.1', { method: 'PATCH', body: '[{"op":"add"}]', headers: { 'Content-Type': 'application/json-patch+json' } }); j = await r.json();
  ok('PATCH passes body', j.method === 'PATCH' && j.body.includes('"op"') && j.path.startsWith('proj/_apis/wit/workitems/5'), JSON.stringify(j));
  ok('org not on allow-list = 403', (await api(a, A.csrf, '/api/az/evilcorp/_apis/x')).status === 403);
  ok('path traversal blocked', (await api(a, A.csrf, '/api/az/contoso/..%2f..%2fadmin')).status === 400);
  const rawApi = (p) => new Promise((res) => http.get({ host: '127.0.0.1', port: SP, path: p, headers: { Host: 'localhost:' + SP, Cookie: ck(a), 'X-Token': A.csrf } }, (r) => { r.resume(); res(r.statusCode); }));
  ok('dotdot blocked (raw request)', (await rawApi('/api/az/contoso/a/../b')) === 400 && (await rawApi('/api/az/contoso/a/%2e%2e/b')) === 400 && (await rawApi('/api/az/contoso/a%5c..%5cb')) === 400);
  ok('DELETE not proxied', (await api(a, A.csrf, '/api/az/contoso/_apis/x', { method: 'DELETE' })).status === 405);

  // --- tokens encrypted at rest ---
  const raw = PG ? '' : fs.readFileSync(DB).toString('latin1') + (fs.existsSync(DB + '-wal') ? fs.readFileSync(DB + '-wal').toString('latin1') : '');
  ok('no plaintext tokens in database', !/rt-alice|at-alice|rt-bob|at-bob/.test(raw));
  let dbx;
  if (PG) { const { Client } = require('pg'); const cl = new Client({ connectionString: PG }); await cl.connect(); dbx = { prepare: (sql) => ({ all: () => [], run: (...p) => cl.query(sql.replace(/\?/g, () => '$1'), p) }), close: () => cl.end(), cl };
    const t = (await cl.query('SELECT refresh_enc FROM credentials')).rows; ok('postgres: tokens stored encrypted', t.length > 0 && t.every((x) => x.refresh_enc.startsWith('v1.') && !/rt-/.test(x.refresh_enc))); }
  else { const { DatabaseSync } = require('node:sqlite'); dbx = new DatabaseSync(DB);
  const ses = dbx.prepare('SELECT id FROM sessions').all(); ok('session ids are hashed', ses.every((s) => s.id.length === 64 && !Object.values(a.c).includes(s.id))); }

  // --- refresh ---
  await dbx.prepare('UPDATE credentials SET access_exp=0 WHERE user_id=?').run('oid-alice');
  const before = (await (await fetch(`http://127.0.0.1:${MP}/__stats`)).json()).refreshCalls;
  const par = await Promise.all([1, 2, 3].map(() => api(a, A.csrf, '/api/az/contoso/_apis/connectionData')));
  const after = (await (await fetch(`http://127.0.0.1:${MP}/__stats`)).json()).refreshCalls;
  ok('expired token refreshed, once for parallel calls', par.every((x) => x.status === 200) && after === before + 1, `${before}->${after}`);
  r = await api(a, A.csrf, '/api/az/contoso/_apis/connectionData'); ok('new token works', r.status === 200);
  await fetch(`http://127.0.0.1:${MP}/__revoke?u=alice`); await await dbx.prepare('UPDATE credentials SET access_exp=0 WHERE user_id=?').run('oid-alice');
  r = await api(a, A.csrf, '/api/az/contoso/_apis/connectionData'); ok('revoked refresh token -> 401', r.status === 401);
  r = await api(a, A.csrf, '/api/pat'); ok('pat has=false after revoke', (await r.json()).has === false);
  ok('app session still works after devops expiry', (await api(a, A.csrf, '/api/me')).status === 200);
  await login(a, 'alice'); const A2 = await csrfOf(a); ok('sign in again restores devops', (await (await api(a, A2.csrf, '/api/pat')).json()).has === true);
  A.csrf = A2.csrf;

  // --- login hardening ---
  const c = jar(); await fetch(`http://127.0.0.1:${MP}/__next?u=alice`);
  r = await req(c, '/login'); const m = await fetch(r.headers.get('location'), { redirect: 'manual' }); const cb = new URL(m.headers.get('location'));
  cb.searchParams.set('state', 'tampered'); r = await req(c, cb.pathname + cb.search); ok('wrong state rejected', r.status === 400 && !c.c.st_sid);
  r = await req(jar(), cb.pathname + '?code=abc&state=x'); ok('callback without login cookie rejected', r.status === 400);
  for (const mode of ['aud', 'nonce', 'tid', 'sig']) {
    await fetch(`http://127.0.0.1:${MP}/__bad?m=${mode}`); const d = jar(); const x = await login(d, 'alice'); ok(`bad id_token (${mode}) rejected`, x.r.status === 400 && !d.c.st_sid, x.r.status);
  }
  await fetch(`http://127.0.0.1:${MP}/__bad`);
  const e = jar(); const x = await login(e, 'carol'); ok('user not on allow-list gets 403', x.r.status === 403 && !e.c.st_sid);

  // --- admin ---
  ok('non-admin cannot use admin api', (await api(b, Bc.csrf, '/api/admin/users')).status === 403);
  ok('non-admin cannot open admin page', (await req(b, '/admin')).status === 403);
  r = await api(a, A.csrf, '/api/admin/users'); let us = await r.json(); ok('admin lists users', us.length === 2 && us.find((u) => u.email === 'bob@x.com').devops === true, JSON.stringify(us));
  ok('admin page', (await req(a, '/admin')).status === 200);
  ok('cannot disable self', (await api(a, A.csrf, '/api/admin/users/oid-alice/enabled', { method: 'POST', body: '{"enabled":false}' })).status === 400);
  ok('disable bob', (await api(a, A.csrf, '/api/admin/users/oid-bob/enabled', { method: 'POST', body: '{"enabled":false}' })).status === 200);
  ok('bob session dead after disable', (await api(b, Bc.csrf, '/api/me')).status === 401);
  const b2 = jar(); const bl = await login(b2, 'bob'); ok('disabled bob cannot log in', bl.r.status === 403 && !b2.c.st_sid);
  await api(a, A.csrf, '/api/admin/users/oid-bob/enabled', { method: 'POST', body: '{"enabled":true}' });
  const b3 = jar(); await login(b3, 'bob'); const B3 = await csrfOf(b3); ok('re-enabled bob keeps his data', JSON.parse(await (await api(b3, B3.csrf, '/api/state')).text()).who === 'bob');
  r = await api(a, A.csrf, '/api/admin/audit'); const au = await r.json(); ok('audit log has events', au.some((x) => x.action === 'login') && au.some((x) => x.action === 'admin_disable') && au.some((x) => x.action === 'login_failed'));
  ok('audit holds no tokens', !JSON.stringify(au).match(/rt-|at-/));
  ok('admin deletes bob', (await api(a, A.csrf, '/api/admin/users/oid-bob', { method: 'DELETE' })).status === 200);
  const b4 = jar(); await login(b4, 'bob'); const B4 = await csrfOf(b4); ok('deleted bob starts empty', (await (await api(b4, B4.csrf, '/api/state')).text()) === '{}');

  // --- logout ---
  ok('logout', (await api(a, A.csrf, '/api/logout', { method: 'POST' })).status === 200);
  ok('session dead after logout', (await api(a, A.csrf, '/api/me')).status === 401);
  ok('no secrets in server log', !/rt-|at-|secret-1/.test(slog), slog.slice(-300));

  sv.kill('SIGTERM'); ms.close(); await dbx.close();
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
