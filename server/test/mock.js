'use strict';
// Mock of Microsoft Entra ID (authorize, token, keys) and the Azure DevOps REST API, for tests only.
const http = require('http'), crypto = require('crypto');
const TENANT = 'tenant-1', CLIENT = 'client-1', SECRET = 'secret-1';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const USERS = { alice: { oid: 'oid-alice', name: 'Alice Test', email: 'alice@x.com' }, bob: { oid: 'oid-bob', name: 'Bob Test', email: 'bob@x.com' }, carol: { oid: 'oid-carol', name: 'Carol Test', email: 'carol@x.com' } };
const st = { next: 'alice', bad: null, codes: new Map(), refresh: new Map(), access: new Map(), n: 0, refreshCalls: 0, port: 0 };

function idToken(u, nonce, port) {
  const claims = { iss: `http://127.0.0.1:${port}/${TENANT}/v2.0`, aud: CLIENT, tid: TENANT, oid: u.oid, name: u.name, preferred_username: u.email, nonce, exp: Math.floor(Date.now() / 1000) + 3600, nbf: Math.floor(Date.now() / 1000) - 10 };
  if (st.bad === 'aud') claims.aud = 'other';
  if (st.bad === 'nonce') claims.nonce = 'zzz';
  if (st.bad === 'tid') claims.tid = 'other-tenant';
  const body = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' }) + '.' + b64(claims);
  const sig = crypto.sign('RSA-SHA256', Buffer.from(body), st.bad === 'sig' ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey : privateKey);
  return body + '.' + sig.toString('base64url');
}
function issue(key, nonce, port) {
  const u = USERS[key], n = ++st.n, at = `at-${key}-${n}`, rt = `rt-${key}-${n}`;
  st.access.set(at, key); st.refresh.set(rt, key);
  return { access_token: at, refresh_token: rt, id_token: nonce ? idToken(u, nonce, port) : undefined, expires_in: 3600, token_type: 'Bearer' };
}
function start(port) {
  st.port = port;
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    const out = (c, o, h = {}) => { res.writeHead(c, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
    let body = ''; for await (const c of req) body += c;
    if (p.startsWith('/__')) { // test control
      if (p === '/__next') st.next = url.searchParams.get('u');
      if (p === '/__bad') st.bad = url.searchParams.get('m') || null;
      if (p === '/__revoke') for (const [k, v] of st.refresh) if (v === url.searchParams.get('u')) st.refresh.delete(k);
      if (p === '/__stats') return out(200, { refreshCalls: st.refreshCalls });
      return out(200, { ok: true });
    }
    if (p === `/${TENANT}/discovery/v2.0/keys`) return out(200, { keys: [jwk] });
    if (p === `/${TENANT}/oauth2/v2.0/authorize`) {
      const q = url.searchParams; if (q.get('client_id') !== CLIENT || q.get('code_challenge_method') !== 'S256' || !/user_impersonation/.test(q.get('scope'))) return out(400, { error: 'bad_request' });
      const code = 'code-' + crypto.randomBytes(6).toString('hex'); st.codes.set(code, { user: st.next, challenge: q.get('code_challenge'), nonce: q.get('nonce'), redirect: q.get('redirect_uri') });
      res.writeHead(302, { Location: q.get('redirect_uri') + '?code=' + code + '&state=' + encodeURIComponent(q.get('state')) }); return res.end();
    }
    if (p === `/${TENANT}/oauth2/v2.0/token`) {
      const f = new URLSearchParams(body);
      if (f.get('client_id') !== CLIENT || f.get('client_secret') !== SECRET) return out(401, { error: 'invalid_client' });
      if (f.get('grant_type') === 'authorization_code') {
        const c = st.codes.get(f.get('code')); st.codes.delete(f.get('code'));
        if (!c || c.redirect !== f.get('redirect_uri') || crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') !== c.challenge) return out(400, { error: 'invalid_grant' });
        return out(200, issue(c.user, c.nonce, port));
      }
      if (f.get('grant_type') === 'refresh_token') {
        st.refreshCalls++; const u = st.refresh.get(f.get('refresh_token'));
        if (!u) return out(400, { error: 'invalid_grant' });
        st.refresh.delete(f.get('refresh_token')); const r = issue(u, null, port); delete r.id_token; return out(200, r);
      }
    }
    const m = /^\/devops\/([^/]+)\/(.*)$/.exec(p);
    if (m) {
      const a = /^Bearer (.+)$/.exec(req.headers.authorization || ''), u = a && st.access.get(a[1]);
      if (!u) return out(401, { message: 'unauthorized' });
      if (m[2].startsWith('_apis/connectionData')) return out(200, { authenticatedUser: { providerDisplayName: USERS[u].name } });
      return out(200, { org: m[1], path: m[2], user: u, method: req.method, body });
    }
    out(404, { error: 'not found' });
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)));
}
module.exports = { start, TENANT, CLIENT, SECRET, USERS };
if (require.main === module) start(9100).then(() => console.log('mock on 9100'));
