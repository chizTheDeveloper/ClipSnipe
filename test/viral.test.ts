import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAss, groupLines, shortsTitle, titleCase, titleGame } from '../src/captions.ts';
import { mergePipelineOptions } from '../src/config.ts';
import { captionYFor, splitPanes, withSplitRatio, type Layout } from '../src/layout.ts';
import { DEFAULT_OPTIONS } from '../src/pipeline.ts';
import { buildVideoFilter } from '../src/render.ts';
import { tightWindow } from '../src/scoring.ts';

const say = (from: number, text: string) => text.split(' ').map((w, i) => ({ s: from + i * 0.35, e: from + i * 0.35 + 0.3, w }));
const split: Layout = { mode: 'split', cam: { x: 0.7, y: 0.7, w: 0.25, h: 0.25 }, focusX: 0.5, source: 'manual', note: '' };

test('viral preset: 50/50 split, 9–20s, clean frame, seam captions; your own settings still win', () => {
  const o = mergePipelineOptions(DEFAULT_OPTIONS, { defaults: { style: 'viral' } });
  assert.equal(o.style, 'viral');
  assert.deepEqual([o.targetLen, o.minLen, o.maxLen], [16, 9, 20]);
  assert.equal(o.header, false);
  assert.equal(o.hook, false);
  assert.equal(o.splitRatio, 0.5);
  assert.equal(o.captionPlacement, 'seam');
  assert.equal(o.censor, true);
  assert.equal(o.titleFormat, 'shorts');
  assert.equal(o.effects?.progressBar, false);
  const mine = mergePipelineOptions(DEFAULT_OPTIONS, { defaults: { style: 'viral', header: true } }, { login: 'x', splitRatio: 0.45 });
  assert.equal(mine.header, true);
  assert.equal(mine.splitRatio, 0.45);
  const std = mergePipelineOptions(DEFAULT_OPTIONS, { defaults: { style: 'viral' } }, { login: 'x', style: 'standard' });
  assert.equal(std.style, 'standard');
  assert.equal(std.header, true);
  assert.equal(std.targetLen, 30);
});

test('50/50 split renders a 960px cam pane and puts captions on the seam', () => {
  const half = withSplitRatio(split, 0.5);
  assert.deepEqual(splitPanes(half), { camH: 960, gameH: 960 });
  assert.equal(captionYFor(half, 'seam'), 960);
  assert.equal(captionYFor(split, 'auto'), 1460);
  assert.deepEqual(splitPanes(split), { camH: 652, gameH: 1268 });
  const f = buildVideoFilter(1920, 1080, half);
  assert.match(f, /scale=1080:960:force_original_aspect_ratio=increase/);
  assert.match(f, /crop=1080:960,setsar=1\[cam\]/);
  assert.match(f, /scale=1080:960:flags=lanczos,setsar=1\[game\]/);
  assert.equal(withSplitRatio({ ...split, mode: 'full' }, 0.5).camPaneH, undefined);
});

test('1–2 word caption lines, swears masked, cues only in silent beats', () => {
  const words = say(0, 'yo what the fuck is he doing');
  assert.deepEqual(groupLines(words, { maxWords: 2 }).map((l) => l.words.length), [2, 2, 2, 1]);
  assert.equal(groupLines(words).length, 3);
  const lines = groupLines(words, { maxWords: 2 });
  const ass = buildAss(lines, { font: 'Arial', style: 'viral', captionY: 960, censor: true, cues: [{ atSec: 0.5, text: '*SHOCKED*' }, { atSec: 5, text: '*SHOCKED*' }] });
  assert.ok(!/FUCK/.test(ass));
  assert.match(ass, /F\*CK/);
  assert.equal((ass.match(/\*SHOCKED\*/g) ?? []).length, 1); // the one at 0.5s sits on speech
  assert.match(ass, /Style: Cap,Impact,112/);
  assert.match(buildAss(lines, { font: 'Arial', captionY: 960 }), /FUCK/); // standard style untouched
});

