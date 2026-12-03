import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
const { hashPassword, verifyPassword, signSession, verifySession, validateUsername, validatePassword } = await import('../netlify/lib/auth.mjs');

test('passwords hash and verify; wrong password fails', async () => {
  const h = await hashPassword('correct horse battery');
  assert.ok(h.startsWith('s1$'));
  assert.equal(await verifyPassword('correct horse battery', h), true);
  assert.equal(await verifyPassword('wrong', h), false);
  assert.notEqual(h, await hashPassword('correct horse battery')); // salted
});

test('session tokens verify, expire and reject tampering', () => {
  const good = signSession({ u: 'abc', v: 0, exp: Date.now() + 60_000 });
  assert.equal(verifySession(good).u, 'abc');
  assert.equal(verifySession(signSession({ u: 'abc', v: 0, exp: Date.now() - 1 })), null);
  const [body, sig] = good.split('.');
  const forged = Buffer.from(JSON.stringify({ u: 'admin', v: 0, exp: Date.now() + 60_000 })).toString('base64url');
  assert.equal(verifySession(`${forged}.${sig}`), null);
  assert.equal(verifySession(`${body}.AAAA`), null);
  assert.equal(verifySession('garbage'), null);
});

test('username and password rules', () => {
  assert.throws(() => validateUsername('a'));
  assert.throws(() => validateUsername('has space'));
  assert.doesNotThrow(() => validateUsername('john.smith'));
  assert.throws(() => validatePassword('short'));
  assert.doesNotThrow(() => validatePassword('long enough pw'));
});
