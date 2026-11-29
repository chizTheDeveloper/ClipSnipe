/**
 * Post-render "enhance" for any finished clip: burned-in subtitles, sound effects and background music.
 *
 * The first enhance moves the rendered MP4 to <folder>/.originals/ and every later edit re-renders from
 * that untouched copy, so captions/effects never stack up. The edit is saved next to it as <base>.edit.json.
 *
 * Built-in sound effects are synthesized with ffmpeg (no downloads); drop your own files into
 * assets/sfx and assets/music to use them too.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { FFMPEG, log, probeVideo, run } from './proc.ts';
import { type CaptionLine, type CaptionStyle, type HeaderStyle, autoHeader, buildAss, buildSrt, groupLines, parseSubtitles, suggestHeaderIdeas } from './captions.ts';
import { type Word, localCapabilities, transcribe } from './local-ml.ts';
import { HEADER_Y, buildVideoFilter, detectVideoEncoder, extractWav } from './render.ts';
import { type Box, type Layout, withSplitRatio } from './layout.ts';
import { loudnessPerSecond } from './loudness.ts';
import { median } from './scoring.ts';
import { coveredShare, sourceCaptionSpans } from './source-captions.ts';

const FONT = process.env.CLIPSNIPE_FONT || (process.platform === 'win32' ? 'Arial Black' : 'DejaVu Sans');
export const ASSETS_DIR = path.resolve(process.env.CLIPSNIPE_ASSETS || 'assets');
const BUILTIN_DIR = path.join(ASSETS_DIR, '.builtin');
const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|flac|opus)$/i;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;

export type AssetKind = 'sfx' | 'music' | 'image';
export type CaptionPosition = 'auto' | 'high' | 'mid' | 'low';
export type ColorFilterPreset = 'none' | 'vivid' | 'warm' | 'cool' | 'cinema' | 'bw';
export type TimedEffectKind = 'zoom' | 'shake' | 'bw' | 'flash' | 'blur' | 'red' | 'vivid' | 'vignette';

export interface TimedEffect {
  id: string;
  kind: TimedEffectKind;
  /** timeline start/end in seconds (original clip time) */
  start: number;
  end: number;
  /** 0.2..1 intensity (default 0.7) */
  intensity?: number;
}

export interface SubtitleLine {
  start: number;
  end: number;
  text: string;
  /** word timings from Whisper; dropped when the text is edited by hand */
  words?: Word[];
}

export interface EnhanceEffects {
  vibrance?: boolean;
  vignette?: boolean;
  fade?: boolean;
  progressBar?: boolean;
  /** subtle zoom / punch-in factor (1 = off, up to 1.35) */
  zoom?: number;
  /** Canva-style visual filter preset */
  filter?: ColorFilterPreset;
  /** fine color adjustments: brightness (-0.3..0.3), contrast (0.6..1.5), saturation (0..2) */
  brightness?: number;
  contrast?: number;
  saturation?: number;
}

export interface EnhanceFraming {
  /** 'original' = keep clip as-is, 'mobile' = 9:16 (1080×1920), 'desktop' = 16:9 (1920×1080) */
  format: 'original' | 'mobile' | 'desktop';
  /** mobile 9:16 layout mode */
  mode?: 'split' | 'full' | 'blur-bg';
  /** split cam pane height fraction (0.34 = classic, 0.5 = viral 50/50) */
  splitRatio?: number;
  /** normalized facecam box on the source frame (0..1) */
  cam?: Box;
  /** horizontal gameplay pan (0..1, 0.5 = center) */
  focusX?: number;
}

export interface EnhanceSpec {
  subtitles: {
    enabled: boolean;
    style: CaptionStyle;
    position: CaptionPosition;
    lines: SubtitleLine[];
    /** exact caption centre line (e.g. the seam of a 50/50 split); overrides `position` */
    y?: number;
    /** mask swears ("F*CK") in the burned-in captions */
    censor?: boolean;
  };
  sfx: Array<{ id: string; asset: string; at: number; volume: number }>;
  music: { asset: string; volume: number; duck: boolean; offset: number } | null;
  /** big title pinned at the top for the whole clip, e.g. "GTA 6"; '' = none */
  header: string;
  /** vertical centre Y of header in 1080×1920 coordinates (default HEADER_Y = 150) */
  headerY?: number;
  /** Canva-style header typography & background options */
  headerStyle?: HeaderStyle;
  /** blur/darken the top strip before drawing the header (hides any previously baked-in header) */
  coverHeader?: boolean;
  /** optional trim range on the original clip timeline (seconds) */
  trim?: { start: number; end: number };
  /** playback speed multiplier (0.5..2.0, default 1) */
  speed?: number;
  /** visual polish effects */
  effects?: EnhanceEffects;
  /** timed effects applied only to specific sections [start, end] of the clip */
  timedEffects?: TimedEffect[];
  /** optional output format (mobile 9:16 vs desktop 16:9) and camera split framing */
  framing?: EnhanceFraming;
}

export interface EnhanceState {
  spec: EnhanceSpec;
  /** captions were already burned in when the clip was first rendered */
  hadCaptions: boolean;
  updatedAt?: string;
}

/** Config block `enhance` in clipsnipe.config.json — applied automatically after every render when `auto` is on. */
export interface AutoEnhanceConfig {
  auto?: boolean;
  subtitles?: boolean;
  sfx?: boolean;
  music?: boolean;
  /** add the game title header (from the folder's clips.json) when the clip has none */
  header?: boolean;
  /** skip baked-header blur detection (for brand-new renders that never had a header burned in) */
  skipCoverDetect?: boolean;
  musicVolume?: number;
  captionStyle?: CaptionStyle;
  /** words per caption line (2 for Shorts-style captions) */
  captionWords?: number;
  /** caption centre line in the 1080×1920 frame (e.g. the seam of a 50/50 split) */
  captionY?: number;
  censor?: boolean;
  whisperModel?: string;
  language?: string;
}

// ── built-in sound effects (synthesized) ─────────────────────────────

interface BuiltinSfx {
  name: string;
  input: string[];
  af?: string;
}