test('Shorts titles: streamer, quote in Title Case, game, two emojis, no hashtags', () => {
  const t = shortsTitle({ streamer: 'agent00', words: say(0, 'yo you fucked your son bro!'), game: 'Grand Theft Auto VI', reaction: 'shock' });
  assert.equal(t, 'Agent00: "You F*cked Your Son Bro" In GTA 6! 😱💀');
  assert.ok(!t.includes('#'));
  assert.equal(shortsTitle({ streamer: 'KaiCenat', words: [], game: 'Just Chatting', reaction: 'laugh' }), 'KaiCenat Could Not Stop Laughing! 😭💀');
  assert.equal(titleCase('what am i doing in gta'), 'What Am I Doing in GTA');
  assert.equal(titleGame('Grand Theft Auto VI'), 'GTA 6');
  assert.equal(titleGame('Just Chatting', 'GTA 6 roleplay day 3'), 'GTA 6');
  assert.equal(titleGame('Just Chatting'), undefined);
  const long = shortsTitle({ streamer: 'x', words: say(0, "we ain't even broke as well, that's the funny part why are we stealing"), game: '' });
  assert.equal(long, 'X: "We Ain\'t Even Broke as Well"! 😭💀');
});

test('tight trim: short setup, hold while reacting, cut right after', () => {
  const loud = Array.from({ length: 90 }, () => -30);
  for (let t = 60; t < 64; t++) loud[t] = -18; // the reaction is loud for 4s
  const w = tightWindow({ peakSec: 60, loud, totalSec: 90, minLen: 9, maxLen: 20 });
  assert.equal(w.startSec, 55);
  assert.equal(w.endSec, 65);
  // a silent laugh: no loudness, but the face keeps reacting
  const quiet = Array.from({ length: 90 }, () => -30);
  const face: number[] = [];
  for (let t = 60; t < 70; t++) face[t] = 0.8;
  const f = tightWindow({ peakSec: 60, loud: quiet, reaction: face, totalSec: 90, minLen: 9, maxLen: 20 });
  assert.equal(f.endSec, 71);
  // never shorter than minLen or longer than maxLen
  const blip = tightWindow({ peakSec: 30, loud: quiet, totalSec: 90, minLen: 9, maxLen: 20 });
  assert.ok(blip.endSec - blip.startSec >= 9 - 1e-9);
  const long = Array.from({ length: 90 }, (_, t) => (t >= 40 ? -10 : -30));
  const capped = tightWindow({ peakSec: 40, loud: long, totalSec: 90, minLen: 9, maxLen: 20 });
  assert.ok(capped.endSec - capped.startSec <= 20 + 1e-9);
});

test('Shorts titles never end mid-thought', () => {
  const t = shortsTitle({ streamer: 'JustMaliyah', words: say(0, "OH MY GOD, IT'S"), game: 'Grand Theft Auto VI', reaction: 'shock' });
  assert.equal(t, 'JustMaliyah: "Oh My God" In GTA 6! 😱💀');
});

test('tight trim keeps a story build-up as setup, but a calm lead-in stays 5s', async () => {
  const { tightWindow } = await import('../src/scoring.ts');
  // 60s capture at -30 dB, peak reaction at 40s (loud 40..43)
  const calm = Array.from({ length: 60 }, (_, t) => (t >= 40 && t <= 43 ? -15 : -30));
  const a = tightWindow({ peakSec: 40, loud: calm, totalSec: 60, minLen: 9, maxLen: 40 });
  assert.equal(a.startSec, 35);
  // the build-up was already going from 24s (text, fire...) with a 1s dip at 30
  const story = calm.map((v, t) => (t >= 24 && t < 40 && t !== 30 ? -20 : v));
  const b = tightWindow({ peakSec: 40, loud: story, totalSec: 60, minLen: 9, maxLen: 40 });
  assert.equal(b.startSec, 24);
  // never more than maxLen/2 of setup
  const c = tightWindow({ peakSec: 40, loud: story, totalSec: 60, minLen: 9, maxLen: 20 });
  assert.equal(c.startSec, 31); // 10s cap reaches the dip at 30, so it starts just after it
});
