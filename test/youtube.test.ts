import test from 'node:test';
import assert from 'node:assert/strict';
import { apiError, cleanPost } from '../src/youtube.ts';
import { lastAction } from '../src/labels.ts';

const now = Date.parse('2026-11-28T20:00:00Z');

test('post panel input is cleaned the way YouTube will judge it', () => {
  const p = cleanPost({ title: '  Loltyler1: "<Insane>"  Play ', description: 'a <b>x</b>', privacy: 'unlisted' as const, madeForKids: false }, now);
  assert.equal(p.title, 'Loltyler1: "Insane" Play');
  assert.equal(p.description, 'a bx/b');
  assert.equal(p.privacy, 'unlisted');
  assert.equal(p.madeForKids, false);
  assert.equal(cleanPost({ title: 'x', privacy: 'weird' as any }, now).privacy, 'public');
  assert.throws(() => cleanPost({ title: '   ' }, now), /title/);
  assert.throws(() => cleanPost({ title: 'x'.repeat(101) }, now), /100 characters/);
  assert.throws(() => cleanPost({ title: 'x', description: 'é'.repeat(2600) }, now), /5000 bytes/);
});

test('scheduling needs a real future time', () => {
  assert.equal(cleanPost({ title: 'x', publishAt: '2026-11-29T18:00:00Z' }, now).publishAt, '2026-11-29T18:00:00.000Z');
  assert.throws(() => cleanPost({ title: 'x', publishAt: '2026-11-28T19:00:00Z' }, now), /ahead/);
  assert.throws(() => cleanPost({ title: 'x', publishAt: 'tomorrow-ish' }, now), /valid date/);
});

test('YouTube API errors read as plain English', () => {
  assert.match(apiError({ error: { errors: [{ reason: 'quotaExceeded' }] } }, 403), /daily upload allowance/);
  assert.match(apiError({ error: { errors: [{ reason: 'youtubeSignupRequired' }] } }, 401), /no YouTube channel/);
  assert.equal(apiError({ error: { message: 'Something odd' } }, 400), 'Something odd');
  assert.match(apiError({}, 500), /HTTP 500/);
});

test('posting a clip counts as feedback; the latest action wins', () => {
  assert.equal(lastAction({ downloaded: '2026-11-28T10:00:00Z', posted: '2026-11-28T11:00:00Z' }), 'posted');
  assert.equal(lastAction({ posted: '2026-11-28T11:00:00Z', deleted: '2026-11-28T12:00:00Z' }), 'deleted');
  assert.equal(lastAction({ downloaded: '2026-11-28T10:00:00Z' }), 'downloaded');
  assert.equal(lastAction({}), undefined);
});

test('.env values are read the way people paste them', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { readEnvFile } = await import('../src/youtube.ts');
  const f = path.join(os.tmpdir(), `rovekt-env-${process.pid}.env`);
  fs.writeFileSync(f, '# comment\r\nYOUTUBE_CLIENT_ID=123-abc.apps.googleusercontent.com\r\nYOUTUBE_CLIENT_SECRET = "GOCSPX-x y"\nexport OTHER=1 # note\nBROKEN LINE\n');
  const v = readEnvFile(f);
  fs.rmSync(f);
  assert.equal(v.YOUTUBE_CLIENT_ID, '123-abc.apps.googleusercontent.com');
  assert.equal(v.YOUTUBE_CLIENT_SECRET, 'GOCSPX-x y');
  assert.equal(v.OTHER, '1');
  assert.equal(Object.keys(v).length, 3);
});
