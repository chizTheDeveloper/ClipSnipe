import test from 'node:test';
import assert from 'node:assert/strict';
import { faceBaseline, faceReactionTrack } from '../src/face.ts';
import type { FaceSample } from '../src/local-ml.ts';

const neutral = { jawOpen: 0.05, mouthSmileLeft: 0.02, mouthSmileRight: 0.02, browInnerUp: 0.05 };
const box: [number, number, number, number] = [0.4, 0.1, 0.2, 0.2];

function samples(seconds: number, at: Record<number, Record<string, number> | null> = {}): FaceSample[] {
  const out: FaceSample[] = [];
  for (let i = 0; i < seconds * 5; i++) {
    const t = i / 5;
    const sec = Math.floor(t);
    const bs = sec in at ? at[sec] : neutral;
    out.push(bs ? { t, box, bs } : { t });
  }
  return out;
}

test('a laugh spike stands out against the streamer\'s normal face', () => {
  const tr = faceReactionTrack(samples(30, { 20: { jawOpen: 0.4, mouthSmileLeft: 0.8, mouthSmileRight: 0.8 } }));
  assert.equal(tr.peakSec, 20);
  assert.ok(tr.peak > 0.8, `peak ${tr.peak}`);
  assert.ok(tr.reasons.includes('streamer laughing'));
  assert.ok(tr.reaction[5] < 0.1);
});

test('seconds without a face are unknown, not boring', () => {
  const tr = faceReactionTrack(samples(10, { 3: null, 4: null }));
  assert.ok(Number.isNaN(tr.reaction[3]));
  assert.equal(tr.coverage, 0.8);
});

test('an always-animated streamer needs a bigger reaction than a calm one', () => {
  const animated = { jawOpen: 0.35, mouthSmileLeft: 0.4, mouthSmileRight: 0.4, browInnerUp: 0.3 };
  const spike = samples(10, { 5: { jawOpen: 0.45, mouthSmileLeft: 0.5, mouthSmileRight: 0.5, browInnerUp: 0.35 } });
  const calm = faceReactionTrack(spike, faceBaseline(samples(60)));
  const busy = faceReactionTrack(spike, faceBaseline(samples(60, Object.fromEntries(Array.from({ length: 60 }, (_, i) => [i, animated])))));
  assert.ok(calm.reaction[5] > busy.reaction[5]);
});

test('baseline from separate clips keeps their timelines apart', () => {
  assert.doesNotThrow(() => faceBaseline([samples(5), samples(8)]));
});

test('a silent on-camera laugh counts as a reaction in the rating', async () => {
  const { rateClip } = await import('../src/rating.ts');
  const words = [
    { s: 0, e: 0.5, w: 'okay' },
    { s: 0.6, e: 1, w: 'so' },
    { s: 1.1, e: 1.6, w: 'where' },
    { s: 1.7, e: 2, w: 'are' },
    { s: 2.1, e: 2.5, w: 'we' },
    { s: 2.6, e: 3, w: 'going.' },
  ];
  const base = { qualityScore: 60, words, durationSec: 25, hasFacecam: true, chatWeight: 0 };
  const flat = rateClip(base);
  const laughing = rateClip({ ...base, face: { score: 0.95, reasons: ['streamer laughing'] } });
  const deadpan = rateClip({ ...base, face: { score: 0.2 } });
  assert.ok(flat.notes.includes('never got loud'));
  assert.ok(!laughing.notes.includes('never got loud'));
  assert.ok(laughing.rating > flat.rating + 1, `${laughing.rating} vs ${flat.rating}`);
  // on camera and didn't react at all: counts against it
  assert.ok(deadpan.rating < flat.rating, `${deadpan.rating} vs ${flat.rating}`);
});

test('the live quality gate lets a visible reaction through when nothing was said', async () => {
  const { scoreLiveClip } = await import('../src/live.ts');
  const inp = {
    chatMult: 1,
    hypeRatio: 0,
    emoteConcentration: 0,
    audioPeakOverBaselineDb: 3,
    wordCount: 2,
    hasTranscript: true,
    speechPoints: 0,
    isManual: false,
    isTriggerWord: false,
  };
  const without = scoreLiveClip(inp, 27);
  const withFace = scoreLiveClip({ ...inp, faceScore: 0.9 }, 27);
  assert.equal(without.pass, false);
  assert.ok(withFace.pass, `${withFace.score} vs ${without.score}`);
  assert.ok(withFace.score > without.score + 20, `${withFace.score} vs ${without.score}`);
  assert.ok(!withFace.breakdown.includes('no reaction'));
});

