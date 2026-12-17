'use strict';
// Microsoft Entra ID (Azure AD) sign-in: authorization code flow with PKCE, ID token validation, token refresh.
const crypto = require('crypto');
const cfg = require('./config');

const base = `${cfg.AUTHORITY}/${cfg.TENANT}`;
const ISSUER = `${base}/v2.0`;
const SCOPE = `openid profile email offline_access ${cfg.AZ_SCOPE}`;
const b64u = (b) => Buffer.from(b).toString('base64url');

const pkce = () => { const verifier = b64u(crypto.randomBytes(48)); return { verifier, challenge: b64u(crypto.createHash('sha256').update(verifier).digest()) }; };

const authorizeUrl = ({ state, nonce, challenge }) => `${base}/oauth2/v2.0/authorize?` + new URLSearchParams({
  client_id: cfg.CLIENT_ID, response_type: 'code', redirect_uri: cfg.BASE_URL + '/auth/callback', response_mode: 'query',
  scope: SCOPE, state, nonce, code_challenge: challenge, code_challenge_method: 'S256'
});

async function tokenRequest(params) {
  const r = await fetch(`${base}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.CLIENT_ID, client_secret: cfg.CLIENT_SECRET, scope: SCOPE, ...params }),
    signal: AbortSignal.timeout(20000)
  });
  let j = {}; try { j = await r.json(); } catch (e) {}
  if (!r.ok || !j.access_token) {
    const e = new Error('Token request failed: ' + (j.error || r.status));
    e.invalid = j.error === 'invalid_grant' || j.error === 'interaction_required';
    throw e;
  }
  return j; // { access_token, refresh_token, id_token, expires_in }
}
const exchangeCode = (code, verifier) => tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: cfg.BASE_URL + '/auth/callback', code_verifier: verifier });
const refresh = (rt) => tokenRequest({ grant_type: 'refresh_token', refresh_token: rt });

// ---- ID token validation (RS256 against the tenant's published keys) ----
let jwks = { keys: [], at: 0 };
async function loadKeys(force) {
  if (!force && Date.now() - jwks.at < 3600e3 && jwks.keys.length) return;
  const r = await fetch(`${base}/discovery/v2.0/keys`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('Could not load signing keys');
  jwks = { keys: (await r.json()).keys || [], at: Date.now() };
}
async function verifyIdToken(idt, nonce) {
  const parts = String(idt || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url')), claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  if (header.alg !== 'RS256') throw new Error('Unexpected token algorithm');
  await loadKeys(false);
  let jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) { await loadKeys(true); jwk = jwks.keys.find((k) => k.kid === header.kid); }
  if (!jwk) throw new Error('Unknown signing key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('Bad token signature');
  const now = Date.now() / 1000;
  if (claims.iss !== ISSUER) throw new Error('Wrong issuer');
  if (claims.aud !== cfg.CLIENT_ID) throw new Error('Wrong audience');
  if (claims.tid !== cfg.TENANT) throw new Error('Wrong tenant');
  if (!(claims.exp > now - 60) || (claims.nbf && claims.nbf > now + 60)) throw new Error('Token expired');
  if (!nonce || claims.nonce !== nonce) throw new Error('Wrong nonce');
  if (!claims.oid) throw new Error('Missing user id');
  return claims;
}
module.exports = { pkce, authorizeUrl, exchangeCode, refresh, verifyIdToken };