const BUILTINS: Record<string, BuiltinSfx> = {
  whoosh: {
    name: 'Whoosh',
    input: ['-f', 'lavfi', '-i', 'anoisesrc=d=0.7:c=pink:a=0.7:r=48000'],
    af: 'highpass=f=250,lowpass=f=3800,afade=t=in:d=0.38:curve=exp,afade=t=out:st=0.38:d=0.32:curve=exp',
  },
  boom: {
    name: 'Boom / impact',
    input: ['-f', 'lavfi', '-i', "aevalsrc='0.95*sin(2*PI*(42+110*exp(-9*t))*t)*exp(-3.2*t)':s=48000:d=1.5"],
    af: 'lowpass=f=900,volume=1.6,alimiter=limit=0.95',
  },
  riser: {
    name: 'Riser',
    input: ['-f', 'lavfi', '-i', "aevalsrc='0.35*sin(2*PI*(140*t+330*t*t))*(t/1.6)+0.12*(random(0)-0.5)*(t/1.6)':s=48000:d=1.6"],
    af: 'highpass=f=120',
  },
  ding: {
    name: 'Ding',
    input: ['-f', 'lavfi', '-i', "aevalsrc='0.45*sin(2*PI*1318*t)*exp(-4*t)+0.22*sin(2*PI*2637*t)*exp(-6*t)':s=48000:d=1.4"],
  },
  pop: {
    name: 'Pop',
    input: ['-f', 'lavfi', '-i', "aevalsrc='0.8*sin(2*PI*(1100-800*min(t*14,1))*t)*exp(-22*t)':s=48000:d=0.3"],
  },
  horn: {
    name: 'Air horn',
    input: [
      '-f', 'lavfi', '-i',
      "aevalsrc='0.22*(sgn(sin(2*PI*440*t))+sgn(sin(2*PI*554*t))+sgn(sin(2*PI*659*t)))*min(t*25,1)*if(lt(t,0.85),1,max(0,1-(t-0.85)*7))':s=48000:d=1.05",
    ],
    af: 'lowpass=f=2800,volume=0.8',
  },
  bass: {
    name: 'Bass drop (scare)',
    input: ['-f', 'lavfi', '-i', "aevalsrc='0.95*sin(2*PI*(62*t-9*t*t))*min(t*60,1)*exp(-1.9*t)':s=48000:d=2"],
    af: 'lowpass=f=220,volume=2.2,alimiter=limit=0.95',
  },
  fail: {
    name: 'Fail sting',
    // three falling notes and a wobbly last one ("wah wah wah wahhh")
    input: [
      '-f', 'lavfi', '-i',
      "aevalsrc='0.28*(sin(2*PI*if(lt(t,0.42),392,if(lt(t,0.84),370,if(lt(t,1.26),349,330+7*sin(2*PI*6*t))))*t)+0.45*sin(4*PI*if(lt(t,0.42),392,if(lt(t,0.84),370,if(lt(t,1.26),349,330+7*sin(2*PI*6*t))))*t))*min(mod(t,0.42)*30,1)*if(lt(t,1.26),1,max(0,1-(t-1.26)/0.9))':s=48000:d=2.2",
    ],
    af: 'lowpass=f=2400,volume=2.6,alimiter=limit=0.95',
  },
};

let builtinsReady: Promise<void> | null = null;
function ensureBuiltins(): Promise<void> {
  builtinsReady ??= (async () => {
    await fs.promises.mkdir(BUILTIN_DIR, { recursive: true });
    await fs.promises.mkdir(path.join(ASSETS_DIR, 'sfx'), { recursive: true });
    await fs.promises.mkdir(path.join(ASSETS_DIR, 'music'), { recursive: true });
    await fs.promises.mkdir(path.join(ASSETS_DIR, 'images'), { recursive: true });
    for (const [id, b] of Object.entries(BUILTINS)) {
      const out = path.join(BUILTIN_DIR, `${id}.wav`);
      if (fs.existsSync(out)) continue;
      await run(FFMPEG, ['-y', '-v', 'error', ...b.input, ...(b.af ? ['-af', b.af] : []), '-ac', '2', out], { timeoutMs: 30000 });
    }
  })().catch((err) => {
    builtinsReady = null;
    throw err;
  });
  return builtinsReady;
}

export interface AssetInfo {
  id: string;
  name: string;
  kind: AssetKind;
  builtin: boolean;
  url: string;
}

const assetDirForKind = (kind: AssetKind) => path.join(ASSETS_DIR, kind === 'image' ? 'images' : kind);

export async function listAssets(): Promise<{ sfx: AssetInfo[]; music: AssetInfo[]; images: AssetInfo[]; dir: string }> {
  await ensureBuiltins();
  const user = async (kind: AssetKind) => {
    const ext = kind === 'image' ? IMAGE_EXT : AUDIO_EXT;
    return (await fs.promises.readdir(assetDirForKind(kind)).catch(() => [] as string[]))
      .filter((f) => ext.test(f))
      .sort((a, b) => a.localeCompare(b))
      .map((f) => ({ id: `${kind}:${f}`, name: f.replace(ext, ''), kind, builtin: false, url: `/assets/${kind}/${encodeURIComponent(f)}` }));
  };
  const builtin: AssetInfo[] = Object.entries(BUILTINS).map(([id, b]) => ({
    id: `builtin:${id}`,
    name: b.name,
    kind: 'sfx',
    builtin: true,
    url: `/assets/builtin/${id}.wav`,
  }));
  return { sfx: [...builtin, ...(await user('sfx'))], music: await user('music'), images: await user('image'), dir: ASSETS_DIR };
}

/** Asset id ("builtin:boom", "sfx:file.mp3", "music:song.mp3", "image:logo.png") → file on disk. */
export function resolveAsset(id: string): string | null {
  const [kind, ...rest] = id.split(':');
  const name = path.basename(rest.join(':'));
  if (!name) return null;
  const file =
    kind === 'builtin'
      ? path.join(BUILTIN_DIR, `${name.replace(/\.wav$/i, '')}.wav`)
      : kind === 'sfx' || kind === 'music' || kind === 'image'
        ? path.join(assetDirForKind(kind), name)
        : null;
  return file && fs.existsSync(file) ? file : null;
}

/** Same as resolveAsset but for the /assets/<kind>/<file> URLs. */
export function assetFileForUrl(kind: string, file: string): string | null {
  if (kind === 'builtin') return resolveAsset(`builtin:${file}`);
  if (kind === 'sfx' || kind === 'music' || kind === 'image') return resolveAsset(`${kind}:${file}`);
  return null;
}

export async function saveUploadedAsset(kind: AssetKind, fileName: string, body: AsyncIterable<Buffer | string>): Promise<AssetInfo> {
  const safe = path.basename(fileName).replace(/[^\w.\- ()]+/g, '_');
  const ext = kind === 'image' ? IMAGE_EXT : AUDIO_EXT;
  if (!ext.test(safe)) {
    throw new Error(kind === 'image' ? 'Use an image file: png, jpg, webp or gif.' : 'Use an audio file: mp3, wav, m4a, aac, ogg, flac or opus.');
  }
  const dir = assetDirForKind(kind);
  await fs.promises.mkdir(dir, { recursive: true });
  const target = path.join(dir, safe);
  const out = fs.createWriteStream(target);
  let size = 0;
  try {
    for await (const chunk of body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > 200 * 1024 * 1024) throw new Error('File is larger than 200 MB.');
      if (!out.write(buf)) await new Promise<void>((r) => out.once('drain', () => r()));
    }
  } catch (err) {
    out.destroy();
    await fs.promises.rm(target, { force: true });
    throw err;
  }
  await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
  return { id: `${kind}:${safe}`, name: safe.replace(ext, ''), kind, builtin: false, url: `/assets/${kind}/${encodeURIComponent(safe)}` };
}

