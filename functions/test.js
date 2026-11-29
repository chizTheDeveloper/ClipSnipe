const test = require('node:test');
const assert = require('node:assert/strict');
const { tokenParams } = require('./index.js');

const v = 'a'.repeat(43);
test('broker: only the two Rovekt token calls, only for the local callback', () => {
  const ok = tokenParams({ grant_type: 'authorization_code', code: '4/0AbCdEf1234', code_verifier: v, redirect_uri: 'http://127.0.0.1:47821/api/youtube/callback' });
  assert.deepEqual(Object.keys(ok.params).sort(), ['code', 'code_verifier', 'grant_type', 'redirect_uri']);
  assert.ok(!('client_secret' in ok.params));
  assert.ok(tokenParams({ grant_type: 'refresh_token', refresh_token: '1//0abcdefghij' }).params);
  assert.match(tokenParams({ grant_type: 'authorization_code', code: '4/0AbCdEf1234', code_verifier: v, redirect_uri: 'https://evil.example/cb' }).error, /callback/);
  assert.match(tokenParams({ grant_type: 'authorization_code', code: '4/0AbCdEf1234', code_verifier: 'short', redirect_uri: 'http://127.0.0.1:3000/api/youtube/callback' }).error, /verifier/);
  assert.match(tokenParams({ grant_type: 'client_credentials' }).error, /unsupported/);
  assert.match(tokenParams(null).error, /unsupported/);
  assert.match(tokenParams({ grant_type: 'refresh_token' }).error, /refresh_token/);
});
