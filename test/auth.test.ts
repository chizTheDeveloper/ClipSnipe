import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DesktopHandoff, createSession, cookieFrom, isPublicRoute, readSession, verifyIdToken } from '../src/auth.ts';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const keys = { k1: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const now = 1_800_000_000;
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(claims: Record<string, unknown>, kid = 'k1', key = privateKey) {
  const h = b64({ alg: 'RS256', kid, typ: 'JWT' });
  const p = b64({ aud: 'rovekt-app', iss: 'https://securetoken.google.com/rovekt-app', sub: 'uid123', iat: now - 10, exp: now + 3600, auth_time: now - 10, email: 'a@b.co', email_verified: true, firebase: { sign_in_provider: 'password' }, ...claims });
  return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
}

test('a valid Firebase ID token is accepted', async () => {
  const u = await verifyIdToken(token({}), 'rovekt-app', now, keys);
  assert.equal(u.uid, 'uid123');
  assert.equal(u.email, 'a@b.co');
  assert.equal(u.provider, 'password');
});

test('forged, expired, wrong-project and wrong-issuer tokens are rejected', async () => {
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(verifyIdToken(token({}, 'k1', other), 'rovekt-app', now, keys), /signature/);
  await assert.rejects(verifyIdToken(token({ exp: now - 1 }), 'rovekt-app', now, keys), /expired/);
  await assert.rejects(verifyIdToken(token({ aud: 'someone-else' }), 'rovekt-app', now, keys), /another Firebase project/);
  await assert.rejects(verifyIdToken(token({ iss: 'https://evil.example' }), 'rovekt-app', now, keys), /issuer/);
  await assert.rejects(verifyIdToken(token({ sub: '' }), 'rovekt-app', now, keys), /no user/);
  await assert.rejects(verifyIdToken(token({}, 'unknown-kid'), 'rovekt-app', now, keys), /unknown key/);
  // tampered payload with the original signature
  const [h, , sig] = token({}).split('.');
  await assert.rejects(verifyIdToken(`${h}.${b64({ sub: 'admin', aud: 'rovekt-app' })}.${sig}`, 'rovekt-app', now, keys), /signature/);
});

test('session cookies are signed, expire, and cannot be edited', () => {
  const user = { uid: 'uid123', email: 'a@b.co', name: 'A', emailVerified: true, provider: 'password' };
  const s = createSession(user, now * 1000);
  assert.deepEqual(readSession(s.value, now * 1000), user);
  assert.equal(readSession(s.value, (now + s.maxAgeSec + 1) * 1000), null);
  const [body, mac] = s.value.split('.');
  const edited = Buffer.from(Buffer.from(body, 'base64url').toString().replace('uid123', 'uid999')).toString('base64url');
  assert.equal(readSession(`${edited}.${mac}`, now * 1000), null);
  assert.equal(readSession('garbage', now * 1000), null);
  assert.equal(cookieFrom(`a=1; rovekt_session=${encodeURIComponent(s.value)}; b=2`), s.value);
});

test('only the page and the sign-in handshake are public', () => {
  assert.ok(isPublicRoute('GET', '/'));
  assert.ok(isPublicRoute('POST', '/api/auth/session'));
  assert.ok(!isPublicRoute('GET', '/api/clips'));
  assert.ok(!isPublicRoute('GET', '/media/a/b/c.mp4'));
  assert.ok(!isPublicRoute('POST', '/api/config'));
});

test('desktop sign-in handoff: browser approves once, app claims once, codes expire', () => {
  const h = new DesktopHandoff(60_000);
  const user = { uid: 'u1', email: 'a@b.c', name: 'A', emailVerified: true, provider: 'google.com' };
  const code = h.start(0);
  assert.ok(code.length >= 40);
  assert.equal(h.claim(code, 1000), 'pending');
  assert.equal(h.claim('nope', 1000), 'expired');
  assert.equal(h.approve('nope', user, 1000), false);
  assert.ok(h.approve(code, user, 2000));
  assert.equal(h.approve(code, user, 2500), false); // can't be re-pointed at another account
  const s = h.claim(code, 3000);
  assert.ok(typeof s === 'object');
  assert.equal(readSession(s.value, 3000)?.uid, 'u1');
  assert.equal(h.claim(code, 3500), 'expired'); // single use
  const late = h.start(0);
  assert.equal(h.approve(late, user, 61_000), false);
  assert.ok(isPublicRoute('POST', '/api/auth/desktop/claim'));
  assert.ok(!isPublicRoute('POST', '/api/auth/desktop/approve'));
});