// ── per-clip state ───────────────────────────────────────────────────

const originalPath = (clip: string) => path.join(path.dirname(clip), '.originals', path.basename(clip));
const statePath = (clip: string) => path.join(path.dirname(clip), '.originals', path.basename(clip).replace(/\.mp4$/i, '.edit.json'));
const srtPath = (clip: string) => clip.replace(/\.mp4$/i, '.srt');

/** The clean source to edit from: the backed-up original if the clip was enhanced before, else the clip itself. */
export function editSource(clip: string): string {
  const orig = originalPath(clip);
  return fs.existsSync(orig) ? orig : clip;
}

/** Save the current editor draft (.edit.json) without running FFmpeg yet. */
export async function saveEnhanceDraft(clip: string, spec: EnhanceSpec): Promise<EnhanceState> {
  const prev = readEnhanceState(clip);
  const dest = statePath(clip);
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  const state: EnhanceState = { spec, hadCaptions: prev.hadCaptions, updatedAt: new Date().toISOString() };
  await fs.promises.writeFile(dest, JSON.stringify(state, null, 2), 'utf8');
  return state;
}

/**
 * Fraction of the header band (y 110–370 of 1080×1920) made of bright pixels that stay identical across
 * the clip. Burned-in header text never moves while the game underneath does: real headers measure 4–13%,
 * clean clips ~0–0.05%.
 */
export function staticBrightFraction(frames: Buffer[], size: number): number {
  const ok = frames.filter((b) => b.length === size);
  if (ok.length < 3) return 0;
  let hits = 0;
  for (let i = 0; i < size; i++) {
    let lo = 255;
    let hi = 0;
    for (const b of ok) {
      const v = b[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (lo > 170 && hi - lo < 14) hits++;
  }
  return hits / size;
}

const bakedHeaderCache = new Map<string, boolean>();
/** True if the clip's clean source already has a header burned into the top strip. */
export async function detectBakedHeader(file: string): Promise<boolean> {
  const st = await fs.promises.stat(file).catch(() => null);
  if (!st) return false;
  const key = `${file}|${st.mtimeMs}`;
  const cached = bakedHeaderCache.get(key);
  if (cached !== undefined) return cached;
  const W = 216;
  const H = 52;
  let result = false;
  try {
    const dur = (await probeVideo(file)).durationSec;
    if (dur > 2) {
      const frames = await Promise.all(
        [0.15, 0.4, 0.65, 0.9].map(async (x) => {
          const chunks: Buffer[] = [];
          await run(
            FFMPEG,
            ['-v', 'error', '-ss', (dur * x).toFixed(2), '-i', file, '-frames:v', '1', '-vf', `crop=iw:ih*260/1920:0:ih*110/1920,scale=${W}:${H},format=gray`, '-f', 'rawvideo', '-'],
            { timeoutMs: 20000, onStdout: (c) => chunks.push(c) }
          );
          return Buffer.concat(chunks);
        })
      );
      result = staticBrightFraction(frames, W * H) >= 0.01;
    }
  } catch {
    result = false;
  }
  bakedHeaderCache.set(key, result);
  return result;
}

export function emptySpec(): EnhanceSpec {
  return { subtitles: { enabled: false, style: 'hormozi', position: 'auto', lines: [] }, sfx: [], music: null, header: '' };
}

/** Header suggestion for a finished clip, from its title/reasons/game in clips.json. */
export function suggestHeader(clip: string, extra: { lines?: SubtitleLine[]; peakSec?: number; quoteOnly?: boolean } = {}): string {
  try {
    let words: Word[] = extra.lines?.length ? toCaptionLines(extra.lines).flatMap((l) => l.words) : [];
    if (!words.length && fs.existsSync(srtPath(clip))) {
      try {
        words = parseSubtitles(fs.readFileSync(srtPath(clip), 'utf8'));
      } catch {
        words = [];
      }
    }
    const m = JSON.parse(fs.readFileSync(path.join(path.dirname(clip), 'clips.json'), 'utf8')) as {
      source?: { game?: string; title?: string; login?: string };
      clips?: Array<{ file?: string; title?: string; reasons?: string[] }>;
    };
    const entry = m.clips?.find((c) => c.file === path.basename(clip));
    // Live clips without speech get a placeholder title like "agent00 live 180434" — never a header
    // Live titles are just the first spoken sentence, not a viewer-written clip title, so they never win over the best line
    const isLive = /live/i.test((m.source as { type?: string } | undefined)?.type ?? '');
    const viewerTitle = !isLive && entry?.title && !/\blive \d{6}$/i.test(entry.title) ? entry.title : undefined;
    return (
      autoHeader(m.source?.game, m.source?.title, {
        viewerTitle,
        reasons: entry?.reasons,
        channel: m.source?.login,
        words,
        peakSec: extra.peakSec,
        quoteOnly: extra.quoteOnly,
      }) ?? ''
    );
  } catch {
    return '';
  }
}

/** Returns 3–5 tailored catchy punchline header ideas for a clip in the Editor. */
export function suggestClipHeaderIdeas(clip: string, extra: { lines?: SubtitleLine[]; peakSec?: number } = {}): string[] {
  try {
    let words: Word[] = extra.lines?.length ? toCaptionLines(extra.lines).flatMap((l) => l.words) : [];
    if (!words.length && fs.existsSync(srtPath(clip))) {
      try {
        words = parseSubtitles(fs.readFileSync(srtPath(clip), 'utf8'));
      } catch {
        words = [];
      }
    }
    const m = JSON.parse(fs.readFileSync(path.join(path.dirname(clip), 'clips.json'), 'utf8')) as {
      source?: { game?: string; title?: string; login?: string; type?: string };
      clips?: Array<{ file?: string; title?: string; reasons?: string[] }>;
    };
    const entry = m.clips?.find((c) => c.file === path.basename(clip));
    const isLive = /live/i.test(m.source?.type ?? '');
    const viewerTitle = !isLive && entry?.title && !/\blive \d{6}$/i.test(entry.title) ? entry.title : undefined;
    return suggestHeaderIdeas(m.source?.game, m.source?.title, {
      viewerTitle,
      reasons: entry?.reasons,
      channel: m.source?.login,
      words,
      peakSec: extra.peakSec,
    });
  } catch {
    return ['WAIT FOR THE ENDING...', "YOU CAN'T MAKE THIS UP", 'CHAT COULD NOT BELIEVE THIS'];
  }
}

export function readEnhanceState(clip: string): EnhanceState {
  try {
    const st = JSON.parse(fs.readFileSync(statePath(clip), 'utf8')) as EnhanceState;
    return { ...st, spec: { ...emptySpec(), ...st.spec } };
  } catch {
    return { spec: emptySpec(), hadCaptions: fs.existsSync(srtPath(clip)) };
  }
}

/** Removes the backup + saved edit of a clip (used when the clip is deleted). */
export async function removeEnhanceFiles(clip: string) {
  await fs.promises.rm(originalPath(clip), { force: true });
  await fs.promises.rm(statePath(clip), { force: true });
}

/** Restores the original render (undo all enhancements). */
export async function revertClip(clip: string) {
  const orig = originalPath(clip);
  if (!fs.existsSync(orig)) return;
  const st = readEnhanceState(clip);
  await fs.promises.copyFile(orig, clip);
  if (!st.hadCaptions) await fs.promises.rm(srtPath(clip), { force: true });
  await removeEnhanceFiles(clip);
}

// ── automatic suggestions ────────────────────────────────────────────

let whisperCheck: Promise<boolean> | null = null;
export function whisperAvailable(): Promise<boolean> {
  whisperCheck ??= localCapabilities().then((c) => c.whisper);
  return whisperCheck;
}

/** Transcribes the clip (clean original) with local Whisper into caption lines. */
export async function transcribeClip(clip: string, model = 'small', language?: string, maxWords?: number): Promise<SubtitleLine[]> {
  if (!(await whisperAvailable())) throw new Error('Whisper is not installed. Run: npm run setup:python');
  const src = editSource(clip);
  const tmp = path.join(os.tmpdir(), `clipsnipe-tx-${crypto.randomUUID().slice(0, 8)}.wav`);
  try {
    const dur = (await probeVideo(src)).durationSec;
    await extractWav(src, 0, dur + 0.5, tmp);
    const { words } = await transcribe(tmp, model, language);
    return groupLines(words.filter((w) => w.s < dur), { maxWords }).map((l) => ({
      start: Number(l.start.toFixed(2)),
      end: Number(l.end.toFixed(2)),
      text: l.words.map((w) => w.w).join(' '),
      words: l.words,
    }));
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
}

export type ClipMood = 'funny' | 'tense';

const MOOD_RE: Record<ClipMood, RegExp> = {
  funny: /funny|comedy|goofy|silly|happy|bounce|quirky|meme|cartoon|playful|ukulele|whistle/i,
  tense: /tense|dark|horror|scary|suspense|epic|drama|intense|night|creep|thriller|phonk|trap/i,
};

/** Song for a clip: one whose file name fits the mood (e.g. "funny - bouncy.mp3") when there is one. */
export function pickMusic(music: AssetInfo[], seed: string, mood?: ClipMood): AssetInfo | undefined {
  const fitting = mood ? music.filter((m) => MOOD_RE[mood].test(m.name)) : [];
  const pool = fitting.length ? fitting : music;
  if (!pool.length) return undefined;
  const h = crypto.createHash('md5').update(seed).digest().readUInt32LE(0);
  return pool[h % pool.length];
}

/** What the live sniper recorded about a clip (clips.json next to it): the reaction drives the sound design. */
export function clipHints(clip: string): { reaction?: { atSec: number; kind: 'laugh' | 'shock' | 'yell' | 'scare' } } {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(clip), 'clips.json'), 'utf8')) as {
      clips?: Array<{ file?: string; reaction?: { atSec: number; kind: 'laugh' | 'shock' | 'yell' | 'scare' } }>;
    };
    const entry = manifest.clips?.find((c) => c.file === path.basename(clip));
    return { reaction: entry?.reaction && Number.isFinite(entry.reaction.atSec) ? entry.reaction : undefined };
  } catch {
    return {};
  }
}

