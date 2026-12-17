'use strict';
// All settings come from environment variables. Secrets can also be given as NAME_FILE (Docker secrets).
const fs = require('fs');
const fail = (m) => { console.error('Configuration error: ' + m); process.exit(1); };
const env = (name, def) => {
  const f = process.env[name + '_FILE'];
  if (f) { try { return fs.readFileSync(f, 'utf8').trim(); } catch (e) { fail(`${name}_FILE (${f}) could not be read`); } }
  const v = process.env[name];
  return v !== undefined && v !== '' ? v.trim() : def;
};
const need = (name) => { const v = env(name); if (!v) fail(`${name} is required (see docs/DOCKER.md)`); return v; };
const list = (name) => (env(name, '') || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

const BASE_URL = need('BASE_URL').replace(/\/+$/, '');
let u; try { u = new URL(BASE_URL); } catch (e) { fail('BASE_URL must be a full URL such as https://time.example.com'); }
const secure = u.protocol === 'https:';
if (!secure && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) fail('BASE_URL must use https:// (http is only allowed for localhost)');

module.exports = {
  PORT: parseInt(env('PORT', '8787'), 10),
  HOST: env('HOST', '0.0.0.0'),
  BASE_URL, ORIGIN: u.origin, HOSTNAME: u.host, SECURE: secure,
  TENANT: need('ENTRA_TENANT_ID'),
  CLIENT_ID: need('ENTRA_CLIENT_ID'),
  CLIENT_SECRET: need('ENTRA_CLIENT_SECRET'),
  AUTHORITY: env('ENTRA_AUTHORITY', 'https://login.microsoftonline.com').replace(/\/+$/, ''),
  AZ_SCOPE: env('AZ_SCOPE', '499b84ac-1321-427f-aa17-267ca6975798/user_impersonation'),
  AZ_BASE: env('AZ_BASE', 'https://dev.azure.com/').replace(/\/?$/, '/'),
  TOKEN_KEY: need('TOKEN_KEY'),
  DB_URL: env('DB_URL', 'sqlite:/data/sprinttimer.db'),
  ADMIN_EMAILS: list('ADMIN_EMAILS'),
  ALLOWED_USERS: list('ALLOWED_USERS'),
  ALLOWED_ORGS: list('ALLOWED_ORGS'),
  SESSION_HOURS: parseFloat(env('SESSION_HOURS', '12')),
  TRUST_PROXY: env('TRUST_PROXY', '0') === '1',
  MAX_STATE_BYTES: Math.floor(parseFloat(env('MAX_STATE_MB', '20')) * 1048576),
  CLIENT_FILE: env('CLIENT_FILE', [require('path').join(__dirname, '..', 'public', 'index.html'), require('path').join(__dirname, '..', '..', 'index.html')].find((x) => fs.existsSync(x))),
  fail
};