const say = (text: string) => text.split(' ').map((w, i) => ({ s: i * 0.4, e: i * 0.4 + 0.35, w }));

test('deadpan face on camera pulls the rating down; chat going off overrules it', async () => {
  const { rateClip } = await import('../src/rating.ts');
  const base = { qualityScore: 80, words: say('WHAT THE HELL WAS THAT! no way bro!'), durationSec: 25, hasFacecam: true, chatWeight: 1 };
  const unseen = rateClip(base);
  const deadpan = rateClip({ ...base, face: { score: 0.2 } });
  assert.ok(deadpan.rating <= unseen.rating - 1.4, `${deadpan.rating} vs ${unseen.rating}`);
  assert.ok(deadpan.notes.some((n) => n.startsWith('deadpan')));
  const chatLoved = { reactors: 20, laughers: 15, shocked: 2, clipCalls: 3, lift: 3, crowdTarget: 10 };
  assert.ok(!rateClip({ ...base, face: { score: 0.2 }, chat: chatLoved }).notes.some((n) => n.startsWith('deadpan')));
});

test('thanking subs / raids caps the rating unless the streamer visibly reacted', async () => {
  const { rateClip, alertMentions } = await import('../src/rating.ts');
  assert.equal(alertMentions(say('yo thank you so much for the 5 gifted subs')), 1);
  assert.equal(alertMentions(say('thanks for the raid welcome raiders')), 2);
  assert.equal(alertMentions(say('he subbed to the wrong guy and got thanked')), 0);
  const base = { qualityScore: 90, words: say('THANK YOU FOR THE RAID! LETS GO!'), durationSec: 20, hasFacecam: true, chatWeight: 1 };
  assert.ok(rateClip(base).rating <= 5.5);
  assert.ok(rateClip({ ...base, face: { score: 0.9 } }).rating > 5.5);
});

test('late payoff costs a little', async () => {
  const { rateClip } = await import('../src/rating.ts');
  const base = { qualityScore: 70, words: say('NO WAY! he actually did it!'), durationSec: 30, hasFacecam: false };
  const early = rateClip({ ...base, peakSec: 8 });
  const late = rateClip({ ...base, peakSec: 28 });
  assert.equal(Math.round((early.rating - late.rating) * 10) / 10, 0.5);
});

test('startleFrom says when the jump happened; a closed mouth then means it was the game', async () => {
  const { startleFrom } = await import('../src/rating.ts');
  const { mouthOpenNear, MOUTH_CLOSED } = await import('../src/face.ts');
  const loud = [-30, -30, -30, -30, -30, -30, -10, -28, -30, -30];
  const st = startleFrom(loud, 0, loud.length);
  assert.equal(st.atSec, 6);
  assert.ok(st.db >= 12);
  const closed = samples(10);
  const screaming = samples(10, { 6: { ...neutral, jawOpen: 0.6 } });
  assert.ok(mouthOpenNear(closed, st.atSec)! < MOUTH_CLOSED);
  assert.ok(mouthOpenNear(screaming, st.atSec)! >= MOUTH_CLOSED);
  assert.equal(mouthOpenNear(samples(10, { 4: null, 5: null, 6: null, 7: null, 8: null }), st.atSec), null);
});