/** "No no no", "bruh", "are you serious": the streamer just failed at something */
const FAIL_RE = /\b(?:no+ no+|no{3,}|why+ (?:would|did|does|is)|bruh+|are you (?:serious|kidding)|i'?m done|come o+n+|dang it|ugh+|of course|unbelievable|i hate this)\b/i;

export function failNear(lines: SubtitleLine[], atSec: number, radius = 3): boolean {
  return lines.some((l) => l.end >= atSec - radius && l.start <= atSec + radius && FAIL_RE.test(l.text));
}

type SfxPick = { asset: string; at: number; volume: number };

/** Built-in sound → file-name prefix of your own sounds in assets/sfx that can play that role */
const SFX_ROLES: Record<string, string> = {
  'builtin:boom': 'impact',
  'builtin:fail': 'fail',
  'builtin:whoosh': 'whoosh',
  'builtin:riser': 'riser',
};

/**
 * Swap built-in sounds for your own role-named ones ("impact-vine-boom.mp3", "fail-bruh.mp3",
 * "whoosh-wind.mp3", "riser-metallic.mp3"), picked per clip so they don't all sound the same.
 */
export function withUserSfx(sfx: SfxPick[], user: Array<Pick<AssetInfo, 'id' | 'name'>>, seed: string): SfxPick[] {
  return sfx.map((f) => {
    const role = SFX_ROLES[f.asset];
    const pool = role ? user.filter((u) => u.name.toLowerCase().startsWith(`${role}-`)) : [];
    if (!pool.length) return f;
    const h = crypto.createHash('md5').update(`${seed}|${role}`).digest().readUInt32LE(0);
    return { ...f, asset: pool[h % pool.length].id };
  });
}

/**
 * Sound design for one clip, max 3 effects: a whoosh in, then one hit that matches the streamer's reaction.
 *   shock → riser into an impact · scare → bass drop · yell → light impact · laugh → soft pop
 *   fail ("no no no", "bruh" around a shocked/yelling face) → fail sting after it
 * Without a known reaction it falls back to the loudest moment, placed on the onset and skipped when that
 * moment is already very loud (an impact stacked on an explosion is just noise).
 */
export function designSfx(opts: {
  reaction?: { atSec: number; kind: 'laugh' | 'shock' | 'yell' | 'scare' };
  loud: number[];
  durSec: number;
  lines?: SubtitleLine[];
}): { sfx: SfxPick[]; note: string; mood?: ClipMood } {
  const out: SfxPick[] = [{ asset: 'builtin:whoosh', at: 0, volume: 0.4 }];
  const r = opts.reaction;
  if (r && r.atSec > 0.4 && r.atSec < opts.durSec - 0.3) {
    const at = r.atSec;
    const fail = (r.kind === 'shock' || r.kind === 'yell') && failNear(opts.lines ?? [], at);
    if (fail) {
      out.push({ asset: 'builtin:fail', at: Math.min(opts.durSec - 1, at + 0.4), volume: 0.5 });
      return { sfx: out, note: `fail sting after the streamer's reaction (${at.toFixed(1)}s)`, mood: 'funny' };
    }
    switch (r.kind) {
      case 'shock':
        if (at >= 2.5) out.push({ asset: 'builtin:riser', at: at - 1.6, volume: 0.28 });
        out.push({ asset: 'builtin:boom', at: Math.max(0, at - 0.05), volume: 0.65 });
        return { sfx: out, note: `riser into an impact on the streamer's shocked face (${at.toFixed(1)}s)`, mood: 'tense' };
      case 'scare':
        out.push({ asset: 'builtin:bass', at: Math.max(0, at - 0.05), volume: 0.75 });
        return { sfx: out, note: `bass drop on the scare (${at.toFixed(1)}s)`, mood: 'tense' };
      case 'yell':
        out.push({ asset: 'builtin:boom', at: Math.max(0, at - 0.05), volume: 0.45 });
        return { sfx: out, note: `light impact when the streamer yells (${at.toFixed(1)}s)` };
      case 'laugh':
        out.push({ asset: 'builtin:pop', at: Math.max(0, at - 0.1), volume: 0.3 });
        return { sfx: out, note: `soft pop as the streamer starts laughing (${at.toFixed(1)}s)`, mood: 'funny' };
    }
  }

  // no reaction known: the loudest second (skipping the first 2 and last 1)
  let peak = -1;
  let best = -Infinity;
  for (let i = 2; i < Math.min(opts.loud.length, Math.floor(opts.durSec) - 1); i++) {
    if (Number.isFinite(opts.loud[i]) && opts.loud[i] > best) {
      best = opts.loud[i];
      peak = i;
    }
  }
  if (peak < 0) return { sfx: out, note: 'whoosh at the start' };
  // hit on the onset: just after the last clearly quieter second before the peak
  let at = peak - 0.05;
  for (let s = peak - 1; s >= Math.max(0, peak - 2); s--) {
    if (Number.isFinite(opts.loud[s]) && opts.loud[s] < best - 6) {
      at = s + 0.75;
      break;
    }
  }
  const med = median(opts.loud);
  if (peak >= 3) out.push({ asset: 'builtin:riser', at: Math.max(0, at - 1.6), volume: 0.25 });
  if (Number.isFinite(med) && best - med >= 12) {
    return { sfx: out, note: `riser into the loudest moment (${peak}s); no impact, it's already loud` };
  }
  out.push({ asset: 'builtin:boom', at: Math.max(0, at), volume: 0.55 });
  return { sfx: out, note: `impact on the loudest moment (${at.toFixed(1)}s)` };
}

/** Builds an automatic edit: Whisper subtitles, whoosh / riser / impact on the loudest moment, ducked music. */
export async function autoSpec(
  clip: string,
  opts: {
    subtitles?: boolean;
    sfx?: boolean;
    music?: boolean;
    header?: boolean;
    /** header to use when the transcript has no header-worthy line (e.g. the live sniper's signal-based pick) */
    fallbackHeader?: string;
    /** the streamer's reaction in this clip, when the caller knows it (otherwise read from clips.json) */
    reaction?: { atSec: number; kind: 'laugh' | 'shock' | 'yell' | 'scare' };
    /** regenerate the header even when the clip already has one */
    replaceHeader?: boolean;
    /** skip baked-header blur detection (fresh renders have no baked header; prevents blurring bright facecams) */
    skipCoverDetect?: boolean;
    musicVolume?: number;
    captionStyle?: CaptionStyle;
    captionWords?: number;
    captionY?: number;
    censor?: boolean;
    whisperModel?: string;
    language?: string;
  } = {},
  base?: EnhanceSpec
): Promise<{ spec: EnhanceSpec; notes: string[] }> {
  const state = readEnhanceState(clip);
  const spec: EnhanceSpec = structuredClone(base ?? state.spec);
  const notes: string[] = [];
  const src = editSource(clip);
  const dur = (await probeVideo(src)).durationSec;
  spec.header ??= '';

  if (opts.subtitles !== false) {
    if (state.hadCaptions) notes.push('Subtitles skipped: this clip already has captions burned in.');
    else if (!(await whisperAvailable())) notes.push('Subtitles skipped: Whisper is not installed (npm run setup:python).');
    else {
      let lines = await transcribeClip(clip, opts.whisperModel, opts.language, opts.captionWords);
      // Game subtitles / the streamer's own live captions are already on screen there: ours would just stack
      // a second copy of the same words on top (often the NPC's line, not the streamer's).
      const baked = lines.length ? await sourceCaptionSpans(src) : [];
      if (baked.length) {
        const before = lines.length;
        lines = lines.filter((l) => coveredShare(baked, l.start, l.end) < 0.5);
        // Mostly captioned already (a streamer's live-caption overlay): ours popping up only in the gaps between
        // theirs looks like a glitch in a second font, so leave captions to the source entirely.
        if (lines.length <= before * 0.4) lines = [];
        const dropped = before - lines.length;
        if (dropped) notes.push(`Skipped ${dropped} of ${before} caption lines: the clip already shows captions there (game subtitles / streamer captions).`);
      }
      spec.subtitles = {
        ...spec.subtitles,
        enabled: lines.length > 0,
        lines,
        style: opts.captionStyle ?? spec.subtitles.style,
        ...(opts.captionY !== undefined ? { y: opts.captionY } : {}),
        ...(opts.censor !== undefined ? { censor: opts.censor } : {}),
      };
      if (lines.length) notes.push(`Transcribed ${lines.length} caption lines.`);
      else if (!baked.length) notes.push('No speech found for subtitles.');
    }
  }

  // Loudest second = where the highlight peaks (used for the impact sound and to pick the header line)
  if (opts.header !== false && opts.replaceHeader) spec.header = '';
  const wantHeader = opts.header !== false && !spec.header.trim();
  // A header burned in at render time would show through under the new one, so blur it out
  // (skip on fresh renders where no header was burned in, so bright facecam backgrounds never get blurred!)
  if (opts.header !== false && !opts.skipCoverDetect && !spec.coverHeader && (await detectBakedHeader(src))) {
    spec.coverHeader = true;
    notes.push('Covering the header already burned into this clip.');
  }
  let peak = -1;
  let loud: number[] = [];
  // the live sniper passes the reaction directly: its clips.json entry isn't written until after this
  const hints = opts.reaction ? { reaction: opts.reaction } : clipHints(clip);
  if (opts.sfx !== false || wantHeader) {
    loud = await loudnessPerSecond(src).catch(() => [] as number[]);
    let best = -Infinity;
    for (let i = 2; i < Math.min(loud.length, Math.floor(dur) - 1); i++) {
      if (Number.isFinite(loud[i]) && loud[i] > best) {
        best = loud[i];
        peak = i;
      }
    }
    // the streamer's reaction is the moment, when the live sniper saw it
    if (hints.reaction) peak = Math.round(hints.reaction.atSec);
  }

  if (wantHeader) {
    const ctx = { lines: spec.subtitles.lines, peakSec: peak > 0 ? peak : undefined };
    const quote = suggestHeader(clip, { ...ctx, quoteOnly: true });
    if (quote) {
      spec.header = quote;
      notes.push(`Header: "${quote}" (from what was said in the clip).`);
    } else if (opts.fallbackHeader?.trim()) {
      spec.header = opts.fallbackHeader.trim();
      notes.push(`Header: "${spec.header}".`);
    } else {
      spec.header = suggestHeader(clip, ctx);
      notes.push(spec.header ? `Header: "${spec.header}".` : 'Header skipped: no game found in the category or stream title (type one in the Header tab).');
    }
  }

  const design = designSfx({ reaction: hints.reaction, loud, durSec: dur, lines: spec.subtitles.lines });
  if (opts.sfx !== false) {
    const userSfx = (await listAssets()).sfx.filter((a) => !a.builtin);
    const picked = withUserSfx(design.sfx, userSfx, path.basename(clip));
    spec.sfx = picked.map((f) => ({ id: crypto.randomUUID().slice(0, 6), ...f, at: Number(f.at.toFixed(2)) }));
    const own = picked.filter((f) => f.asset.startsWith('sfx:')).map((f) => f.asset.slice(4).replace(AUDIO_EXT, ''));
    if (own.length) notes.push(`Using your sounds: ${own.join(', ')}.`);
    notes.push(`Sound effects: ${design.sfx.length > 1 ? `whoosh at the start, ${design.note}` : design.note}.`);
  }

  if (opts.music !== false) {
    const { music } = await listAssets();
    const pick = pickMusic(music, path.basename(clip), design.mood);
    if (pick) {
      spec.music = { asset: pick.id, volume: opts.musicVolume ?? 0.12, duck: true, offset: 0 };
      notes.push(`Music: "${pick.name}"${design.mood && MOOD_RE[design.mood].test(pick.name) ? ` (${design.mood})` : ''}, lowered automatically under speech.`);
    } else notes.push(`Music skipped: add songs to ${path.join(ASSETS_DIR, 'music')} (or upload them in the editor).`);
  }
  return { spec, notes };
}

// ── render ───────────────────────────────────────────────────────────

const POS_Y: Record<Exclude<CaptionPosition, 'auto'>, number> = { high: 520, mid: 960, low: 1340 };

/** Caption lines → word-timed CaptionLines (spreads words evenly when the text was edited). */
function toCaptionLines(lines: SubtitleLine[]): CaptionLine[] {
  return lines
    .filter((l) => l.text.trim() && l.end > l.start)
    .sort((a, b) => a.start - b.start)
    .map((l) => {
      const text = l.text.trim().replace(/\s+/g, ' ');
      if (l.words?.length && l.words.map((w) => w.w).join(' ') === text) return { start: l.start, end: l.end, words: l.words };
      const tokens = text.split(' ');
      const totalChars = tokens.reduce((a, t) => a + t.length + 1, 0);
      let t = l.start;
      const words = tokens.map((w) => {
        const d = ((w.length + 1) / totalChars) * (l.end - l.start);
        const word = { s: t, e: t + d, w };
        t += d;
        return word;
      });
      return { start: l.start, end: l.end, words };
    });
}

/**
 * Re-renders `clip` from its clean original with the given subtitles / sfx / music and replaces it in place.
 * `layoutHint` = the clip's layout note (split layouts put captions lower, under the facecam seam).
 */
export async function applyEnhance(clip: string, spec: EnhanceSpec, layoutHint = ''): Promise<void> {
  await ensureBuiltins();
  const orig = originalPath(clip);
  const prev = readEnhanceState(clip);
  if (!fs.existsSync(orig)) {
    await fs.promises.mkdir(path.dirname(orig), { recursive: true });
    await fs.promises.copyFile(clip, orig);
  }
  const probe = await probeVideo(orig);
  const origDur = probe.durationSec;
  const trimStart = Math.max(0, Math.min(Math.max(0, origDur - 0.5), spec.trim?.start ?? 0));
  const trimEnd = Math.max(trimStart + 0.5, Math.min(origDur, spec.trim?.end ?? origDur));
  const trimmed = trimStart > 0.05 || trimEnd < origDur - 0.05;
  const rawDur = trimEnd - trimStart;
  const speed = Math.max(0.5, Math.min(2, Number(spec.speed) || 1));
  const sped = Math.abs(speed - 1) > 0.01;
  const dur = rawDur / speed;
  const work = path.join(os.tmpdir(), `clipsnipe-enh-${crypto.randomUUID().slice(0, 8)}`);
  await fs.promises.mkdir(work, { recursive: true });

  try {
    const args = ['-y', '-v', 'error', '-i', orig];
    const filters: string[] = [];
    let vMap = '0:v';
    let reencode = false;

    const shiftT = (t: number) => (t - trimStart) / speed;
    const rawCaptionLines = spec.subtitles.enabled ? toCaptionLines(spec.subtitles.lines) : [];
    const captionLines: CaptionLine[] = rawCaptionLines
      .map((l) => ({
        start: Math.max(0, shiftT(l.start)),
        end: Math.min(dur, shiftT(l.end)),
        words: l.words
          .map((w) => ({ ...w, s: Math.max(0, shiftT(w.s)), e: Math.min(dur, shiftT(w.e)) }))
          .filter((w) => w.e > w.s + 0.01),
      }))
      .filter((l) => l.end > l.start + 0.02 && l.words.length > 0);
    const header = (spec.header ?? '').trim();
    const fx = spec.effects ?? {};
    const zoom = Math.max(1, Math.min(1.35, Number(fx.zoom) || 1));
    // Works with an empty header too, so a baked-in header can be removed, not just replaced
    const coverTop = Boolean(spec.coverHeader);

    let vIn = '[0:v]';
    let outW = probe.width || 1080;
    let outH = probe.height || 1920;

    // 1. Trim + speed before layout so everything downstream shares the exact output timeline
    const vTime: string[] = [];
    if (trimmed) vTime.push(`trim=start=${trimStart.toFixed(3)}:end=${trimEnd.toFixed(3)},setpts=PTS-STARTPTS`);
    if (sped) vTime.push(`setpts=PTS/${speed.toFixed(4)}`);
    if (vTime.length) {
      filters.push(`${vIn}${vTime.join(',')}[vtime]`);
      vIn = '[vtime]';
      vMap = '[vtime]';
      reencode = true;
    }

    // 2. Output format & camera split framing (Mobile 9:16 vs Desktop 16:9)
    const fr = spec.framing;
    if (fr && fr.format === 'mobile') {
      const baseLayout: Layout = {
        mode: fr.mode ?? 'split',
        cam: fr.cam ?? { x: 0.72, y: 0.65, w: 0.26, h: 0.33 },
        focusX: fr.focusX ?? 0.5,
        source: 'manual',
        note: 'editor framing',
      };
      const layout = withSplitRatio(baseLayout, fr.splitRatio);
      filters.push(buildVideoFilter(probe.width || 1920, probe.height || 1080, layout, 1, { input: vIn }));
      vIn = '[vbase]';
      vMap = '[vbase]';
      outW = 1080;
      outH = 1920;
      reencode = true;
    } else if (fr && fr.format === 'desktop') {
      filters.push(`${vIn}scale=1920:1080:force_original_aspect_ratio=decrease:flags=lanczos,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black,setsar=1[vbase]`);
      vIn = '[vbase]';
      vMap = '[vbase]';
      outW = 1920;
      outH = 1080;
      reencode = true;
    }

    // 3. Visual FX (zoom, filter presets, fine brightness/contrast/saturation, vignette, fade)
    const vFx: string[] = [];
    if (zoom > 1.01) {
      vFx.push(`scale=${Math.round((outW * zoom) / 2) * 2}:${Math.round((outH * zoom) / 2) * 2},crop=${outW}:${outH}`);
    }
    const preset = fx.filter ?? 'none';
    if (preset === 'vivid') vFx.push('eq=saturation=1.32:contrast=1.09');
    else if (preset === 'warm') vFx.push('colorbalance=rs=0.08:gs=0.02:bs=-0.08:rm=0.05:bm=-0.05,eq=saturation=1.12');
    else if (preset === 'cool') vFx.push('colorbalance=rs=-0.07:gs=0.01:bs=0.09:rm=-0.04:bm=0.06,eq=contrast=1.05');
    else if (preset === 'cinema') vFx.push('colorbalance=rs=-0.04:bs=0.06:rh=0.05:bh=-0.04,eq=contrast=1.14:saturation=0.92');
    else if (preset === 'bw') vFx.push('eq=saturation=0:contrast=1.15');
    if (fx.vibrance && preset === 'none') vFx.push('eq=saturation=1.22:contrast=1.06');

    const eqParts: string[] = [];
    const bri = Math.max(-0.3, Math.min(0.3, Number(fx.brightness) || 0));
    const con = Math.max(0.6, Math.min(1.5, fx.contrast ?? 1));
    const sat = Math.max(0, Math.min(2, fx.saturation ?? 1));
    if (Math.abs(bri) > 0.005) eqParts.push(`brightness=${bri.toFixed(3)}`);
    if (Math.abs(con - 1) > 0.005) eqParts.push(`contrast=${con.toFixed(3)}`);
    if (Math.abs(sat - 1) > 0.005) eqParts.push(`saturation=${sat.toFixed(3)}`);
    if (eqParts.length) vFx.push(`eq=${eqParts.join(':')}`);

    if (fx.vignette) vFx.push('vignette=PI/5');
    if (fx.fade) vFx.push(`fade=t=in:st=0:d=0.35,fade=t=out:st=${Math.max(0, dur - 0.4).toFixed(2)}:d=0.4`);
    if (vFx.length) {
      filters.push(`${vIn}${vFx.join(',')}[vpre]`);
      vIn = '[vpre]';
      vMap = '[vpre]';
      reencode = true;
    }

    // 3b. Timed section effects (zoom, shake, bw, flash, blur, red, vivid, vignette on [start, end] only)
    const timedEffects = (spec.timedEffects ?? []).filter((e) => e && e.end > e.start);
    for (let i = 0; i < timedEffects.length; i++) {
      const te = timedEffects[i];
      const sOut = Math.max(0, shiftT(te.start));
      const eOut = Math.min(dur, shiftT(te.end));
      if (eOut <= sOut + 0.02) continue;
      const en = `between(t\\,${sOut.toFixed(2)}\\,${eOut.toFixed(2)})`;
      const amt = Math.max(0.2, Math.min(1, te.intensity ?? 0.7));
      const outLbl = `[vte${i}]`;
      if (te.kind === 'zoom') {
        const zf = 1 + 0.08 + amt * 0.34; // 1.15×..1.42×
        const zw = Math.round((outW * zf) / 2) * 2;
        const zh = Math.round((outH * zf) / 2) * 2;
        filters.push(`${vIn}split=2[vta${i}][vtb${i}]`);
        filters.push(`[vtb${i}]scale=${zw}:${zh},crop=${outW}:${outH}[vtz${i}]`);
        filters.push(`[vta${i}][vtz${i}]overlay=0:0:enable='${en}'${outLbl}`);
      } else if (te.kind === 'shake') {
        const amp = Math.max(6, Math.round(amt * 28));
        const sw = Math.round((outW + amp * 2 + 8) / 2) * 2;
        const sh = Math.round((outH + amp * 2 + 8) / 2) * 2;
        filters.push(`${vIn}split=2[vta${i}][vtb${i}]`);
        filters.push(`[vtb${i}]scale=${sw}:${sh},crop=${outW}:${outH}:(iw-ow)/2+${amp}*sin(t*45):(ih-oh)/2+${amp}*cos(t*37)[vts${i}]`);
        filters.push(`[vta${i}][vts${i}]overlay=0:0:enable='${en}'${outLbl}`);
      } else if (te.kind === 'bw') {
        filters.push(`${vIn}eq=saturation=0:contrast=${(1.06 + amt * 0.16).toFixed(2)}:enable='${en}'${outLbl}`);
      } else if (te.kind === 'flash') {
        filters.push(`${vIn}eq=brightness=${(0.12 + amt * 0.32).toFixed(2)}:contrast=${(1.05 + amt * 0.12).toFixed(2)}:enable='${en}'${outLbl}`);
      } else if (te.kind === 'blur') {
        const rad = Math.max(3, Math.round(amt * 16));
        filters.push(`${vIn}boxblur=${rad}:2:enable='${en}'${outLbl}`);
      } else if (te.kind === 'red') {
        const rs = (0.12 + amt * 0.32).toFixed(2);
        const bs = (-0.06 - amt * 0.14).toFixed(2);
        filters.push(`${vIn}colorbalance=rs=${rs}:gs=${bs}:bs=${bs}:rm=${(Number(rs) * 0.7).toFixed(2)}:enable='${en}'${outLbl}`);
      } else if (te.kind === 'vivid') {
        filters.push(`${vIn}eq=saturation=${(1.2 + amt * 0.5).toFixed(2)}:contrast=${(1.04 + amt * 0.12).toFixed(2)}:enable='${en}'${outLbl}`);
      } else if (te.kind === 'vignette') {
        filters.push(`${vIn}vignette=PI/4:enable='${en}'${outLbl}`);
      } else {
        continue;
      }
      vIn = outLbl;
      vMap = outLbl;
      reencode = true;
    }

    if (coverTop) {
      // Blur + darken top 275px strip so any previously baked-in header cannot bleed through
      filters.push(`${vIn}split=2[vcb][vtop]`);
      filters.push('[vtop]crop=iw:min(275\\,ih):0:0,boxblur=32:4,eq=brightness=-0.22[vtopb]');
      filters.push('[vcb][vtopb]overlay=0:0[vcov]');
      vIn = '[vcov]';
      vMap = '[vcov]';
      reencode = true;
    }

    let inputIdx = 1;
    if (captionLines.length || header || fx.progressBar) {
      const y = spec.subtitles.y ?? (spec.subtitles.position === 'auto' ? (/split/i.test(layoutHint) ? 1460 : 1340) : POS_Y[spec.subtitles.position]);
      await fs.promises.writeFile(
        path.join(work, 'subs.ass'),
        buildAss(captionLines, {
          font: FONT,
          style: spec.subtitles.style,
          captionY: y,
          censor: spec.subtitles.censor,
          header: header
            ? { text: header, y: Math.max(60, Math.min(1800, Math.round(spec.headerY ?? HEADER_Y))), durationSec: dur, style: spec.headerStyle }
            : undefined,
          progressBar: fx.progressBar ? { durationSec: dur } : undefined,
        }),
        'utf8'
      );
      filters.push(`${vIn}ass=subs.ass[vout]`);
      vMap = '[vout]';
      reencode = true;
    }

    // audio: original voice (trimmed + sped) + sfx + (ducked) music
    const mix: string[] = [];
    const aPre: string[] = [];
    if (trimmed) aPre.push(`atrim=start=${trimStart.toFixed(3)}:end=${trimEnd.toFixed(3)},asetpts=PTS-STARTPTS`);
    if (sped) aPre.push(`atempo=${speed.toFixed(4)}`);
    aPre.push('aresample=48000', 'aformat=channel_layouts=stereo');
    const voice = `[0:a]${aPre.join(',')}`;
    const music = spec.music ? resolveAsset(spec.music.asset) : null;
    if (spec.music && !music) log.warn(`music file not found: ${spec.music.asset}`);
    if (music && spec.music) {
      filters.push(`${voice},asplit=2[voice][sc]`);
      args.push('-stream_loop', '-1', '-ss', Math.max(0, spec.music.offset || 0).toFixed(2), '-i', music);
      const vol = Math.max(0, Math.min(1, spec.music.volume)).toFixed(3);
      const fadeOut = Math.max(0, dur - 1.2).toFixed(2);
      filters.push(`[${inputIdx}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${dur.toFixed(3)},volume=${vol},afade=t=in:d=0.8,afade=t=out:st=${fadeOut}:d=1.2[mraw]`);
      if (spec.music.duck) {
        filters.push('[mraw][sc]sidechaincompress=threshold=0.04:ratio=8:attack=20:release=400:makeup=1[music]');
      } else {
        filters.push('[sc]anullsink');
        filters.push('[mraw]anull[music]');
      }
      mix.push('[voice]', '[music]');
      inputIdx++;
    } else {
      filters.push(`${voice}[voice]`);
      mix.push('[voice]');
    }
    for (const [i, sfxItem] of spec.sfx.entries()) {
      const file = resolveAsset(sfxItem.asset);
      const atOut = shiftT(sfxItem.at);
      if (!file || atOut < 0 || atOut >= dur) continue;
      args.push('-i', file);
      const ms = Math.max(0, Math.round(atOut * 1000));
      filters.push(`[${inputIdx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${Math.max(0, Math.min(2, sfxItem.volume)).toFixed(3)},adelay=${ms}|${ms}[fx${i}]`);
      mix.push(`[fx${i}]`);
      inputIdx++;
    }
    filters.push(`${mix.join('')}amix=inputs=${mix.length}:duration=first:dropout_transition=0:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[aout]`);

    const out = path.join(work, 'out.mp4');
    args.push('-filter_complex', filters.join(';'), '-map', vMap, '-map', '[aout]');
    if (reencode) args.push(...(await detectVideoEncoder()).args);
    else args.push('-c:v', 'copy');
    args.push('-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-t', dur.toFixed(3), '-movflags', '+faststart', out);
    await run(FFMPEG, args, { cwd: work, timeoutMs: 15 * 60 * 1000 });

    await fs.promises.copyFile(out, clip);
    // subtitles sidecar for platforms that take an SRT upload
    if (captionLines.length) await fs.promises.writeFile(srtPath(clip), buildSrt(captionLines), 'utf8');
    else if (!prev.hadCaptions) await fs.promises.rm(srtPath(clip), { force: true });
    const state: EnhanceState = { spec, hadCaptions: prev.hadCaptions, updatedAt: new Date().toISOString() };
    await fs.promises.writeFile(statePath(clip), JSON.stringify(state, null, 2), 'utf8');
    log.info(`enhanced ${path.basename(clip)}${header ? ` · header "${header}"` : ''}${captionLines.length ? ` · ${captionLines.length} caption lines` : ''}${spec.sfx.length ? ` · ${spec.sfx.length} sfx` : ''}${music ? ' · music' : ''}`);
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true });
  }
}

/** Fully automatic: build the auto edit and render it. Used after renders when config.enhance.auto is on. */
export async function autoEnhanceClip(
  clip: string,
  cfg: AutoEnhanceConfig,
  layoutHint = '',
  initialHeader?: string,
  reaction?: { atSec: number; kind: 'laugh' | 'shock' | 'yell' | 'scare' }
): Promise<string[]> {
  // A quote from the transcript beats the render-time pick; the render-time pick is the fallback
  const { spec, notes } = initialHeader?.trim()
    ? await autoSpec(clip, { ...cfg, header: true, fallbackHeader: initialHeader, reaction })
    : await autoSpec(clip, { ...cfg, header: false, reaction });
  const changed =
    Boolean(spec.header.trim()) ||
    (spec.subtitles.enabled && spec.subtitles.lines.length > 0) ||
    spec.sfx.length > 0 ||
    Boolean(spec.music);
  if (changed) await applyEnhance(clip, spec, layoutHint);
  return notes;
}
