import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickMoments, spikeScore, mergeRanges, smartTrimFromLoudness } from '../src/scoring.ts';
import { groupLines, buildAss, parseSubtitles, snapToWords, autoHeader, wrapHeader } from '../src/captions.ts';

test('autoHeader finds the game from category or stream title', () => {
  assert.equal(autoHeader('Just Chatting', 'GTA 6 MARATHON + MAKING EVERY WRONG DECISION'), 'GTA 6');
  assert.equal(autoHeader('Grand Theft Auto VI', ''), 'GTA 6');
  assert.equal(autoHeader('Grand Theft Auto V', 'nopixel rp'), 'GTA 5');
  assert.equal(autoHeader('Elden Ring', ''), 'ELDEN RING');
  assert.equal(autoHeader('Just Chatting', 'chill stream'), undefined);
  assert.equal(autoHeader('', 'playing gta vi for the first time'), 'GTA 6');
});

test('buildAss pins the header for the whole clip', () => {
  const ass = buildAss([], { font: 'Arial', captionY: 1340, header: { text: 'gta 6', y: 150, durationSec: 31.5 } });
  assert.match(ass, /Style: Header,/);
  assert.match(ass, /Dialogue: 5,0:00:00\.00,0:00:31\.50,Header,.*GTA 6/);
});
import { decideLayout, isFullCamGame } from '../src/layout.ts';
import { parseTwitchInput, parseMasterPlaylist, isHypeMessage } from '../src/twitch.ts';
import { parseMediaPlaylist } from '../src/hls.ts';
import { buildVideoFilter, renderClip } from '../src/render.ts';
import { FFMPEG, run } from '../src/proc.ts';
import { DEFAULT_OPTIONS } from '../src/pipeline.ts';
import { isVodReady, matchesGameFilter, mergePipelineOptions, pruneOldClips } from '../src/config.ts';
import { buildHookEnv } from '../src/hooks.ts';
import { LiveChatDetector, parseLiveMediaPlaylist, scoreLiveClip } from '../src/live.ts';
import { parseScdetOutput } from '../src/loudness.ts';

test('parseTwitchInput', () => {
  assert.deepEqual(parseTwitchInput('xqc'), { kind: 'channel', login: 'xqc' });
  assert.deepEqual(parseTwitchInput('https://www.twitch.tv/videos/2929044358'), { kind: 'vod', id: '2929044358' });
  assert.deepEqual(parseTwitchInput('twitch.tv/xqc/clip/Foo-Bar'), { kind: 'clip', slug: 'Foo-Bar' });
  assert.deepEqual(parseTwitchInput('https://clips.twitch.tv/Slug'), { kind: 'clip', slug: 'Slug' });
  assert.equal(parseTwitchInput('https://youtube.com/watch?v=x'), null);
});

test('hype detection', () => {
  assert.ok(isHypeMessage('KEKW'));
  assert.ok(isHypeMessage('WWWW'));
  assert.ok(isHypeMessage('bro 💀'));
  assert.ok(!isHypeMessage('what game is this'));
});

