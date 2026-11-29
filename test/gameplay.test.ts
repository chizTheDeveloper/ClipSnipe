import test from 'node:test';
import assert from 'node:assert/strict';
import { GAMEPLAY_MIN_HISTORY, gameIntensity, percentileOf, rateClip, rateGameplay } from '../src/rating.ts';

test('small chat: face reaction + real scream together clear 7 without chat', () => {
  const words = 'no way what is that'.split(' ').map((w, i) => ({ w, s: i * 0.4, e: i * 0.4 + 0.3 }));
  const base = { qualityScore: 61, words, durationSec: 12, hasFacecam: true, chatWeight: 0.15, peakSec: 5 };
  const both = rateClip({ ...base, startleDb: 13.3, face: { score: 0.91, normalized: true, reasons: ['laughing'] } });
  assert.ok(both.rating >= 7, `rated ${both.rating}: ${both.notes.join(', ')}`);
  assert.ok(both.notes.includes('face + scream agree'));
  const faceOnly = rateClip({ ...base, startleDb: 4, face: { score: 0.91, normalized: true, reasons: ['laughing'] } });
  assert.ok(faceOnly.rating < 7);
});

// a Pokémon-style stream: a +15–22 dB move animation every minute, so loud alone is ordinary
const ordinary = Array.from({ length: 40 }, (_, i) =>
  gameIntensity({ audioPeakDb: 14 + (i % 8), visualMult: 1.5 + (i % 4) * 0.5, startleDb: 4 + (i % 3), speechPoints: i % 5 === 0 ? 4 : 0, loudSecs: 1 + (i % 3) })
);

test('percentileOf ranks a value against history (ties count half)', () => {
  assert.equal(percentileOf([], 5), 0);
  assert.equal(percentileOf([1, 2, 3, 4], 5), 1);
  assert.equal(percentileOf([1, 2, 3, 4], 0), 0);
  assert.equal(percentileOf([1, 2, 3, 4], 3), 0.625);
});

test('gameplay mode: an ordinary loud moment stays under 7', () => {
  const x = gameIntensity({ audioPeakDb: 18, visualMult: 2.5, startleDb: 5, speechPoints: 0, loudSecs: 2 });
  const r = rateGameplay({ pct: percentileOf(ordinary, x), historyLen: ordinary.length, words: [], durationSec: 10, audioPeakDb: 18, visualMult: 2.5, startleDb: 5 });
  assert.ok(r.rating < 7, `rated ${r.rating}`);
});

test('gameplay mode: the stream\'s standout moment clears 7', () => {
  const x = gameIntensity({ audioPeakDb: 24, visualMult: 5, startleDb: 15, speechPoints: 8, loudSecs: 6 });
  const pct = percentileOf(ordinary, x);
  assert.ok(pct > 0.95);
  const r = rateGameplay({ pct, historyLen: ordinary.length, words: [], durationSec: 12, audioPeakDb: 24, visualMult: 5, startleDb: 15 });
  assert.ok(r.rating >= 7, `rated ${r.rating}: ${r.notes.join(', ')}`);
});

test('gameplay mode: nothing clears 7 while still learning the stream', () => {
  const r = rateGameplay({ pct: 1, historyLen: GAMEPLAY_MIN_HISTORY - 1, words: [], durationSec: 12, audioPeakDb: 24, visualMult: 5, startleDb: 15 });
  assert.ok(r.rating < 7);
  assert.ok(r.notes.some((n) => n.startsWith('learning')));
});

test('gameplay mode: best of a quiet stretch is not a moment', () => {
  const r = rateGameplay({ pct: 1, historyLen: 40, words: [], durationSec: 12, audioPeakDb: 5, visualMult: 1.4, startleDb: 3 });
  assert.ok(r.rating <= 5);
});

test('gameplay mode: thanking subs caps the rating', () => {
  const words = 'thank you for the sub man'.split(' ').map((w, i) => ({ w, s: i * 0.3, e: i * 0.3 + 0.25 }));
  const r = rateGameplay({ pct: 1, historyLen: 40, words, durationSec: 12, audioPeakDb: 22, visualMult: 4, startleDb: 14 });
  assert.ok(r.rating <= 5.5);
});
