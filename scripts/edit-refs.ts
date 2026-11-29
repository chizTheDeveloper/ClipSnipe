/**
 * Edit-style reference dataset from YouTube Shorts: which edits do a channel's breakout Shorts use that its flops don't?
 *
 *   npm run refs -- stats              rank every channel's Shorts against that channel's own median (metadata only)
 *   npm run refs -- download           fetch the top / bottom picks (needs yt-dlp: python -m pip install yt-dlp)
 *   npm run refs -- extract            derive each Short's edit plan: cuts, layout per shot, face close-ups, zoom cuts,
 *                                      flash transitions, loudness stings, speech pacing
 *   npm run refs -- report             compare top vs bottom per channel
 *   npm run refs -- all                all four in order
 *
 * Options: --limit N (picks per tier per channel), --force (redo extract), --no-speech (skip Whisper).
 * Channels live in refs/channels.json ("groupBy": "hashtag" ranks a Short only against Shorts about the same game,
 * because on gameplay channels the game decides views more than the edit). Everything is written under refs/
 * (gitignored). Downloads are slow on purpose and for private analysis only: don't republish them.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loudnessPerSecond } from '../src/loudness.ts';
import { detectFaces, localCapabilities, transcribe, type Word } from '../src/local-ml.ts';
import { FFMPEG, PYTHON, probeVideo, run } from '../src/proc.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const REFS = path.join(ROOT, 'refs');
const CHANNELS_FILE = path.join(REFS, 'channels.json');
const INDEX_FILE = path.join(REFS, 'index.json');
const VIDEOS = path.join(REFS, 'videos');
const EDITS = path.join(REFS, 'edits');
const REPORT_FILE = path.join(REFS, 'report.json');

/** share of a channel's Shorts taken from each end */
const TIER_PCT = 0.1;
const TIER_MIN = 3;
const TIER_MAX = 15;
/** newest Shorts haven't finished collecting views; the flat listing is newest-first */
const SKIP_NEWEST = 5;
/** a hashtag group needs this many Shorts to have its own median */
const MIN_GROUP = 8;

interface Channel {
  name: string;
  url: string;
  /** what this channel teaches, e.g. clip-irl / self-edit-gaming / gameplay-only */
  kind: string;
  groupBy?: 'channel' | 'hashtag';
  notes?: string;
}

interface ShortRow {
  id: string;
  channel: string;
  kind: string;
  title: string;
  views: number;
  group: string;
  /** views ÷ the median of its group */
  ratio: number;
  tier: 'top' | 'bottom' | null;
}

const SEED: Channel[] = [
  {
    name: 'Succesful Celebrity',
    url: 'https://www.youtube.com/@SuccesfulCelebrity/shorts',
    kind: 'clip-irl',
    notes: 'jump-cut zooms, *ACTION* labels, one-word captions, chat bubbles, "!" pop, green flash',
  },
  {
    name: "Moon's Refuge",
    url: 'https://www.youtube.com/@MoonsRefuge/shorts',
    kind: 'self-edit-gaming',
    notes: 'layout switches per beat, full-screen face close-up on reaction, move stat cards, no captions',
  },
  {
    name: 'GAGA Gaming',
    url: 'https://www.youtube.com/@GAGAGaming500/shorts',
    kind: 'gameplay-only',
    groupBy: 'hashtag',
    notes: 'no facecam; views driven by game (GTA 6 >> COD Mobile)',
  },
];

// ---------------------------------------------------------------------------------------------
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const readJson = <T>(p: string, fallback: T): T => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as T;
  } catch {
    return fallback;
  }
};
const writeJson = (p: string, v: unknown) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, null, 2), 'utf8');
};
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const r2 = (n: number) => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function channels(): Channel[] {
  if (!fs.existsSync(CHANNELS_FILE)) {
    writeJson(CHANNELS_FILE, SEED);
    console.log(`Created ${path.relative(ROOT, CHANNELS_FILE)} with ${SEED.length} channels; add more there.`);
  }
  return readJson<Channel[]>(CHANNELS_FILE, SEED);
}