test('playlist parsing', () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,VIDEO="chunked"
chunked/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,VIDEO="720p60"
720p60/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=160000,VIDEO="audio_only"
audio_only/index.m3u8`;
  const p = parseMasterPlaylist(master, 'https://x.cloudfront.net/abc/master.m3u8');
  assert.equal(p.videos[0].height, 1080);
  assert.equal(p.videos.length, 2);
  assert.equal(p.audio, 'https://x.cloudfront.net/abc/audio_only/index.m3u8');

  const media = parseMediaPlaylist('#EXTM3U\n#EXTINF:10.000,\n0.ts\n#EXTINF:10.000,\n1-muted.ts\n#EXTINF:4.5,\n2.ts\n', 'https://h/a/index.m3u8');
  assert.equal(media.segments.length, 3);
  assert.equal(media.segments[2].startSec, 20);
  assert.equal(media.totalSec, 24.5);
});

test('spikeScore flags outliers only', () => {
  const xs = Array.from({ length: 100 }, (_, i) => (i === 50 ? 40 : 2 + (i % 3)));
  const s = spikeScore(xs);
  assert.equal(s[50], 1);
  assert.ok(s[10] < 0.2);
});

test('pickMoments: community clip + chat spike win; windows do not overlap', () => {
  const length = 3600;
  const chat = Array.from({ length: 180 }, (_, i) => ({ t: i * 20, rate: 2, hype: 0.05 }));
  chat[60] = { t: 1200, rate: 20, hype: 0.7 }; // spike at 20:00 (chat lags the moment)
  const loudness = Array.from({ length }, (_, i) => (i >= 2500 && i < 2510 ? -8 : -30));
  const m = pickMoments(
    {
      startSec: 0,
      length,
      communityClips: [{ title: 'insane play', views: 5000, offsetSec: 600, durationSec: 30 }],
      chat,
      loudness,
    },
    { count: 3, targetLen: 30, minLen: 15, maxLen: 60, chatDelaySec: 6 }
  );
  assert.ok(m.length >= 2);
  assert.equal(m[0].viewerTitle, 'insane play');
  assert.ok(m[0].startSec >= 595 && m[0].startSec <= 605);
  assert.ok(m.some((x) => x.startSec < 1200 && x.endSec > 1170), 'chat spike moment found (shifted earlier)');
  for (let i = 0; i < m.length; i++)
    for (let j = i + 1; j < m.length; j++) assert.ok(m[i].endSec <= m[j].startSec || m[j].endSec <= m[i].startSec);
  for (const x of m) assert.ok(x.endSec - x.startSec >= 12 && x.endSec - x.startSec <= 60);
});

test('pickMoments with loudness only (local file)', () => {
  const loud = Array.from({ length: 600 }, (_, i) => (i >= 300 && i < 306 ? -6 : -32 + Math.sin(i) * 0.5));
  const m = pickMoments({ startSec: 0, length: 600, communityClips: [], chat: [], loudness: loud }, { count: 2, targetLen: 20, minLen: 10, maxLen: 40, chatDelaySec: 0 });
  assert.ok(m[0].startSec < 303 && m[0].endSec > 303);
  assert.ok(m[0].reasons.some((r) => r.includes('dB')));
});

test('mergeRanges', () => {
  assert.deepEqual(mergeRanges([[10, 20], [0, 5], [18, 30]]), [[0, 5], [10, 30]]);
});

test('captions group and highlight words', () => {
  const words = [
    { s: 0, e: 0.3, w: 'no' },
    { s: 0.35, e: 0.6, w: 'way' },
    { s: 0.65, e: 1.0, w: 'bro!' },
    { s: 2.5, e: 2.8, w: 'again' },
  ];
  const lines = groupLines(words);
  assert.equal(lines.length, 2);
  const ass = buildAss(lines, { font: 'Arial', captionY: 1400, hook: { text: 'he did it {again}', y: 300, durationSec: 2.8 } });
  assert.ok(ass.includes('NO {\\c&H0000E6FF&') || ass.includes('{\\c&H0000E6FF&\\fscx108\\fscy108}NO'));
  assert.ok(!ass.includes('{again}'), 'braces stripped from user text');
  assert.equal((ass.match(/^Dialogue: 0/gm) || []).length, 4);
});

test('snapToWords never cuts a word', () => {
  const words = [
    { s: -0.4, e: 0.3, w: 'cut' },
    { s: 19.8, e: 20.6, w: 'end' },
  ];
  const [s, e] = snapToWords(words, 0, 20);
  assert.ok(s <= -0.4);
  assert.ok(e >= 20.6);
});

test('layout: corner facecam → split, big face → full, nothing → full', () => {
  const corner = Array.from({ length: 9 }, () => [[0.05, 0.72, 0.06, 0.1]]);
  const a = decideLayout(corner);
  assert.equal(a.mode, 'split');
  assert.ok(a.cam && a.cam.x < 0.2 && a.cam.y > 0.4);

  const big = Array.from({ length: 6 }, () => [[0.4, 0.2, 0.25, 0.4]]);
  const b = decideLayout(big);
  assert.equal(b.mode, 'full');
  assert.ok(Math.abs(b.focusX - 0.525) < 0.01);

  assert.equal(decideLayout([[], [], []]).mode, 'full');
  // a face that shows up once (a character in game) is ignored
  assert.equal(decideLayout([[[0.5, 0.5, 0.05, 0.08]], [], [], [], [], []]).mode, 'full');
});

test('video filter produces even crop sizes inside the source', () => {
  const f = buildVideoFilter(1920, 1080, { mode: 'split', cam: { x: 0.9, y: 0.9, w: 0.3, h: 0.3 }, focusX: 0.5, source: 'manual', note: '' });
  const crops = [...f.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].map((m) => m.slice(1).map(Number));
  for (const [w, h, x, y] of crops) {
    assert.equal(w % 2, 0);
    assert.equal(h % 2, 0);
    assert.ok(x + w <= 1920 && y + h <= 1080);
  }
  assert.match(buildVideoFilter(1920, 1080, { mode: 'full', focusX: 0.5, source: 'default', note: '' }), /crop=606:1080:657:0/);
});

test('parseSubtitles handles SRT and YouTube word-timed WebVTT', () => {
  const srt = `1
00:00:01,000 --> 00:00:02,000
no way bro

2
00:00:03,000 --> 00:00:04,000
clip it
`;
  const srtWords = parseSubtitles(srt);
  assert.equal(srtWords.length, 5);
  assert.equal(srtWords[0].w, 'no');
  assert.equal(srtWords[0].s, 1);
  assert.equal(srtWords[4].w, 'it');

  const vtt = `WEBVTT

00:00:05.000 --> 00:00:07.000
what<00:00:05.500><c> a</c><00:00:06.000><c> clutch</c>
`;
  const vttWords = parseSubtitles(vtt);
  assert.deepEqual(
    vttWords.map((w) => [w.w, w.s]),
    [['what', 5], ['a', 5.5], ['clutch', 6]]
  );
});

test('pickMoments respects minScore quality gate', () => {
  const loud = Array.from({ length: 300 }, (_, i) => (i >= 149 && i <= 151 ? -26 : -30 + Math.sin(i) * 2));
  const baseline = pickMoments(
    { startSec: 0, length: 300, communityClips: [], chat: [], loudness: loud },
    { count: 3, targetLen: 20, minLen: 10, maxLen: 40, chatDelaySec: 0, minScore: 0.05 }
  );
  assert.ok(baseline.length > 0);
  const gated = pickMoments(
    { startSec: 0, length: 300, communityClips: [], chat: [], loudness: loud },
    { count: 3, targetLen: 20, minLen: 10, maxLen: 40, chatDelaySec: 0, minScore: baseline[0].score + 0.05 }
  );
  assert.equal(gated.length, 0);
});

test('isFullCamGame identifies fullscreen camera categories', () => {
  assert.ok(isFullCamGame('Just Chatting'));
  assert.ok(isFullCamGame('irl'));
  assert.ok(isFullCamGame('Podcast', ['podcast']));
  assert.ok(!isFullCamGame('VALORANT'));
});

test('config merging, game filter, cooldown, and retention cleanup', async () => {
  const merged = mergePipelineOptions(
    DEFAULT_OPTIONS,
    { defaults: { count: 4, minScore: 0.2 }, hooks: { webhookUrl: 'https://example.com/hook' } },
    { login: 'xqc', layout: 'split', cam: { x: 0.1, y: 0.8, w: 0.25 }, count: 6 },
    { count: 3 }
  );
  assert.equal(merged.count, 3); // CLI overrides channel
  assert.equal(merged.layout, 'split'); // channel overrides defaults
  assert.equal(merged.minScore, 0.2); // config default applied
  assert.equal(merged.hooks?.webhookUrl, 'https://example.com/hook');

  assert.ok(matchesGameFilter('VALORANT', { skipGames: ['Just Chatting'] }));
  assert.ok(!matchesGameFilter('Just Chatting', { skipGames: ['Just Chatting'] }));
  assert.ok(matchesGameFilter('Counter-Strike', { allowGames: ['counter-strike'] }));
  assert.ok(!matchesGameFilter('Dota 2', { allowGames: ['counter-strike'] }));

  const now = Date.parse('2026-11-19T12:00:00Z');
  // VOD started 11:00, lasted 50m (ended 11:50) -> needs 10 more min for 20m cooldown
  const wait = isVodReady({ createdAt: '2026-11-19T11:00:00Z', lengthSec: 3000, status: 'RECORDED' }, 20, now);
  assert.equal(wait.ready, false);
  assert.equal(wait.waitMin, 10);
  // VOD started 10:00, lasted 60m (ended 11:00) -> ready
  const ready = isVodReady({ createdAt: '2026-11-19T10:00:00Z', lengthSec: 3600, status: 'RECORDED' }, 20, now);
  assert.equal(ready.ready, true);

  // Retention cleanup
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clipsnipe-test-'));
  try {
    const oldDir = path.join(tmp, 'xqc', 'vod-old');
    const newDir = path.join(tmp, 'xqc', 'vod-new');
    await fs.promises.mkdir(oldDir, { recursive: true });
    await fs.promises.mkdir(newDir, { recursive: true });
    await fs.promises.writeFile(path.join(oldDir, 'clips.json'), JSON.stringify({ createdAt: '2026-10-01T00:00:00Z' }));
    await fs.promises.writeFile(path.join(newDir, 'clips.json'), JSON.stringify({ createdAt: '2026-11-18T00:00:00Z' }));
    const removed = await pruneOldClips(tmp, 14, now);
    assert.equal(removed.length, 1);
    assert.ok(!fs.existsSync(oldDir));
    assert.ok(fs.existsSync(newDir));
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('buildHookEnv exposes expected CLIPSNIPE_* variables', () => {
  const env = buildHookEnv({
    channel: 'xqc',
    game: 'VALORANT',
    outDir: '/clips/xqc/vod-1',
    manifestFile: '/clips/xqc/vod-1/clips.json',
    clip: {
      rank: 1,
      file: '/clips/xqc/vod-1/01-play.mp4',
      title: 'Insane play',
      startSec: 100,
      endSec: 130,
      score: 0.85,
      reasons: ['chat 5x'],
      sourceLink: 'https://www.twitch.tv/videos/1?t=0h01m40s',
    },
  });
  assert.equal(env.CLIPSNIPE_CHANNEL, 'xqc');
  assert.equal(env.CLIPSNIPE_TITLE, 'Insane play');
  assert.equal(env.CLIPSNIPE_FILE, '/clips/xqc/vod-1/01-play.mp4');
  assert.equal(env.CLIPSNIPE_SCORE, '0.85');
});

test('renderClip executes full FX + blur-bg + ASS progress bar & watermark pipeline', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clipsnipe-fx-'));
  try {
    const src = path.join(tmp, 'in.mp4');
    const ass = path.join(tmp, 'fx.ass');
    const out = path.join(tmp, 'out.mp4');
    await run(FFMPEG, [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      src,
    ]);
    const lines = groupLines([
      { s: 0.1, e: 0.5, w: 'insane' },
      { s: 0.55, e: 1.0, w: 'clutch!' },
    ]);
    await fs.promises.writeFile(
      ass,
      buildAss(lines, {
        font: 'Arial',
        style: 'neon',
        captionY: 1340,
        hook: { text: 'CLUTCH MOMENT', y: 300, durationSec: 1.2 },
        watermark: '@xqc',
        progressBar: { durationSec: 1.5 },
      }),
      'utf8'
    );
    await renderClip({
      input: src,
      offsetSec: 0,
      durationSec: 1.5,
      peakOffsetSec: 0.75,
      layout: { mode: 'blur-bg', focusX: 0.5, source: 'manual', note: 'test' },
      assFile: ass,
      output: out,
      fps: 30,
      effects: {
        vibrance: true,
        vignette: true,
        fade: true,
        peakZoom: true,
        peakShake: true,
        progressBar: true,
        watermark: '@xqc',
      },
    });
    const stat = await fs.promises.stat(out);
    assert.ok(stat.size > 10_000, 'rendered MP4 should be non-empty');
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('LiveChatDetector triggers on live chat spike and respects cooldown', () => {
  const det = new LiveChatDetector({ spikeMultiplier: 3.0, minBurstMsgs: 6, clipCooldownSec: 45, warmupSec: 10 });
  // 20 seconds of steady 1 msg/sec chat
  for (let t = 0; t < 20; t++) {
    det.recordMessage('hello chat', t);
    assert.equal(det.evaluate(t).trigger, false);
  }
  // Sudden hype spike at t=21..22 (10 msgs in 2 seconds)
  for (let i = 0; i < 6; i++) det.recordMessage('KEKW NO WAY', 21);
  for (let i = 0; i < 6; i++) det.recordMessage('CLIP IT 💀', 22);
  const hit = det.evaluate(22);
  assert.equal(hit.trigger, true);
  assert.ok(hit.rate >= 3);
  // Immediately after, cooldown prevents double-triggering
  for (let i = 0; i < 8; i++) det.recordMessage('LULW', 25);
  assert.equal(det.evaluate(25).trigger, false);
});

test('parseLiveMediaPlaylist filters out Twitch stitched pre-roll ads and keeps live .ts segments', () => {
  const m3u8 = `#EXTM3U
#EXTINF:2.000,Amazon|2474283100495.0
https://cdn.example/ad1.mp4
#EXTINF:2.000,live
https://cdn.example/live1.ts
#EXTINF:2.000,live
https://cdn.example/live2.ts
`;
  const entries = parseLiveMediaPlaylist(m3u8, 'https://cdn.example/index.m3u8');
  assert.equal(entries.length, 3);
  assert.equal(entries[0].isAd, true);
  assert.equal(entries[1].isAd, false);
  assert.equal(entries[2].isAd, false);
});

test('smartTrimFromLoudness trims dead air from a 90s live capture around the reaction peak', () => {
  // 90s clip: quiet dead air 0..29s, active hype reaction 30..62s (peak at 48s), quiet trailing 63..89s
  const loud = Array.from({ length: 90 }, (_, i) => {
    if (i >= 46 && i <= 50) return -6;
    if (i >= 30 && i <= 62) return -18;
    return -38;
  });
  const res = smartTrimFromLoudness(loud, { minLen: 20, maxLen: 90 });
  assert.equal(res.trimmed, true);
  assert.ok(res.startSec >= 24 && res.startSec <= 32, `expected start near 30s, got ${res.startSec}`);
  assert.ok(res.endSec >= 60 && res.endSec <= 68, `expected end near 62s, got ${res.endSec}`);
  assert.ok(res.peakSec >= 46 && res.peakSec <= 50);
});

test('autoHeader generates catchy headers and wrapHeader splits cleanly into 2 balanced lines', () => {
  // Viewer clip title wins over generic game name
  assert.equal(
    autoHeader('Grand Theft Auto VI', 'PLAYING GTA 6 ALL NIGHT', { viewerTitle: 'NO SLEEP IS CRAZY 😭😭' }),
    'NO SLEEP IS CRAZY'
  );
  // Punchy spoken hook quote wins when there is no viewer title
  assert.equal(
    autoHeader('VALORANT', 'Ranked grind', { spokenText: 'Wait no way he just hit that!' }),
    'WAIT NO WAY HE JUST HIT THAT!'
  );
  // Signal-aware catchy header when only chat/audio signals exist
  const sigHeader = autoHeader('Grand Theft Auto VI', 'Live stream', { reasons: ['laugh/hype spam in chat'], channel: 'xqc' });
  assert.ok(sigHeader && sigHeader.includes('GTA 6') && sigHeader.length > 5);
  // Plain (game, streamTitle) fallback remains backwards compatible
  assert.equal(autoHeader('Grand Theft Auto VI', 'anything'), 'GTA 6');

  // 2-line balanced wrapping
  const wrapped = wrapHeader('WAIT FOR THIS GTA 6 MOMENT', 20);
  assert.equal(wrapped.length, 2);
  assert.ok(wrapped.every((l) => l.length <= 20));
});

test('LiveChatDetector triggers on unique-viewer chat trigger words and ignores bots/spam', () => {
  const det = new LiveChatDetector({
    triggerWords: ['clip it', 'no way'],
    triggerMinUsers: 2,
    triggerWindowSec: 6,
    clipCooldownSec: 45,
  });
  // Single user spamming twice should NOT trigger when triggerMinUsers = 2
  det.recordMessage('CLIP IT', 10, 'spammer1');
  det.recordMessage('clip it!!', 11, 'spammer1');
  assert.equal(det.evaluate(11).trigger, false);
  // Bot saying it should be ignored
  det.recordMessage('clip it', 12, 'nightbot');
  assert.equal(det.evaluate(12).trigger, false);
  // Second unique human viewer within 6s triggers immediately
  det.recordMessage('bro clip it', 13, 'viewer2');
  const hit = det.evaluate(13);
  assert.equal(hit.trigger, true);
  assert.match(hit.reason, /trigger word "clip it" \(2 viewers\)/i);
  // Cooldown prevents re-triggering right away
  det.recordMessage('no way', 15, 'viewer3');
  det.recordMessage('no way', 16, 'viewer4');
  assert.equal(det.evaluate(16).trigger, false);
});

test('LiveChatDetector Tier 1: 7TV emote storm, live audio spike, silent suppression, and quality gate', () => {
  // 1. Custom 7TV emote storm
  const det = new LiveChatDetector({ spikeMultiplier: 3.0, minBurstMsgs: 6, clipCooldownSec: 45, warmupSec: 10, triggerWords: [] });
  det.setEmotes(['myCustomEmote']);
  for (let t = 0; t < 16; t++) {
    det.recordMessage('normal chat', t, `u${t}`);
    det.recordAudioDb(-26, t);
  }
  for (let i = 0; i < 6; i++) det.recordMessage('myCustomEmote', 17, `storm${i}`);
  const storm = det.evaluate(17);
  assert.equal(storm.trigger, true);
  assert.match(storm.reason, /mycustomemote|chat/i);

  // 2. Standalone live audio spike (even with quiet chat)
  const audioDet = new LiveChatDetector({ warmupSec: 10, clipCooldownSec: 45, audioSpikeDb: 11, triggerWords: [] });
  for (let t = 0; t < 16; t++) audioDet.recordAudioDb(-30, t);
  audioDet.recordAudioDb(-14, 17);
  const aHit = audioDet.evaluate(17);
  assert.equal(aHit.trigger, true);
  assert.match(aHit.reason, /audio spike/i);

  // 3. Silent/AFK audio suppresses non-trigger-word chat spikes
  const silentDet = new LiveChatDetector({ warmupSec: 10, clipCooldownSec: 45, triggerWords: [] });
  for (let t = 0; t < 16; t++) {
    silentDet.recordMessage('hi', t, `a${t}`);
    silentDet.recordAudioDb(-55, t);
  }
  for (let i = 0; i < 12; i++) silentDet.recordMessage('WELCOME RAIDERS', 17, `raider${i}`);
  silentDet.recordAudioDb(-55, 17);
  assert.equal(silentDet.evaluate(17).trigger, false);

  // 4. Temporal alignment in smartTrimFromLoudness locks onto anchorSec instead of earlier noise
  const loud = Array.from({ length: 90 }, (_, i) => (i === 10 ? -4 : i === 70 ? -8 : -32));
  const aligned = smartTrimFromLoudness(loud, { minLen: 20, maxLen: 45, anchorSec: 72 });
  assert.ok(aligned.peakSec >= 65 && aligned.peakSec <= 75, `expected peak near 70s, got ${aligned.peakSec}`);

  // 5. Post-capture 0-100 quality gate
  const weak = scoreLiveClip({
    chatMult: 1.2, hypeRatio: 0.05, emoteConcentration: 0, audioPeakOverBaselineDb: 1,
    wordCount: 1, hasTranscript: true, isManual: false, isTriggerWord: false,
  }, 45);
  assert.equal(weak.pass, false);
  const strong = scoreLiveClip({
    chatMult: 3.5, hypeRatio: 0.6, emoteConcentration: 0.5, audioPeakOverBaselineDb: 12,
    wordCount: 20, hasTranscript: true, isManual: false, isTriggerWord: false,
  }, 45);
  assert.equal(strong.pass, true);
  assert.ok(strong.score >= 70);
  const manualWeak = scoreLiveClip({
    chatMult: 1.0, hypeRatio: 0, emoteConcentration: 0, audioPeakOverBaselineDb: 0,
    wordCount: 0, hasTranscript: false, isManual: true, isTriggerWord: false,
  }, 45);
  assert.equal(manualWeak.pass, true);

  // Driving while chatting (moderate motion, talking volume, plain speech) is not a clip;
  // the same motion with laughing / reactions in the speech is
  const chatter = scoreLiveClip({
    chatMult: 1, hypeRatio: 0, emoteConcentration: 0, audioPeakOverBaselineDb: 6, visualMult: 2.3,
    wordCount: 40, hasTranscript: true, speechPoints: 0, isManual: false, isTriggerWord: false,
  }, 45);
  assert.equal(chatter.pass, false);
  const funny = scoreLiveClip({
    chatMult: 1, hypeRatio: 0, emoteConcentration: 0, audioPeakOverBaselineDb: 10, visualMult: 2.3,
    wordCount: 40, hasTranscript: true, speechPoints: 24, speechNotes: ['laughing ×2'], isManual: false, isTriggerWord: false,
  }, 45);
  assert.equal(funny.pass, true);
});

test('Visual action detector: parses FFmpeg scdet, triggers on live action with 0 chat, skips static BRB screens', () => {
  const parsed = parseScdetOutput(
    'lavfi.scd.mafd=0.000\nlavfi.scd.score=0.000\nlavfi.scd.mafd=4.500\nlavfi.scd.score=3.200\nlavfi.scd.mafd=16.500\nlavfi.scd.score=28.400\n'
  );
  assert.equal(parsed.motion, 10.5);
  assert.equal(parsed.peakCut, 28.4);

  // 1. Live action + audio agreement triggers with ZERO chat messages
  const det = new LiveChatDetector({ warmupSec: 10, clipCooldownSec: 45, triggerWords: [], visualTrigger: true });
  for (let t = 0; t < 16; t++) {
    det.recordVisual(4.0, 2.0, t);
    det.recordAudioDb(-28, t);
  }
  // a single loud word while the camera swings is everyday gameplay, not a moment
  const blip = new LiveChatDetector({ warmupSec: 10, clipCooldownSec: 45, triggerWords: [], visualTrigger: true });
  for (let t = 0; t < 16; t++) {
    blip.recordVisual(4.0, 2.0, t);
    blip.recordAudioDb(-28, t);
  }
  blip.recordVisual(12.0, 26.0, 17);
  blip.recordAudioDb(-20, 17);
  assert.equal(blip.evaluate(17).trigger, false);
  // …but a reaction that stays loud (yelling / laughing / gunfire) over the motion does trigger
  det.recordAudioDb(-21, 15);
  det.recordVisual(12.0, 26.0, 17);
  det.recordAudioDb(-20, 17);
  const hit = det.evaluate(17);
  assert.equal(hit.trigger, true);
  assert.match(hit.reason, /action \+ audio/i);

  // 2. Standalone huge visual spike (e.g. crash/explosion) triggers with 0 chat & steady audio
  const visOnly = new LiveChatDetector({ warmupSec: 10, clipCooldownSec: 45, triggerWords: [], visualTrigger: true });
  for (let t = 0; t < 16; t++) visOnly.recordVisual(4.0, 2.0, t);
  visOnly.recordVisual(24.0, 45.0, 17);
  const vHit = visOnly.evaluate(17);
  assert.equal(vHit.trigger, true);
  assert.match(vHit.reason, /visual action spike/i);

  // 2b. Real 1080p GTA numbers: calm driving (~0.5 mafd) then sustained action (7–14 mafd), steady audio, no chat
  const real = new LiveChatDetector({ warmupSec: 10, clipCooldownSec: 45, triggerWords: [], visualTrigger: true });
  for (let t = 0; t < 40; t += 2) real.recordVisual(t % 4 ? 0.4 : 0.9, 1.0, t);
  assert.equal(real.evaluate(39).trigger, false);
  real.recordVisual(7.2, 10.3, 40);
  assert.equal(real.evaluate(40).trigger, false, 'one busy segment alone (e.g. a cutscene cut) is not enough');
  real.recordVisual(9.9, 8.7, 42);
  const rHit = real.evaluate(42);
  assert.equal(rHit.trigger, true);
  assert.match(rHit.reason, /visual action spike/i);
  // the quality gate wants the streamer/game to react to it: big motion with flat audio is often
  // just a menu or a camera whip, while the same motion with a loud reaction is kept
  const flatQ = scoreLiveClip({
    chatMult: 1, hypeRatio: 0, emoteConcentration: 0, audioPeakOverBaselineDb: 6,
    visualMotion: 9.9, visualMult: rHit.visualMult, wordCount: 0, hasTranscript: false, isManual: false, isTriggerWord: false,
  }, 45);
  assert.equal(flatQ.pass, false);
  const visQ = scoreLiveClip({
    chatMult: 1, hypeRatio: 0, emoteConcentration: 0, audioPeakOverBaselineDb: 10,
    visualMotion: 9.9, visualMult: rHit.visualMult, wordCount: 0, hasTranscript: false, isManual: false, isTriggerWord: false,
  }, 45);
  assert.equal(visQ.pass, true);

  // 3. Static BRB / menu screen suppresses non-trigger-word chat spikes
  const brb = new LiveChatDetector({ warmupSec: 10, clipCooldownSec: 45, triggerWords: [], visualTrigger: true });
  for (let t = 0; t < 16; t++) {
    brb.recordVisual(0.2, 0.1, t);
    brb.recordAudioDb(-24, t);
    brb.recordMessage('waiting', t, `w${t}`);
  }
  for (let i = 0; i < 12; i++) brb.recordMessage('HYPE', 17, `h${i}`);
  brb.recordVisual(0.2, 0.1, 17);
  assert.equal(brb.evaluate(17).trigger, false);
});

test('Baked-in header detection: static bright text in the top band vs. moving game footage', async () => {
  const { staticBrightFraction } = await import('../src/enhance.ts');
  const size = 1000;
  const moving = [0, 1, 2, 3].map((k) => Buffer.from(Array.from({ length: size }, (_, i) => (i * 37 + k * 91) % 256)));
  assert.ok(staticBrightFraction(moving, size) < 0.01);
  const withText = moving.map((b) => {
    const c = Buffer.from(b);
    for (let i = 0; i < 60; i++) c[i] = 240; // 6% of the band is identical white header text
    return c;
  });
  assert.ok(staticBrightFraction(withText, size) >= 0.05);
  assert.equal(staticBrightFraction([withText[0]], size), 0, 'needs several frames');
});

test('Header picks what happened in the highlight from the timed transcript', async () => {
  const { bestSpokenHeader } = await import('../src/captions.ts');
  const say = (text: string, start: number) =>
    text.split(' ').map((w, i) => ({ s: start + i * 0.3, e: start + i * 0.3 + 0.25, w, p: 0.9 }));
  const words = [
    ...say('Push her in the pool.', 5.7),
    ...say('Ha ha ha!', 7.3),
    ...say("That's all you had to say, man!", 15.2),
    ...say('Shit, stop!', 17.5),
    ...say('I killed her.', 27.1),
    ...say('How much money did you make?', 30),
  ];
  assert.equal(bestSpokenHeader(words, 26)?.text, 'I KILLED HER');
  // a plain question near the peak is not a header
  assert.equal(bestSpokenHeader(say('How much money did you make?', 10), 10), undefined);
  // never cut a quote mid-sentence
  assert.equal(bestSpokenHeader(say('I genuinely do not know why we keep doing this because', 3), 3), undefined);
  // the untimed fallback still finds a punchy line
  assert.equal(autoHeader('VALORANT', 'Ranked grind', { spokenText: 'ok so anyway. Bro he just crashed the car!' }), 'HE JUST CRASHED THE CAR!');
  // empty reaction-only filler, small talk, and repeated-word garble are skipped as headers
  assert.equal(bestSpokenHeader(say('Oh my god.', 1)), undefined);
  assert.equal(bestSpokenHeader(say('This is crazy!', 1)), undefined);
  assert.equal(bestSpokenHeader(say('Have a nice evening!', 1)), undefined);
  assert.equal(bestSpokenHeader(say("All fake you're ugly ugly.", 1)), undefined);
});

test('Quality gate drops heard-but-unreacted clips; action-only hooks stay honest', () => {
  // noobtoons-style: big motion + loud game audio, streamer just chatting, chat quiet
  const flat = scoreLiveClip({
    chatMult: 1.1, hypeRatio: 0, emoteConcentration: 0, audioPeakOverBaselineDb: 11, visualMult: 4.3,
    wordCount: 45, hasTranscript: true, speechPoints: 2, isManual: false, isTriggerWord: false,
  }, 45);
  assert.equal(flat.pass, false);
  assert.ok(flat.breakdown.includes('no reaction'));
  // same moment with the streamer actually reacting survives
  const reacted = scoreLiveClip({
    chatMult: 1.1, hypeRatio: 0, emoteConcentration: 0, audioPeakOverBaselineDb: 11, visualMult: 4.3,
    wordCount: 45, hasTranscript: true, speechPoints: 16, isManual: false, isTriggerWord: false,
  }, 45);
  assert.equal(reacted.pass, true);

  // motion-only clips no longer get "IT ESCALATED FAST"
  assert.equal(
    autoHeader('Grand Theft Auto VI', '', { reasons: ['live visual action spike (4.3× motion, cut 7)', 'smart-trimmed from 90s'], channel: 'x' }),
    'GTA 6'
  );
  // smart-trim alone is not "loud"
  const h = autoHeader('Grand Theft Auto VI', '', { reasons: ['manual live snipe', 'smart-trimmed from 90s'], channel: 'x' });
  assert.ok(h && !/INSANE REACTION|GOES CRAZY/.test(h), h);
  // a real loud reaction over action still gets a dramatic hook
  const loud = autoHeader('Grand Theft Auto VI', '', { reasons: ['live action + audio (4.0× motion, +11 dB, +6 dB over talk)'], channel: 'x' });
  assert.ok(loud && loud !== 'GTA 6');
});

test('Headers keep (censored) sweary reactions and fix Whisper spacing; viral rating gates at 7', async () => {
  const { bestSpokenHeader, tidyWhisperText } = await import('../src/captions.ts');
  const { rateClip } = await import('../src/rating.ts');
  const w = (text: string) => text.split(' ').map((t, i) => ({ w: t, s: i * 0.4, e: i * 0.4 + 0.35 }));
  const words = w("Your son's a cougar fan and he's not afraid to pay for tickets. Are you fucking serious? You fucked your son! Oh, no bitch! No bitch!");
  const h = bestSpokenHeader(words);
  assert.ok(h?.strong);
  assert.match(h!.text, /F\*CK/);
  assert.equal(tidyWhisperText("she's mongin' all y 'all call me spider -man 7 ,000 beans"), "she's mongin' all y'all call me spider-man 7,000 beans");
  // "if I wait" is not a reaction
  assert.notEqual(bestSpokenHeader(w('What I think is gonna happen is if I wait.'))?.strong, true);

  const hot = rateClip({ qualityScore: 78, words, durationSec: 17, hasFacecam: false });
  assert.ok(hot.rating >= 7, `expected ≥7, got ${hot.rating}`);
  const flat = rateClip({ qualityScore: 95, words: w('The story is a bit slow though. I should probably play music.'), durationSec: 30, hasFacecam: false });
  assert.ok(flat.rating < 7, `loud but flat should fail, got ${flat.rating}`);
  assert.equal(rateClip({ qualityScore: 60, words: null, durationSec: 20, hasFacecam: false }).rating, 6);
});

test('Chat reaction after the moment: a crowd laughing counts, a few regulars spamming does not', async () => {
  const { LiveChatDetector } = await import('../src/live.ts');
  const { rateClip, chatReactionPoints } = await import('../src/rating.ts');
  const det = new LiveChatDetector({ warmupSec: 0, triggerWords: [] });
  // normal chat: ~1 different person every 2s for 2 minutes
  for (let t = 0; t < 120; t += 2) det.recordMessage('lets go lucia', t, `u${t % 20}`);
  // moment at t=120: 25 different people laugh / say clip it over the next 20s
  for (let i = 0; i < 25; i++) det.recordMessage(i % 5 ? 'KEKW KEKW' : 'clip it', 121 + i * 0.8, `fan${i}`);
  const crowd = det.chatReaction(115, 145);
  assert.ok(crowd.reactors >= 25 && crowd.lift > 1.5, JSON.stringify(crowd));
  assert.ok(chatReactionPoints(crowd) >= 2);

  const quiet = new LiveChatDetector({ warmupSec: 0, triggerWords: [] });
  for (let t = 0; t < 120; t += 2) quiet.recordMessage('hi', t, `u${t % 20}`);
  for (let i = 0; i < 12; i++) quiet.recordMessage('LUL', 121 + i, `reg${i % 2}`);
  assert.equal(chatReactionPoints(quiet.chatReaction(115, 145)), 0);

  // a deadpan streamer line chat lost it over now clears the bar
  const w = (text: string) => text.split(' ').map((t, i) => ({ w: t, s: i * 0.4, e: i * 0.4 + 0.35 }));
  const words = w('So I gave him seventeen gummies. Are you serious? I forgot to check his pulse.');
  const without = rateClip({ qualityScore: 70, words, durationSec: 18, hasFacecam: false });
  const withChat = rateClip({ qualityScore: 70, words, durationSec: 18, hasFacecam: false, chat: crowd });
  assert.ok(without.rating < 7 && withChat.rating >= 7, `${without.rating} → ${withChat.rating}`);
});

test('Small streams: audience-adaptive weights and best-of-hour slots', async () => {
  const { bestOfHourSlot } = await import('../src/live.ts');
  const { audienceProfile, rateClip } = await import('../src/rating.ts');

  // audience profile
  assert.deepEqual(audienceProfile(2), { active: 2, chatWeight: 0, crowdTarget: 3 });
  assert.equal(audienceProfile(60).chatWeight, 1);
  assert.equal(audienceProfile(60).crowdTarget, 10);

  // the same streamer reaction is worth more when chat can't vouch for anything
  const w = (text: string) => text.split(' ').map((t, i) => ({ w: t, s: i * 0.4, e: i * 0.4 + 0.35 }));
  const words = w('No way! He just ran me over! Bro what was that?');
  const big = rateClip({ qualityScore: 45, words, durationSec: 18, hasFacecam: false, chatWeight: 1 });
  const tiny = rateClip({ qualityScore: 45, words, durationSec: 18, hasFacecam: false, chatWeight: 0 });
  assert.ok(tiny.rating > big.rating, `${big.rating} vs ${tiny.rating}`);

  // slots: 3 per hour, floor 4
  const o = { floor: 4, perHour: 3, minRating: 7 };
  const now = 10_000_000;
  const clip = (rating: number, candidate: boolean, minsAgo = 5) =>
    ({ rank: 1, file: `${rating}.mp4`, title: '', startSec: 0, endSec: 20, score: 0, reasons: [], rating, candidate, createdAtMs: now - minsAgo * 60_000 });
  assert.equal(bestOfHourSlot([], 3.5, o, now).keep, false); // under floor
  assert.equal(bestOfHourSlot([], 4.5, o, now).keep, true); // empty hour → keep
  const full = [clip(5, true), clip(6, true), clip(8, false)];
  const better = bestOfHourSlot(full, 5.5, o, now);
  assert.ok(better.keep && better.evict?.rating === 5); // replaces the weakest candidate
  assert.equal(bestOfHourSlot(full, 4.8, o, now).keep, false); // not better than any
  assert.equal(bestOfHourSlot([clip(8, false), clip(9, false), clip(7.5, false)], 6.9, o, now).keep, false); // hour full of 7+
  assert.equal(bestOfHourSlot([clip(5, true, 90), clip(6, true, 70), clip(8, false, 65)], 4.2, o, now).keep, true); // older than an hour don't count
});

test('Quiet streams: loudness is judged against the stream itself, and a dry spell relaxes triggers', async () => {
  const { LiveChatDetector } = await import('../src/live.ts');
  // A quiet-mic stream: normal talk around -40 dB, the streamer yelling peaks at -28 dB (never -18)
  const mk = () => {
    const d = new LiveChatDetector({ warmupSec: 10, clipCooldownSec: 45, triggerWords: [], visualTrigger: false, droughtSec: 600 });
    for (let t = 0; t < 200; t++) d.recordAudioDb(-40 + (t % 7 === 0 ? 3 : 0), t);
    return d;
  };
  const d = mk();
  d.recordAudioDb(-27, 200);
  assert.equal(d.evaluate(200).trigger, true, 'a yell that is loud for this stream should trigger');

  // dry spell: a smaller (+9 dB) bump doesn't trigger normally, but does after 10 quiet minutes
  const early = mk();
  early.recordAudioDb(-31, 200);
  assert.equal(early.evaluate(200).trigger, false);
  const late = new LiveChatDetector({ warmupSec: 10, clipCooldownSec: 45, triggerWords: [], visualTrigger: false, droughtSec: 600 });
  for (let t = 0; t < 700; t++) late.recordAudioDb(-40 + (t % 7 === 0 ? 3 : 0), t);
  late.recordAudioDb(-31, 700);
  const hit = late.evaluate(700);
  assert.equal(hit.trigger, true);
  assert.match(hit.reason, /quiet-spell/);
});

test('Startle: a scream / jumpscare with no words still counts as a reaction', async () => {
  const { rateClip, startleDbFrom } = await import('../src/rating.ts');
  const { autoHeader } = await import('../src/captions.ts');
  // quiet game talk around -30 dB, then a jump to -14 dB at second 16
  const loud = Array.from({ length: 20 }, (_, i) => (i === 16 ? -14 : i === 17 ? -18 : -30));
  const jump = startleDbFrom(loud, 2, 18);
  assert.ok(jump >= 15, String(jump));
  assert.equal(startleDbFrom(Array(20).fill(-30), 2, 18), 0);

  const w = (text: string) => text.split(' ').map((t, i) => ({ w: t, s: i * 0.4, e: i * 0.4 + 0.35 }));
  const words = w("Yeah, I am don't worry. It's just filled with a bunch of algae and bugs.");
  const before = rateClip({ qualityScore: 24, words, durationSec: 18, hasFacecam: false, chatWeight: 0.04 });
  const after = rateClip({ qualityScore: 24, words, durationSec: 18, hasFacecam: false, chatWeight: 0.04, startleDb: jump });
  assert.ok(after.rating >= before.rating + 2, `${before.rating} → ${after.rating}`);
  assert.ok(after.rating >= 4, 'a small-stream jumpscare clears the best-of-hour floor');
  assert.match(autoHeader('Grand Theft Auto VI', '', { reasons: ['manual live snipe', 'startle +16 dB'], channel: 'x' })!, /WAIT FOR IT|COMING|JUMPSCARE/);
});

test('Slurs are masked in anything that gets posted', async () => {
  const { maskSlurs, buildSrt } = await import('../src/captions.ts');
  assert.equal(maskSlurs('light easy sexy niggas shit'), 'light easy sexy n***** shit');
  assert.equal(maskSlurs('This nigga is 30'), 'This n**** is 30');
  assert.equal(maskSlurs('what a fag'), 'what a f***');
  assert.equal(maskSlurs('nice figure, fight, retarded'), 'nice figure, fight, r*******');
  assert.match(buildSrt([{ start: 0, end: 1, words: [{ w: 'yo', s: 0, e: 0.5 }, { w: 'nigga', s: 0.5, e: 1 }] }] as any), /yo n\*\*\*\*/);
});

test('Startle ignores silence → normal talking (not a scare)', async () => {
  const { startleDbFrom } = await import('../src/rating.ts');
  // real mike4ruls #08 capture tail: a silent gap then ordinary talking
  const gap = [-31, -16, -31, -26, -24, -20, -14, -31, -25, -23, -22, -24, -26, -13, -20, -51, -51, -51, -14, -13];
  assert.ok(startleDbFrom(gap, 0, gap.length) < 12, String(startleDbFrom(gap, 0, gap.length)));
  // a real scream over ordinary talk still counts
  const scream = [-26, -24, -25, -27, -24, -26, -25, -24, -26, -9, -12, -25, -24, -26];
  assert.ok(startleDbFrom(scream, 0, scream.length) >= 12);
});

test('summarizePunchline turns long literal lines into catchy viral headers', async () => {
  const { summarizePunchline, suggestHeaderIdeas } = await import('../src/captions.ts');
  const w = (text: string) => text.split(' ').map((t, i) => ({ w: t, s: i * 0.3, e: i * 0.3 + 0.25 }));
  assert.match(summarizePunchline(w("Oh my god yo I didn't kill him that was him"))!, /DENYING|BLAMING/);
  assert.match(summarizePunchline(w("I was about to go rob this bank right now"))!, /ROBBERY|HEIST/);
  assert.match(summarizePunchline(w("I did all of that for a thousand dollars bro"))!, /NOTHING|WORTH|SCAMMED/);
  const ideas = suggestHeaderIdeas('Grand Theft Auto VI', 'Live stream', { words: w("I didn't kill him that was him"), channel: 'justmaliyah' });
  assert.ok(ideas.length >= 3);
});
