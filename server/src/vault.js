'use strict';
// AES-256-GCM encryption for tokens at rest. The key lives only in the environment / a Docker secret, never in the database.
const crypto = require('crypto');
function parseKey(s) {
  let b = /^[0-9a-fA-F]{64}$/.test(s) ? Buffer.from(s, 'hex') : Buffer.from(s, 'base64');
  if (b.length !== 32) throw new Error('TOKEN_KEY must be 32 random bytes, base64 or hex encoded. Create one with: openssl rand -base64 32');
  return b;
}
module.exports = (keyString) => {
  const key = parseKey(keyString);
  // aad binds a ciphertext to its owner, so a value copied to another user's row will not decrypt
  const enc = (plain, aad) => {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(String(aad)));
    const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return 'v1.' + [iv, c.getAuthTag(), ct].map((x) => x.toString('base64url')).join('.');
  };
  const dec = (s, aad) => {
    const [v, iv, tag, ct] = String(s).split('.');
    if (v !== 'v1' || !ct) throw new Error('bad ciphertext');
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    d.setAAD(Buffer.from(String(aad))); d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  };
  return { enc, dec };
};
