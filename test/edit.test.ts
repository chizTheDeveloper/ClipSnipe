import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEditFilters, editDuration, isTrivial, mapTime, mapWords, planEdit } from '../src/edit.ts';
import { designSfx, failNear, pickMusic } from '../src/enhance.ts';
import { faceReactionTrack, reactionMoment } from '../src/face.ts';

/** words spoken in [from, to) at ~3 words/s */
function talk(from: number, to: number) {
  const out = [];
  for (let t = from; t + 0.3 <= to; t += 0.33) out.push({ s: t, e: t + 0.3, w: 'yo' });
  return out;
}
const loudExcept = (n: number, quiet: Array<[number, number]>, base = -20, q = -40) =>
  Array.from({ length: n }, (_, i) => (quiet.some(([a, b]) => i >= a && i < b) ? q : base));

test('quiet pauses between words are shortened; game noise in a pause is kept', () => {
  const words = [...talk(0, 6), ...talk(9, 20)];
  const quiet = planEdit({ durSec: 20, words, loud: loudExcept(20, [[6, 9]]) });
  assert.equal(quiet.keep.length, 2);
  assert.ok(editDuration(quiet) < 18 && editDuration(quiet) > 17, String(editDuration(quiet)));
  // same pause but the game is loud during it → no cut
  const noisy = planEdit({ durSec: 20, words, loud: loudExcept(20, []) });
  assert.ok(isTrivial(noisy, 20));
});

test('never cuts inside the protected reaction window, and never below 12s', () => {
  const words = [...talk(0, 6), ...talk(9, 20)];
  const loud = loudExcept(20, [[6, 9]]);
  assert.ok(isTrivial(planEdit({ durSec: 20, words, loud, protect: [[6.5, 8]] }), 20));
  const short = planEdit({ durSec: 13, words: [...talk(0, 4), ...talk(8, 13)], loud: loudExcept(13, [[4, 8]]) });
  assert.ok(editDuration(short) >= 12 - 1e-6, String(editDuration(short)));
});

test('mapTime moves captions and the reaction onto the edited timeline', () => {
  const plan = { keep: [[0, 5], [7, 14]] as Array<[number, number]>, freeze: { atSec: 10, durSec: 0.35 } };
  assert.equal(mapTime(plan, 3), 3);
  assert.equal(mapTime(plan, 6), 5); // inside the cut → cut point
  assert.equal(mapTime(plan, 8), 6);
  assert.equal(mapTime(plan, 10), 8); // freeze starts here
  assert.ok(Math.abs(mapTime(plan, 12) - 10.35) < 1e-9);
  assert.ok(Math.abs(editDuration(plan) - 12.35) < 1e-9);
  const [w] = mapWords(plan, [{ s: 11, e: 11.4, w: 'hey' }]);
  assert.ok(Math.abs(w.s - 9.35) < 1e-9 && Math.abs(w.e - 9.75) < 1e-9);
  const f = buildEditFilters(plan, 30, true).join(';');
  assert.match(f, /select='between\(t,0\.000,5\.000\)\+between\(t,7\.000,14\.000\)'/);
  assert.match(f, /loop=loop=11:size=1:start=240/);
  assert.match(f, /concat=n=3:v=0:a=1\[acut\]/);
});

test('sound design follows the reaction kind, max 3 effects', () => {
  const loud = loudExcept(20, []);
  const kinds = (k: 'laugh' | 'shock' | 'yell' | 'scare') => designSfx({ reaction: { atSec: 8, kind: k }, loud, durSec: 20 });
  assert.deepEqual(kinds('shock').sfx.map((s) => s.asset), ['builtin:whoosh', 'builtin:riser', 'builtin:boom']);
  assert.deepEqual(kinds('scare').sfx.map((s) => s.asset), ['builtin:whoosh', 'builtin:bass']);
  assert.deepEqual(kinds('laugh').sfx.map((s) => s.asset), ['builtin:whoosh', 'builtin:pop']);
  assert.equal(kinds('shock').mood, 'tense');
  assert.equal(kinds('laugh').mood, 'funny');
  const fail = designSfx({ reaction: { atSec: 8, kind: 'shock' }, loud, durSec: 20, lines: [{ start: 7, end: 9, text: 'no no no bruh' }] });
  assert.deepEqual(fail.sfx.map((s) => s.asset), ['builtin:whoosh', 'builtin:fail']);
  for (const k of ['laugh', 'shock', 'yell', 'scare'] as const) assert.ok(kinds(k).sfx.length <= 3);
});