async function ytdlp(argv: string[], timeoutMs = 10 * 60_000): Promise<string> {
  try {
    return (await run(PYTHON, ['-m', 'yt_dlp', '--no-warnings', ...argv], { timeoutMs })).stdout;
  } catch (err) {
    const msg = String((err as Error).message);
    if (/No module named yt_dlp/i.test(msg)) throw new Error('yt-dlp is not installed: python -m pip install yt-dlp');
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// stats: metadata only

function topicOf(title: string): string {
  return (title.match(/#(\w+)/)?.[1] ?? '').toLowerCase();
}

async function cmdStats() {
  const rows: ShortRow[] = [];
  const summary: Record<string, { count: number; median: number; updatedAt: string }> = {};
  for (const ch of channels()) {
    process.stdout.write(`${ch.name}: listing Shorts… `);
    let list: { entries?: Array<{ id: string; title?: string; view_count?: number | null }> };
    try {
      list = JSON.parse(await ytdlp(['--flat-playlist', '-J', ch.url]));
    } catch (err) {
      console.log(`failed (${(err as Error).message.split('\n')[0]})`);
      continue;
    }
    const all = (list.entries ?? []).filter((e) => typeof e.view_count === 'number');
    const judged = all.slice(SKIP_NEWEST);
    const chMed = median(judged.map((e) => e.view_count!));
    // per-topic medians for gameplay channels, where the game drives views
    const groupMed = new Map<string, number>();
    if (ch.groupBy === 'hashtag') {
      const byTopic = new Map<string, number[]>();
      for (const e of judged) {
        const t = topicOf(e.title ?? '');
        if (t) byTopic.set(t, [...(byTopic.get(t) ?? []), e.view_count!]);
      }
      for (const [t, vs] of byTopic) if (vs.length >= MIN_GROUP) groupMed.set(t, median(vs));
    }
    const chRows: ShortRow[] = judged.map((e) => {
      const t = topicOf(e.title ?? '');
      const group = groupMed.has(t) ? `#${t}` : 'channel';
      const med = groupMed.get(t) ?? chMed;
      return { id: e.id, channel: ch.name, kind: ch.kind, title: e.title ?? '', views: e.view_count!, group, ratio: r2(e.view_count! / Math.max(1, med)), tier: null };
    });
    const n = Math.max(TIER_MIN, Math.min(TIER_MAX, Math.round(chRows.length * TIER_PCT)));
    const byRatio = [...chRows].sort((a, b) => b.ratio - a.ratio);
    byRatio.slice(0, n).forEach((r) => (r.tier = 'top'));
    byRatio.slice(-n).forEach((r) => (r.tier = r.tier ?? 'bottom'));
    rows.push(...chRows);
    summary[ch.name] = { count: chRows.length, median: chMed, updatedAt: new Date().toISOString() };
    const top = byRatio[0];
    console.log(`${all.length} Shorts, median ${Math.round(chMed).toLocaleString()} views, ${n} per tier · best ${top?.ratio}× "${top?.title.slice(0, 50)}"`);
    if (groupMed.size) console.log(`  ranked within: ${[...groupMed.keys()].map((t) => `#${t}`).join(', ')} (others vs channel median)`);
    await sleep(1500);
  }
  writeJson(INDEX_FILE, { channels: summary, shorts: rows });
  console.log(`\nWrote ${path.relative(ROOT, INDEX_FILE)}: ${rows.filter((r) => r.tier).length} picks.`);
}

function picks(): ShortRow[] {
  const idx = readJson<{ shorts?: ShortRow[] }>(INDEX_FILE, {});
  if (!idx.shorts?.length) throw new Error('No index yet: run `npm run refs -- stats` first.');
  const limit = Number(opt('limit')) || Infinity;
  const out: ShortRow[] = [];
  for (const ch of new Set(idx.shorts.map((s) => s.channel))) {
    for (const tier of ['top', 'bottom'] as const) {
      const rows = idx.shorts.filter((s) => s.channel === ch && s.tier === tier).sort((a, b) => (tier === 'top' ? b.ratio - a.ratio : a.ratio - b.ratio));
      out.push(...rows.slice(0, limit));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// download

async function cmdDownload() {
  fs.mkdirSync(VIDEOS, { recursive: true });
  const todo = picks().filter((p) => !fs.existsSync(path.join(VIDEOS, `${p.id}.mp4`)));
  console.log(`${todo.length} Shorts to download.`);
  for (const [i, p] of todo.entries()) {
    process.stdout.write(`[${i + 1}/${todo.length}] ${p.channel} ${p.tier} ${p.ratio}× ${p.id}… `);
    try {
      await ytdlp([
        '-q', '--no-playlist', '--ffmpeg-location', FFMPEG,
        '-f', 'bv*[height<=1920]+ba/b', '--merge-output-format', 'mp4',
        '--write-info-json', '-o', path.join(VIDEOS, '%(id)s.%(ext)s'),
        `https://www.youtube.com/shorts/${p.id}`,
      ]);
      console.log('ok');
    } catch (err) {
      console.log(`failed: ${(err as Error).message.split('\n')[0]}`);
    }
    await sleep(3000 + Math.random() * 3000);
  }
}

// ---------------------------------------------------------------------------------------------
// extract: one Short → its edit plan

/** Largest face in a frame (share of the frame's area) → what the viewer sees */
type ShotKind = 'closeup' | 'face' | 'noface';
const CLOSEUP_AREA = 0.07; // face ≥ 7% of a 9:16 frame ≈ the face fills the screen
const FACE_AREA = 0.004;

interface Shot {
  start: number;
  end: number;
  kind: ShotKind;
  /** median face height (share of frame height); NaN without a face */
  faceH: number;
}

interface EditPlan {
  id: string;
  durationSec: number;
  cuts: number[];
  /** clusters of cuts < 0.15s apart: glitch / flash / whip transitions rather than shot changes */
  transitionBursts: number;
  shots: Shot[];
  /** cuts where the face size jumps ≥ 15% between two face shots: punch-in / punch-out */
  zoomCuts: number;
  layoutSwitches: number;
  flashes: Array<{ at: number; kind: 'bright' | 'color'; durSec: number }>;
  /** loudness jumps ≥ 8 dB over the 3s before: stings, booms, screams */
  loudJumps: number[];
  words: number;
  firstWordSec: number | null;
  metrics: Record<string, number | null>;
}

/**
 * Per-frame filter metadata, written by ffmpeg to a file: run() keeps only the last 40 KB of stderr, which drops
 * most frames of a 30 fps stats dump. The file is relative to a temp cwd so no Windows path escaping is needed.
 */
async function frameMetadata(file: string, vf: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipsnipe-meta-'));
  try {
    await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', path.resolve(file), '-vf', `${vf},metadata=print:file=meta.txt`, '-an', '-f', 'null', '-'], { cwd: dir, timeoutMs: 5 * 60_000 });
    return fs.readFileSync(path.join(dir, 'meta.txt'), 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function sceneCuts(file: string): Promise<number[]> {
  const meta = await frameMetadata(file, "select='gt(scene,0.3)'");
  return [...meta.matchAll(/pts_time:([0-9.]+)/g)].map((m) => Number(m[1]));
}

async function frameFaces(file: string, fps = 4): Promise<Array<{ t: number; area: number; h: number }>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipsnipe-refs-'));
  try {
    await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', `fps=${fps},scale=480:-2`, path.join(dir, 'f%05d.jpg')], { timeoutMs: 5 * 60_000 });
    const frames = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).sort();
    const boxes = await detectFaces(frames.map((f) => path.join(dir, f)));
    return boxes.map((fb, i) => {
      const big = fb.reduce<number[] | null>((b, x) => (!b || x[2] * x[3] > b[2] * b[3] ? x : b), null);
      return { t: (i + 0.5) / fps, area: big ? big[2] * big[3] : 0, h: big ? big[3] : NaN };
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Short bright or color-saturated spikes against the previous half second: white flashes, color pops, tints */
async function flashEvents(file: string): Promise<EditPlan['flashes']> {
  const meta = await frameMetadata(file, 'fps=30,scale=160:-2,signalstats');
  const fr: Array<{ t: number; y: number; s: number }> = [];
  for (const line of meta.split(/\r?\n/)) {
    const pt = line.match(/pts_time:([0-9.]+)/);
    if (pt) fr.push({ t: Number(pt[1]), y: NaN, s: NaN });
    const y = line.match(/signalstats\.YAVG=([0-9.]+)/);
    if (y && fr.length) fr[fr.length - 1].y = Number(y[1]);
    const s = line.match(/signalstats\.SATAVG=([0-9.]+)/);
    if (s && fr.length) fr[fr.length - 1].s = Number(s[1]);
  }
  const spike = fr.map((f, i) => {
    const prev = fr.slice(Math.max(0, i - 15), i);
    if (prev.length < 8) return null;
    if (f.y - median(prev.map((p) => p.y)) > 45) return 'bright' as const;
    const ps = median(prev.map((p) => p.s));
    // tints (e.g. a green flash) take a dull frame from ~9 to 17–35 saturation: relative, with a small floor
    if (f.s > Math.max(15, ps * 1.8)) return 'color' as const;
    return null;
  });
  const out: EditPlan['flashes'] = [];
  for (let i = 0; i < spike.length; i++) {
    if (!spike[i]) continue;
    let j = i;
    while (j + 1 < spike.length && spike[j + 1]) j++;
    const durSec = (j - i + 1) / 30;
    if (durSec <= 0.5) out.push({ at: r2(fr[i].t), kind: spike[i]!, durSec: r2(durSec) });
    i = j;
  }
  return out;
}

async function speech(file: string): Promise<Word[] | null> {
  const wav = path.join(os.tmpdir(), `clipsnipe-refs-${process.pid}.wav`);
  try {
    await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', wav], { timeoutMs: 2 * 60_000 });
    return (await transcribe(wav, 'base')).words;
  } catch {
    return null;
  } finally {
    fs.rmSync(wav, { force: true });
  }
}

async function extractOne(id: string, useSpeech: boolean, file = path.join(VIDEOS, `${id}.mp4`)): Promise<EditPlan> {
  const { durationSec } = await probeVideo(file);
  const rawCuts = await sceneCuts(file);
  // a burst of cuts < 0.15s apart is one transition effect: keep its first cut as the shot change
  const cuts: number[] = [];
  let prev = -Infinity;
  for (const c of rawCuts) {
    if (c - prev >= 0.15) cuts.push(r2(c));
    prev = c;
  }
  const transitionBursts = countBursts(rawCuts);

  const faces = await frameFaces(file);
  const bounds = [0, ...cuts, durationSec];
  const shots: Shot[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const [a, b] = [bounds[i], bounds[i + 1]];
    if (b - a < 0.05) continue;
    const inside = faces.filter((f) => f.t >= a && f.t < b);
    const sample = inside.length ? inside : faces.filter((f) => Math.abs(f.t - (a + b) / 2) < 0.25);
    const kinds = sample.map((f): ShotKind => (f.area >= CLOSEUP_AREA ? 'closeup' : f.area >= FACE_AREA ? 'face' : 'noface'));
    const kind = (['closeup', 'face', 'noface'] as ShotKind[]).reduce((best, k) => (kinds.filter((x) => x === k).length > kinds.filter((x) => x === best).length ? k : best), 'noface');
    const hs = sample.filter((f) => f.area >= FACE_AREA).map((f) => f.h);
    shots.push({ start: r2(a), end: r2(b), kind, faceH: hs.length ? r2(median(hs) * 100) / 100 : NaN });
  }
  let zoomCuts = 0;
  let layoutSwitches = 0;
  for (let i = 1; i < shots.length; i++) {
    const [p, s] = [shots[i - 1], shots[i]];
    if (p.kind !== s.kind) layoutSwitches++;
    else if (s.kind !== 'noface' && Number.isFinite(p.faceH) && Number.isFinite(s.faceH)) {
      const r = s.faceH / p.faceH;
      if (r >= 1.15 || r <= 1 / 1.15) zoomCuts++;
    }
  }

  const flashes = await flashEvents(file);
  const loud = await loudnessPerSecond(file).catch(() => [] as number[]);
  const loudJumps: number[] = [];
  for (let i = 3; i < loud.length; i++) {
    const base = median(loud.slice(i - 3, i).filter(Number.isFinite));
    if (Number.isFinite(loud[i]) && loud[i] - base >= 8) loudJumps.push(i);
  }
  const words = useSpeech ? await speech(file) : null;

  const share = (k: ShotKind) => r2(shots.filter((s) => s.kind === k).reduce((t, s) => t + s.end - s.start, 0) / durationSec);
  const shotLens = shots.map((s) => s.end - s.start);
  const plan: EditPlan = {
    id,
    durationSec: r2(durationSec),
    cuts,
    transitionBursts,
    shots,
    zoomCuts,
    layoutSwitches,
    flashes,
    loudJumps,
    words: words?.length ?? 0,
    firstWordSec: words?.length ? r2(words[0].s) : null,
    metrics: {
      durationSec: r2(durationSec),
      cutsPerSec: r2(cuts.length / durationSec),
      medianShotSec: r2(median(shotLens)),
      firstCutSec: cuts.length ? cuts[0] : null,
      transitionBursts,
      closeupShare: share('closeup'),
      faceShare: share('face'),
      nofaceShare: share('noface'),
      layoutSwitchesPerSec: r2(layoutSwitches / durationSec),
      zoomCutsPerSec: r2(zoomCuts / durationSec),
      flashesPerSec: r2(flashes.length / durationSec),
      loudJumpsPerSec: r2(loudJumps.length / durationSec),
      wordsPerSec: words ? r2(words.length / durationSec) : null,
      firstWordSec: words?.length ? r2(words[0].s) : null,
    },
  };
  return plan;
}

/** clusters of ≥ 2 raw scene cuts each < 0.15s after the previous one */
function countBursts(raw: number[]): number {
  let bursts = 0;
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] - raw[i - 1] < 0.15 && (i < 2 || raw[i - 1] - raw[i - 2] >= 0.15)) bursts++;
  }
  return bursts;
}

async function cmdExtract() {
  const caps = await localCapabilities();
  if (!caps.opencv) throw new Error('OpenCV is missing: npm run setup:python');
  const useSpeech = !flag('no-speech') && caps.whisper;
  if (!useSpeech) console.log('Speech pacing off (Whisper unavailable or --no-speech).');
  fs.mkdirSync(EDITS, { recursive: true });
  const todo = picks().filter((p) => fs.existsSync(path.join(VIDEOS, `${p.id}.mp4`)) && (flag('force') || !fs.existsSync(path.join(EDITS, `${p.id}.json`))));
  console.log(`${todo.length} Shorts to analyze.`);
  for (const [i, p] of todo.entries()) {
    process.stdout.write(`[${i + 1}/${todo.length}] ${p.channel} ${p.tier} ${p.id}… `);
    try {
      const plan = await extractOne(p.id, useSpeech);
      writeJson(path.join(EDITS, `${p.id}.json`), { ...plan, channel: p.channel, kind: p.kind, tier: p.tier, ratio: p.ratio, views: p.views, title: p.title });
      const m = plan.metrics;
      console.log(`${m.durationSec}s · ${m.cutsPerSec} cuts/s · close-up ${Math.round((m.closeupShare ?? 0) * 100)}% · ${plan.zoomCuts} zoom cuts · ${plan.flashes.length} flashes`);
    } catch (err) {
      console.log(`failed: ${(err as Error).message.split('\n')[0]}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// report: top vs bottom per channel

const METRICS: Array<[string, string]> = [
  ['durationSec', 'length (s)'],
  ['cutsPerSec', 'cuts / s'],
  ['medianShotSec', 'median shot (s)'],
  ['firstCutSec', 'first cut at (s)'],
  ['transitionBursts', 'flash/glitch transitions'],
  ['closeupShare', 'face close-up share'],
  ['faceShare', 'small-face share (cam pane / wide)'],
  ['nofaceShare', 'no-face share (gameplay)'],
  ['layoutSwitchesPerSec', 'layout switches / s'],
  ['zoomCutsPerSec', 'zoom cuts / s'],
  ['flashesPerSec', 'frame flashes / s'],
  ['loudJumpsPerSec', 'loudness stings / s'],
  ['wordsPerSec', 'words / s'],
  ['firstWordSec', 'first word at (s)'],
];

function cmdReport() {
  const plans = fs.existsSync(EDITS)
    ? fs.readdirSync(EDITS).filter((f) => f.endsWith('.json')).map((f) => readJson<EditPlan & { channel: string; tier: string }>(path.join(EDITS, f), null as never))
    : [];
  if (!plans.length) throw new Error('Nothing extracted yet: run download + extract first.');
  const report: Record<string, Record<string, Record<string, number | null>>> = {};
  const fmt = (v: number | null) => (v === null || !Number.isFinite(v) ? '–' : String(r2(v)));
  for (const ch of [...new Set(plans.map((p) => p.channel))]) {
    report[ch] = {};
    const rows: string[] = [];
    const n = { top: 0, bottom: 0 };
    for (const tier of ['top', 'bottom'] as const) {
      const ps = plans.filter((p) => p.channel === ch && p.tier === tier);
      n[tier] = ps.length;
      report[ch][tier] = Object.fromEntries(METRICS.map(([k]) => [k, r2(mean(ps.map((p) => p.metrics[k]).filter((v): v is number => typeof v === 'number')))]));
    }
    console.log(`\n${ch}  (top ${n.top} vs bottom ${n.bottom})`);
    for (const [k, label] of METRICS) {
      const t = report[ch].top?.[k] ?? null;
      const b = report[ch].bottom?.[k] ?? null;
      const diff = t !== null && b !== null && Number.isFinite(t) && Number.isFinite(b) && b !== 0 ? ` ${t > b ? '▲' : t < b ? '▼' : ' '} ${r2(t / b)}×` : '';
      rows.push(`  ${label.padEnd(34)} ${fmt(t).padStart(7)}  ${fmt(b).padStart(7)}${diff}`);
    }
    console.log(`  ${''.padEnd(34)} ${'top'.padStart(7)}  ${'bottom'.padStart(7)}`);
    console.log(rows.join('\n'));
  }
  writeJson(REPORT_FILE, report);
  console.log(`\nWrote ${path.relative(ROOT, REPORT_FILE)}. Small samples: treat differences as hints until each tier has 10+ Shorts.`);
}

// ---------------------------------------------------------------------------------------------
const cmd = args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a)) ?? 'help';
const steps: Record<string, () => Promise<void> | void> = { stats: cmdStats, download: cmdDownload, extract: cmdExtract, report: cmdReport };
try {
  if (cmd === 'inspect') {
    // npm run refs -- inspect <video.mp4>: one file's edit plan, to check the detectors against a Short you know
    const file = args[args.indexOf('inspect') + 1];
    const plan = await extractOne(path.basename(file, path.extname(file)), !flag('no-speech'), path.resolve(file));
    console.log(JSON.stringify({ metrics: plan.metrics, cuts: plan.cuts, flashes: plan.flashes, shots: plan.shots.map((s) => `${s.start}-${s.end} ${s.kind} h${s.faceH}`) }, null, 1));
  } else if (cmd === 'all') for (const s of ['stats', 'download', 'extract', 'report']) await steps[s]();
  else if (steps[cmd]) await steps[cmd]();
  else console.log('usage: npm run refs -- <stats | download | extract | report | all> [--limit N] [--force] [--no-speech]');
} catch (err) {
  console.error(`\n${(err as Error).message}`);
  process.exitCode = 1;
}