test('labels: set, clear, and migrate the old face-labels.json', async () => {
  const { readLabels, setLabel } = await import('../src/labels.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-labels-'));
  fs.writeFileSync(path.join(dir, 'face-labels.json'), JSON.stringify({ 'a/b/c.mp4': 7 }));
  assert.deepEqual(readLabels(dir), { 'a/b/c.mp4': 7 });
  assert.ok(fs.existsSync(path.join(dir, 'labels.json')));
  assert.equal(setLabel(dir, 'a/b/d.mp4', 8.26), 8.5);
  assert.equal(setLabel(dir, 'a/b/c.mp4', null), null);
  assert.deepEqual(readLabels(dir), { 'a/b/c.mp4': null, 'a/b/d.mp4': 8.5 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an always-animated streamer's ordinary moment isn't a reaction; their real peak still is", async () => {
  const { faceNorm, summarizeFace, faceBaseline } = await import('../src/face.ts');
  // she smiles and talks animatedly all the time, with a few bigger moments
  const busy = (t: number) => ({ jawOpen: 0.35 + 0.3 * Math.abs(Math.sin(t)), mouthSmileLeft: 0.6 + 0.35 * Math.abs(Math.sin(t / 3)), mouthSmileRight: 0.6 + 0.35 * Math.abs(Math.sin(t / 2)), browInnerUp: 0.2 + 0.3 * Math.abs(Math.sin(t / 5)) });
  const history = Array.from({ length: 4 }, (_, k) =>
    Array.from({ length: 90 * 5 }, (_, i) => ({ t: i / 5, box: [0.4, 0.1, 0.2, 0.2] as [number, number, number, number], bs: busy(i / 5 + k * 7) }))
  );
  const base = faceBaseline(history);
  const norm = faceNorm(history, base);
  const ordinary = faceReactionTrack(history[1].slice(100, 190).map((s) => ({ ...s, t: s.t - 20 })), base);
  const peakSamples = history[2].slice(100, 190).map((s, i) => ({ ...s, t: s.t - 20, bs: i > 40 && i < 60 ? { jawOpen: 0.9, mouthSmileLeft: 1, mouthSmileRight: 1, browInnerUp: 0.8 } : s.bs }));
  const peak = faceReactionTrack(peakSamples, base);
  const absOrdinary = summarizeFace(ordinary)!.score;
  const relOrdinary = summarizeFace(ordinary, norm)!.score;
  const relPeak = summarizeFace(peak, norm)!.score;
  assert.ok(absOrdinary >= 0.6, `absolute score over-rates her: ${absOrdinary}`);
  assert.ok(relOrdinary < 0.8, `ordinary moment vs her norm: ${relOrdinary}`);
  assert.ok(relPeak >= 0.8, `real peak vs her norm: ${relPeak}`);
});

test('un-normalized face or flat speech + quiet chat cannot inflate a boring clip to 7+/10', async () => {
  const { rateClip } = await import('../src/rating.ts');
  const boring = rateClip({
    qualityScore: 84,
    words: say("We're agreed then. Or does it talk about let's go."),
    durationSec: 18,
    hasFacecam: true,
    chatWeight: 0.19,
    startleDb: 12.8,
    face: { score: 0.946, normalized: false, reasons: ['streamer laughing', 'streamer yelling'] },
  });
  assert.ok(boring.rating < 7, `boring clip with un-normalized face should stay < 7, got ${boring.rating}`);
});

test('downloads count as good, deletes as bad; your own rating and the latest action win', async () => {
  const { effectiveLabels, recordFeedback, setLabel } = await import('../src/labels.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-feedback-'));
  recordFeedback(dir, 'a/b/good.mp4', 'downloaded');
  recordFeedback(dir, 'a/b/bad.mp4', 'deleted');
  recordFeedback(dir, 'a/b/rated.mp4', 'deleted');
  setLabel(dir, 'a/b/rated.mp4', 9);
  recordFeedback(dir, 'a/b/changed.mp4', 'downloaded', new Date('2026-01-01T10:00:00Z'));
  recordFeedback(dir, 'a/b/changed.mp4', 'deleted', new Date('2026-01-01T11:00:00Z'));
  setLabel(dir, 'a/b/unrated.mp4', null);
  assert.deepEqual(effectiveLabels(dir), { 'a/b/good.mp4': 8, 'a/b/bad.mp4': 2, 'a/b/rated.mp4': 9, 'a/b/changed.mp4': 2, 'a/b/unrated.mp4': null });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('saved clips keep their capture-time rating; prune never touches review folders', async () => {
  const { rateSavedClip, pruneLibrary } = await import('../src/rating.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-prune-'));
  const c = { file: 'a.mp4', startSec: 0, endSec: 20, rating: 8.4, ratingNotes: ['face streamer laughing (0.95)'], reasons: ['quality 30/100'] };
  assert.deepEqual(rateSavedClip(root, c), { rating: 8.4, notes: ['face streamer laughing (0.95)'] });
  assert.notEqual(rateSavedClip(root, c, { recompute: true }).rating, 8.4);
  for (const folder of ['x/live-1', 'x/live-1-rejected']) {
    const dir = path.join(root, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.mp4'), '');
    fs.writeFileSync(path.join(dir, 'clips.json'), JSON.stringify({ clips: [{ ...c, rating: 3 }] }));
  }
  const entries = pruneLibrary(root, { minRating: 7, apply: true });
  assert.equal(entries.length, 1);
  assert.ok(!fs.existsSync(path.join(root, 'x/live-1/a.mp4')));
  assert.ok(fs.existsSync(path.join(root, 'x/live-1-rejected/a.mp4')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('library auto-delete removes old low clips everywhere but keeps ones you wanted', async () => {
  const { autoDeleteLibrary } = await import('../src/rating.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-autodel-'));
  const old = Date.now() - 3600_000;
  const clip = (file: string, rating: number, extra: Record<string, unknown> = {}) => ({ file, startSec: 0, endSec: 10, rating, createdAtMs: old, ...extra });
  const mk = (folder: string, clips: Array<Record<string, unknown>>) => {
    const dir = path.join(root, folder);
    fs.mkdirSync(dir, { recursive: true });
    for (const c of clips) fs.writeFileSync(path.join(dir, String(c.file)), '');
    fs.writeFileSync(path.join(dir, 'clips.json'), JSON.stringify({ clips }));
  };
  mk('x/live-1', [
    clip('low.mp4', 4.2),
    clip('ok.mp4', 6.4),
    clip('manual.mp4', 2, { manual: true }),
    clip('fresh.mp4', 3, { createdAtMs: Date.now() }),
    clip('got.mp4', 3),
    clip('liked.mp4', 3),
  ]);
  mk('x/live-2', [clip('active.mp4', 1)]);
  fs.writeFileSync(path.join(root, 'feedback.json'), JSON.stringify({ 'x/live-1/got.mp4': { downloaded: new Date().toISOString() } }));
  fs.writeFileSync(path.join(root, 'labels.json'), JSON.stringify({ 'x/live-1/liked.mp4': 8 }));
  const removed = await autoDeleteLibrary(root, { belowRating: 6, afterMin: 30, skipDirs: [path.join(root, 'x/live-2')] });
  assert.deepEqual(removed, ['x/live-1/low.mp4']);
  const left = JSON.parse(fs.readFileSync(path.join(root, 'x/live-1/clips.json'), 'utf8')).clips.map((c: { file: string }) => c.file);
  assert.deepEqual(left, ['ok.mp4', 'manual.mp4', 'fresh.mp4', 'got.mp4', 'liked.mp4']);
  assert.ok(fs.existsSync(path.join(root, 'x/live-2/active.mp4')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('library auto-delete also clears old rejected captures unless downloaded', async () => {
  const { autoDeleteLibrary } = await import('../src/rating.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-autodel-rej-'));
  const dir = path.join(root, 'x/live-1-rejected');
  fs.mkdirSync(dir, { recursive: true });
  const old = Date.now() - 3600_000;
  const clips = ['a.mp4', 'b.mp4', 'c.mp4'].map((file, i) => ({ file, startSec: 0, endSec: 9, score: 0, createdAtMs: i === 2 ? Date.now() : old }));
  for (const c of clips) fs.writeFileSync(path.join(dir, c.file), '');
  fs.writeFileSync(path.join(dir, 'clips.json'), JSON.stringify({ clips }));
  fs.writeFileSync(path.join(root, 'feedback.json'), JSON.stringify({ 'x/live-1-rejected/b.mp4': { downloaded: new Date().toISOString() } }));
  assert.deepEqual(await autoDeleteLibrary(root, { belowRating: 6, afterMin: 30 }), ['x/live-1-rejected/a.mp4']);
  fs.rmSync(path.join(root, 'feedback.json'));
  await autoDeleteLibrary(root, { belowRating: 6, afterMin: 30, nowMs: Date.now() + 3600_000 });
  assert.ok(!fs.existsSync(dir), 'empty rejected folder removed');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a visible face reaction that chat laughs along with clears the 6/10 floor', async () => {
  const { rateClip } = await import('../src/rating.ts');
  // the capture you rated 10/10 but the sniper put at 5.8 (face 0.71, 19 of 20 reacting chatters laughing)
  const base = { qualityScore: 95, words: say('okay so where are we going.'), durationSec: 10, hasFacecam: true, chatWeight: 0.63 };
  const face = { score: 0.71, reasons: ['streamer laughing', 'streamer yelling'] };
  const chat = { reactors: 20, laughers: 19, shocked: 1, clipCalls: 0, lift: 0.76, crowdTarget: 7 };
  const both = rateClip({ ...base, face, chat });
  assert.ok(both.rating >= 6, `${both.rating} ${both.notes.join(', ')}`);
  assert.ok(both.notes.includes('face + chat agree'));
  // either witness alone is still not enough
  assert.ok(rateClip({ ...base, face }).rating < 6);
  assert.ok(rateClip({ ...base, chat: { ...chat, laughers: 2, reactors: 3, lift: 0.1 }, face }).rating < 6);
});

test('small chat: big face reaction + spoken line during a big game moment clears the best-of-hour floor', async () => {
  const { rateClip } = await import('../src/rating.ts');
  // cutegunz 2026-11-27: shocked face, +15 dB, big motion, a line said, 2 chatters reacting
  const base = { qualityScore: 66, words: say("We're delivering, where's your fucking Sahara uniform?"), durationSec: 11, hasFacecam: true, chatWeight: 0.22, startleDb: 6.9,
    face: { score: 0.9, normalized: true, reasons: ['shocked face'] } };
  const shocked = rateClip({ ...base, visualMult: 3.6, audioPeakDb: 15.1 });
  assert.ok(shocked.notes.includes('face + game agree'));
  // 2026-11-28 review: face + game with nothing else no longer scores (all 3 such clips the user judged were
  // deleted). The real clip had 2 laughing + 2 shocked chatters, and that's what carries it.
  assert.ok(shocked.rating < 6.5, `${shocked.rating} ${shocked.notes.join(', ')}`);
  const real = rateClip({ ...base, visualMult: 3.6, audioPeakDb: 15.1, chat: { reactors: 4, laughers: 2, shocked: 2, clipCalls: 0, lift: 1.4, crowdTarget: 3 } });
  assert.ok(real.rating >= 7.5, `${real.rating} ${real.notes.join(', ')}`);
  // silent face reaction: the face-only clips the user deleted; no longer enough on its own
  const silent = rateClip({ ...base, words: [], visualMult: 3.6, audioPeakDb: 15.1 });
  assert.ok(!silent.notes.includes('face + game agree') && silent.rating < 6, `${silent.rating} ${silent.notes.join(', ')}`);
  // same face with nothing happening in the game: still not enough
  assert.ok(!rateClip({ ...base, visualMult: 1.2, audioPeakDb: 4 }).notes.includes('face + game agree'));
  // big chat that stayed quiet: chat would have reacted if it landed
  assert.ok(!rateClip({ ...base, chatWeight: 0.9, visualMult: 3.6, audioPeakDb: 15.1 }).notes.includes('face + game agree'));
});

test('streamer laughing on cam + chat laughing together clears the bar without a hook line (user 10/10)', async () => {
  const { rateClip } = await import('../src/rating.ts');
  // yourragegaming GTA car bit, 2026-11-25: rejected at 5.8, rated 10/10 by hand
  const base = {
    qualityScore: 95, durationSec: 10, hasFacecam: true, chatWeight: 1, audioPeakDb: 14.1, visualMult: 1.66, startleDb: 1.3,
    words: [], peakSec: 5,
    face: { score: 0.707, normalized: true, reasons: ['streamer laughing', 'streamer yelling'] },
    chat: { reactors: 20, laughers: 19, shocked: 1, clipCalls: 0, lift: 0.76, crowdTarget: 10 },
  };
  assert.ok(rateClip(base).rating >= 7.5);
  // chat laughing at a deadpan streamer is not the same moment
  assert.ok(rateClip({ ...base, face: { score: 0.13, normalized: true, reasons: [] } }).rating < 6);
  // a few laughs in a big chat is not a crowd
  assert.ok(rateClip({ ...base, chat: { ...base.chat, reactors: 8, laughers: 6 } }).rating < 7.5);
});

test('a hook line said while the streamer\'s mouth stayed shut is the game, not the streamer', async () => {
  const { wordsSaidByStreamer } = await import('../src/rating.ts');
  // krystalogy 2026-11-28: GTA NPC says "F*cking now, huh?" in a cutscene; her jawOpen read 0.00 throughout
  const jawAt = (pairs: Array<[number, number]>) => pairs.map(([t, v]) => ({ t, v }));
  const npc = jawAt([[0.6, 0], [0.8, 0], [1.0, 0], [1.2, 0], [1.4, 0], [1.6, 0], [1.8, 0], [2.0, 0], [2.2, 0]]);
  const npcWords = [{ s: 0.84, e: 1.5, w: 'Fucking' }, { s: 1.5, e: 2.0, w: 'now,' }];
  assert.deepEqual(wordsSaidByStreamer(npcWords, npc), []);
  // aztecross: "Chad, what do I do?" said himself, jaw 0.04 → 0.38 → 0.12
  const talk = jawAt([[5.6, 0.02], [5.8, 0.04], [6.0, 0.04], [6.2, 0.08], [6.4, 0.38], [6.6, 0.07], [6.8, 0.12], [7.0, 0.01], [7.2, 0]]);
  const own = [{ s: 5.81, e: 6.41, w: 'Chad,' }, { s: 6.41, e: 6.5, w: 'what' }, { s: 6.5, e: 6.55, w: 'do' }, { s: 6.55, e: 7.39, w: 'I do?' }];
  assert.equal(wordsSaidByStreamer(own, talk)?.length, 4);
  // no face reading → can't judge
  assert.equal(wordsSaidByStreamer(own, undefined), null);
});