test('without a reaction: impact on the onset, skipped when the moment is already very loud', () => {
  const loud = Array.from({ length: 20 }, () => -30);
  loud[9] = -24; // building up
  loud[10] = -12; // the hit (18 dB over normal)
  const hot = designSfx({ loud, durSec: 20 });
  assert.ok(!hot.sfx.some((s) => s.asset === 'builtin:boom'));
  loud[10] = -22; // milder peak, clear onset after second 8
  loud[9] = -31;
  const mild = designSfx({ loud, durSec: 20 });
  const boom = mild.sfx.find((s) => s.asset === 'builtin:boom');
  assert.ok(boom && boom.at > 9.5 && boom.at < 10, JSON.stringify(mild.sfx));
});

test('fail phrases and music mood', () => {
  assert.ok(failNear([{ start: 5, end: 6, text: 'are you serious right now' }], 7));
  assert.ok(!failNear([{ start: 5, end: 6, text: 'that was sick' }], 7));
  const music = ['Too Up', 'nightcrawler', 'Funny Bounce'].map((name) => ({ id: `music:${name}.mp3`, name, kind: 'music' as const, builtin: false, url: '' }));
  assert.equal(pickMusic(music, 'x', 'tense')?.name, 'nightcrawler');
  assert.equal(pickMusic(music, 'x', 'funny')?.name, 'Funny Bounce');
  assert.ok(pickMusic(music, 'x'));
});

test('reactionMoment finds the onset and kind of the reaction', () => {
  const neutral = { jawOpen: 0.05, mouthSmileLeft: 0.02, mouthSmileRight: 0.02, browInnerUp: 0.05 };
  const laugh = { jawOpen: 0.4, mouthSmileLeft: 0.8, mouthSmileRight: 0.8, browInnerUp: 0.05 };
  const samples = Array.from({ length: 150 }, (_, i) => {
    const t = i / 5;
    return { t, box: [0.4, 0.1, 0.2, 0.2] as [number, number, number, number], bs: t >= 18 && t < 21 ? laugh : neutral };
  });
  const m = reactionMoment(faceReactionTrack(samples));
  assert.equal(m?.kind, 'laugh');
  assert.ok(m && m.atSec >= 18 && m.atSec < 19, String(m?.atSec));
});

test('your role-named sounds replace the built-ins, picked per clip', async () => {
  const { withUserSfx } = await import('../src/enhance.ts');
  const user = ['impact-vine-boom', 'impact-bonk', 'fail-bruh', 'whoosh-wind', 'sonic-ring-sound2'].map((name) => ({ id: `sfx:${name}.mp3`, name }));
  const plan = [
    { asset: 'builtin:whoosh', at: 0, volume: 0.55 },
    { asset: 'builtin:boom', at: 8, volume: 0.75 },
    { asset: 'builtin:bass', at: 9, volume: 0.9 },
    { asset: 'builtin:riser', at: 6, volume: 0.35 },
  ];
  const out = withUserSfx(plan, user, 'clip-a.mp4');
  assert.equal(out[0].asset, 'sfx:whoosh-wind.mp3');
  assert.match(out[1].asset, /^sfx:impact-/);
  assert.equal(out[2].asset, 'builtin:bass'); // no scare role swap
  assert.equal(out[3].asset, 'builtin:riser'); // no riser-* files → keep built-in
  assert.deepEqual(withUserSfx(plan, user, 'clip-a.mp4'), out); // same clip → same picks
  assert.deepEqual(withUserSfx(plan, [], 'clip-a.mp4'), plan);
});
