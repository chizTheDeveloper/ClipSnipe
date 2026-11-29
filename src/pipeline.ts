import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { FFMPEG, commandWorks, log, probeVideo, run } from './proc.ts';
import {
  type Variant,
  type VodInfo,
  getClipDownload,
  getCommunityClips,
  getRecentVods,
  getVod,
  getVodPlaylists,
  parseTwitchInput,
  sampleChat,
} from './twitch.ts';
import { downloadRange, fetchMediaPlaylist, type MediaPlaylist } from './hls.ts';
import { loudnessPerSecond } from './loudness.ts';
import { type Moment, type Signals, buildTracks, mergeRanges, pickMoments } from './scoring.ts';
import type { ClipStyle } from './style.ts';
import { type Box, type Layout, camBoxAroundFace, captionYFor, decideLayout, isFullCamGame, splitPanes, withSplitRatio } from './layout.ts';
import { detectFaces, localCapabilities, transcribe, type Word } from './local-ml.ts';
import { type Judged, judgeCandidates } from './judge.ts';
import { DEFAULT_RATING_FLOOR } from './rating.ts';
import { type CaptionStyle, autoHeader, buildAss, buildSrt, groupLines, maskSlurs, parseSubtitles, shortsTitle, snapToWords } from './captions.ts';
import { type EffectsConfig, type EncoderChoice, HEADER_Y, detectVideoEncoder, extractFrame, extractWav, hasHeaderLogo, renderClip } from './render.ts';
import { type HookConfig, hasHooks, runBatchHook, runClipHooks } from './hooks.ts';
import { type AutoEnhanceConfig, autoEnhanceClip } from './enhance.ts';

export type SubtitleMode = 'off' | 'source' | 'whisper';

export interface PipelineOptions {
  outDir: string;
  count: number;
  targetLen: number;
  minLen: number;
  maxLen: number;
  /** minimum highlight score (0..1) required to render a clip (0 = no gate) */
  minScore: number;
  /** minimum 0–10 viral rating for live auto-clips; lower ones are never rendered (0 = off, default 7) */
  minRating?: number;
  /** live: clips under minRating but at least this rating can still be kept as the hour's best (default 4) */
  ratingFloor?: number;
  /** live: keep up to this many clips per rolling hour, filling with the best under-bar clips (default 3, 0 = off) */
  topPerHour?: number;
  /** analyze only this part of the source (minutes) */
  fromMin?: number;
  toMin?: number;
  /** cap for full-audio scans when there is no chat/clip data (minutes) */
  maxAudioScanMin: number;
  layout: 'auto' | 'split' | 'full' | 'blur-bg';
  /** manual facecam centre + width (normalized), forces split layout */
  cam?: { x: number; y: number; w: number };
  /** opt-in OpenCV facecam detection when no --cam preset is set (default false = zero Python) */
  detectFacecam: boolean;
  /** extra game/category names treated as fullscreen-cam (no split) */
  fullCamGames?: string[];
  /** off = no captions, source = existing VTT/SRT only (zero AI), whisper = local Whisper ASR */
  subtitles: SubtitleMode;
  captionStyle: CaptionStyle;
  whisperModel: string;
  language?: string;
  hook: boolean;
  /** big title at the top for the whole clip (auto: game from category / stream title, e.g. "GTA 6") */
  header: boolean;
  fps: number;
  encoder: EncoderChoice;
  concurrency: number;
  effects?: EffectsConfig;
  hooks?: HookConfig;
  /** subtitles / sfx / music added automatically after each render */
  autoEnhance?: AutoEnhanceConfig;
  /** 'viral' = Shorts preset (see style.ts): 50/50 split, 9–20s tight trim, seam captions, clean frame, Shorts titles */
  style?: ClipStyle;
  /** split layout: the facecam's share of the frame height (default ~0.34; viral 0.5) */
  splitRatio?: number;
  /** words per caption line (default 3; viral 2) */
  captionWords?: number;
  /** captions low in the frame (auto) or on the seam between facecam and gameplay */
  captionPlacement?: 'auto' | 'seam';
  /** mask swears in burned-in captions ("F*CK") */
  censor?: boolean;
  /** "*SHOCKED*"-style captions in silent beats when the streamer reacts (live) */
  reactionCues?: boolean;
  /** 'shorts' = "Streamer: "Quote" In Game! 😭💀" titles; 'transcript' = the spoken line as is */
  titleFormat?: 'transcript' | 'shorts';
  /** live: start just before the moment and end right after the reaction instead of a fixed window */
  tightTrim?: boolean;
  /**
   * live: delete clips saved under `belowRating` (default minRating) once they're `afterMin` minutes old (default 30),
   * unless you downloaded, rated (≥ the bar) or hand-edited them. Only clips made while it's on. false/absent = off.
   */
  autoDelete?: { belowRating?: number; afterMin?: number } | false;
  /**
   * VOD / file: rate every candidate like the live sniper (hook line, face vs the streamer's normal face, scream,
   * chat reaction) and render only the best `count` that reach `ratingFloor`. Default on; `--no-judge` turns it off.
   */
  judge?: boolean;
  /** candidates judged per clip wanted (default 4: count 6 → 24 judged) */
  judgePool?: number;
  /** internal: spread picked moments across the whole range (judging candidate pool) */
  spreadCandidates?: boolean;
  keepTemp: boolean;
  dryRun: boolean;
}

export const DEFAULT_OPTIONS: PipelineOptions = {
  outDir: 'clips',
  count: 5,
  targetLen: 30,
  minLen: 15,
  maxLen: 90,
  minScore: 0,
  maxAudioScanMin: 240,
  layout: 'auto',
  detectFacecam: false,
  subtitles: 'source',
  captionStyle: 'hormozi',
  whisperModel: 'small',
  hook: true,
  header: true,
  fps: 30,
  encoder: 'auto',
  concurrency: 2,
  keepTemp: false,
  dryRun: false,
};

export interface ClipResult {
  rank: number;
  file?: string;
  title: string;
  startSec: number;
  endSec: number;
  score: number;
  reasons: string[];
  sourceLink?: string;
  /** how the vertical layout was chosen for this clip */
  layout?: string;
  /** live only: how chat reacted after the moment (feeds the 0–10 rating) */
  chatReaction?: { reactors: number; laughers: number; shocked: number; clipCalls: number; lift: number; crowdTarget?: number };
  /** live only: 0 = chat too small to judge by, 1 = big chat */
  chatWeight?: number;
  /** live only: biggest sudden loudness jump in the clip (screams / scare stings), dB */
  startleDb?: number;
  /** live only: streamer's visible facecam reaction (face.ts summarizeFace) */
  face?: { score: number; burst: number; intensity: number; coverage: number; reasons: string[] };
  /** live only: the streamer's reaction in the rendered clip (drives the zoom / freeze / sound effects) */
  reaction?: { atSec: number; kind: 'laugh' | 'shock' | 'yell' | 'scare' };
  /** live only: reaction-aware edit applied at render */
  edit?: { cutSec: number; freezeAtSec?: number };
  /** 0–10 viral rating */
  rating?: number;
  /** live: why it got that rating (shown in the Library) */
  ratingNotes?: string[];
  /** kept as one of its hour's best moments despite rating under minRating */
  candidate?: boolean;
  manual?: boolean;
  createdAtMs?: number;
}

export type Source =
  | { kind: 'vod'; vod: VodInfo }
  | { kind: 'file'; path: string; name: string; channel: string; game: string; forced?: Moment[]; subtitleWords?: Word[] };

export const FONT = process.env.CLIPSNIPE_FONT || (process.platform === 'win32' ? 'Arial Black' : 'DejaVu Sans');

export function slugify(s: string, max = 50): string {
  return (
    s
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, max)
      .replace(/-+$/, '') || 'clip'
  );
}

export function hms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m${String(s % 60).padStart(2, '0')}s`;
}

function progress(label: string) {
  let lastPct = -1;
  return (done: number, total: number) => {
    const pct = Math.floor((done / Math.max(1, total)) * 100);
    if (pct !== lastPct && process.stdout.isTTY) {
      lastPct = pct;
      process.stdout.write(`\r  ${label} ${pct}%   `);
      if (done >= total) process.stdout.write('\n');
    }
  };
}

async function loadSiblingSubtitles(videoPath: string): Promise<Word[] | undefined> {
  const stem = videoPath.replace(/\.[^.]+$/, '');
  const dir = path.dirname(videoPath);
  const base = path.basename(stem);
  try {
    const entries = await fs.promises.readdir(dir);
    const subFile = entries.find((f) => f.startsWith(base) && /\.(vtt|srt)$/i.test(f));
    if (!subFile) return undefined;
    const text = await fs.promises.readFile(path.join(dir, subFile), 'utf8');
    const words = parseSubtitles(text);
    return words.length ? words : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveSource(rawInput: string, work: string, o: PipelineOptions): Promise<Source> {
  const input = cleanInput(rawInput);
  if (fs.existsSync(input) && fs.statSync(input).isFile()) {
    const resolved = path.resolve(input);
    const name = path.basename(input).replace(/\.[^.]+$/, '');
    const subtitleWords = o.subtitles === 'source' ? await loadSiblingSubtitles(resolved) : undefined;
    if (subtitleWords?.length) log.info(`loaded ${subtitleWords.length} subtitle words from sidecar file`);
    return { kind: 'file', path: resolved, name, channel: name, game: '', subtitleWords };
  }

  const tw = parseTwitchInput(input);
  if (tw?.kind === 'vod') return { kind: 'vod', vod: await getVod(tw.id) };
  if (tw?.kind === 'channel') {
    const vods = await getRecentVods(tw.login, 1);
    if (!vods.length) throw new Error(`${tw.login} has no saved VODs (past broadcasts may be disabled).`);
    log.info(`latest VOD of ${tw.login}: ${vods[0].id} "${vods[0].title}"${vods[0].status === 'RECORDING' ? ' (live, still recording)' : ''}`);
    return { kind: 'vod', vod: vods[0] };
  }
  if (tw?.kind === 'clip') {
    const clip = await getClipDownload(tw.slug);
    const file = path.join(work, 'clip-source.mp4');
    const res = await fetch(clip.mp4Url);
    if (!res.ok) throw new Error(`Clip download failed (HTTP ${res.status}).`);
    await fs.promises.writeFile(file, Buffer.from(await res.arrayBuffer()));
    const dur = (await probeVideo(file)).durationSec || clip.durationSec;
    return {
      kind: 'file',
      path: file,
      name: slugify(clip.title),
      channel: clip.login,
      game: clip.game,
      forced: [{ startSec: 0, endSec: dur, peakSec: 0, score: 1, reasons: ['single Twitch clip'], viewerTitle: clip.title }],
    };
  }

  if (/^https?:\/\//i.test(input)) {
    if (!(await commandWorks('yt-dlp'))) {
      throw new Error('Only Twitch URLs are built in. Install yt-dlp (https://github.com/yt-dlp/yt-dlp) to clip from YouTube and other sites, or pass a local video file.');
    }
    const meta = await run('yt-dlp', ['--skip-download', '--no-playlist', '--print', '%(uploader)s\t%(title)s', input], { timeoutMs: 120000 });
    const [uploader = 'video', title = 'video'] = meta.stdout.trim().split('\t');
    const file = path.join(work, 'download.mp4');
    log.info(`downloading with yt-dlp: ${title}`);
    const ytArgs = [
      '--no-playlist',
      '-f', 'bv*[height<=1080]+ba/b[height<=1080]/b',
      '--merge-output-format', 'mp4',
      '--ffmpeg-location', FFMPEG,
    ];
    if (o.subtitles === 'source') {
      const lang = o.language || 'en';
      ytArgs.push('--write-subs', '--write-auto-subs', '--sub-langs', `${lang}.*,${lang}`, '--sub-format', 'vtt');
    }
    ytArgs.push('-o', file, input);
    await run('yt-dlp', ytArgs, { timeoutMs: 4 * 60 * 60 * 1000 });
    const subtitleWords = o.subtitles === 'source' ? await loadSiblingSubtitles(file) : undefined;
    if (subtitleWords?.length) log.info(`loaded ${subtitleWords.length} subtitle words from source VTT (no Whisper needed)`);
    return { kind: 'file', path: file, name: slugify(title), channel: uploader, game: '', subtitleWords };
  }
  throw new Error(`Don't know how to read "${input}". Pass a Twitch channel/VOD/clip URL, a video URL (with yt-dlp), or a local file.`);
}

/** Strips the quotes Windows "Copy as path" adds, and surrounding whitespace. */
export function cleanInput(raw: string): string {
  return raw.trim().replace(/^["']+|["']+$/g, '').trim();
}

export function outDirFor(o: PipelineOptions, src: Source): string {
  const channel = src.kind === 'vod' ? src.vod.login : src.channel;
  return path.resolve(o.outDir, slugify(channel, 40), src.kind === 'vod' ? `vod-${src.vod.id}` : src.name);
}

export interface FoundMoments {
  moments: Moment[];
  /** full-quality video playlist (VODs only) */
  videoPlaylist: MediaPlaylist | null;
  /** all video variants, best first (VODs only) */
  variants: Variant[];
  /** combined highlight score per second starting at heat.startSec (for timeline display) */
  heat?: { startSec: number; values: number[] };
}

/** Step 1 of the pipeline: score the source and pick the best moments. */
/** judging candidate pool: at most 2 per 10 minutes so a long range is actually searched */
const SPREAD = { windowSec: 600, max: 2 };

export async function findMoments(src: Source, o: PipelineOptions, work: string): Promise<FoundMoments> {
  const game = src.kind === 'vod' ? src.vod.game : src.game;
  if (src.kind === 'vod') {
    const vod = src.vod;
    const from = Math.max(0, (o.fromMin ?? 0) * 60);
    const to = Math.min(vod.lengthSec, o.toMin ? o.toMin * 60 : Infinity);
    if (to - from < o.minLen) throw new Error(`Analysis range is too short (${Math.round(to - from)}s).`);
    log.info(`"${vod.title}" · ${vod.displayName} · ${game || 'no category'} · ${hms(vod.lengthSec)}`);

    const playlists = await getVodPlaylists(vod.id);
    const variant = playlists.videos.find((v) => v.height > 0 && v.height <= 1080) || playlists.videos[0];
    if (!variant) throw new Error('VOD has no video variants.');
    log.info(`video quality: ${variant.height || '?'}p (${variant.name || 'unnamed'})`);

    log.step('Collecting signals');
    const communityClips = await getCommunityClips(vod).catch((e) => {
      log.warn(`community clips unavailable: ${(e as Error).message}`);
      return [];
    });
    const inRange = communityClips.filter((c) => c.offsetSec >= from && c.offsetSec < to);
    log.info(`${inRange.length} community clips from this VOD`);

    const step = Math.round(Math.min(60, Math.max(15, (to - from) / 1500)));
    const chat = await sampleChat(vod.id, from, to, step, progress(`chat replay (every ${step}s)`)).catch((e) => {
      log.warn(`chat replay unavailable: ${(e as Error).message}`);
      return [];
    });
    const active = chat.filter((c) => c.rate > 0).length;
    log.info(`${active}/${chat.length} chat samples with messages`);

    const sig: Signals = { startSec: from, length: to - from, communityClips: inRange, chat, loudness: [] };
    const pick = { count: o.count, targetLen: o.targetLen, minLen: o.minLen, maxLen: o.maxLen, chatDelaySec: 6, minScore: o.minScore, spread: o.spreadCandidates ? SPREAD : undefined };

    if (playlists.audio) {
      const audioPl = await fetchMediaPlaylist(playlists.audio);
      const loud = new Array<number>(Math.ceil(to - from)).fill(NaN);
      let ranges: Array<[number, number]>;
      // judging wants candidates from the whole range, so it needs loudness everywhere, not just near chat bursts
      if (!o.spreadCandidates && (inRange.length > 0 || active >= 5)) {
        // cheap signals first, then measure audio only around the candidates
        const candidates = pickMoments(sig, { ...pick, count: o.count * 3 });
        ranges = mergeRanges(candidates.map((m) => [Math.max(from, m.startSec - 60), Math.min(to, m.endSec + 60)]));
        log.info(`measuring audio around ${candidates.length} candidates`);
      } else {
        const end = Math.min(to, from + o.maxAudioScanMin * 60);
        ranges = [[from, end]];
        log.info(`no chat/clip data — scanning ${Math.round((end - from) / 60)} min of audio`);
      }
      for (const [a, b] of ranges) {
        const f = path.join(work, `audio-${Math.round(a)}.ts`);
        const got = await downloadRange(audioPl, a, b, f, { onProgress: progress(`audio ${hms(a)}–${hms(b)}`) });
        const per = await loudnessPerSecond(f, { seekSec: Math.max(0, a - got.fileStartSec) });
        per.forEach((db, i) => {
          const idx = Math.floor(a - from) + i;
          if (idx >= 0 && idx < loud.length) loud[idx] = db;
        });
        await fs.promises.unlink(f).catch(() => undefined);
      }
      sig.loudness = loud;
    } else {
      log.warn('no audio-only stream; skipping loudness');
    }

    return {
      moments: pickMoments(sig, pick),
      videoPlaylist: await fetchMediaPlaylist(variant.url),
      variants: playlists.videos,
      heat: { startSec: from, values: buildTracks(sig, pick).combined },
    };
  }
  if (src.forced) return { moments: src.forced, videoPlaylist: null, variants: [] };

  log.step('Measuring audio');
  const dur = (await probeVideo(src.path)).durationSec;
  const from = Math.max(0, (o.fromMin ?? 0) * 60);
  const to = Math.min(dur || Infinity, o.toMin ? o.toMin * 60 : Infinity, from + o.maxAudioScanMin * 60);
  const loud = await loudnessPerSecond(src.path, { seekSec: from, durationSec: Number.isFinite(to) ? to - from : undefined });
  log.info(`${Math.round(loud.length / 60)} min of audio measured (local files have no chat data; loudness only)`);
  const sig: Signals = { startSec: from, length: loud.length, communityClips: [], chat: [], loudness: loud };
  const pick = { count: o.count, targetLen: o.targetLen, minLen: o.minLen, maxLen: o.maxLen, chatDelaySec: 0, minScore: o.minScore, spread: o.spreadCandidates ? SPREAD : undefined };
  return {
    moments: pickMoments(sig, pick),
    videoPlaylist: null,
    variants: [],
    heat: { startSec: from, values: buildTracks(sig, pick).combined },
  };
}

/** Deterministic (no-CV) layout from options + category. Used by the pipeline and as the editor's starting framing. */
export function defaultLayout(o: Pick<PipelineOptions, 'cam' | 'layout' | 'fullCamGames'>, game: string, aspect: number): Layout {
  if (o.cam) {
    return { mode: 'split', cam: camBoxAroundFace(o.cam.x, o.cam.y, o.cam.w / 3.4, aspect), focusX: 0.5, source: 'manual', note: 'preset facecam position (--cam / config)' };
  }
  if (o.layout === 'full') return { mode: 'full', focusX: 0.5, source: 'manual', note: 'full centre crop (--layout full)' };
  if (o.layout === 'blur-bg') return { mode: 'blur-bg', focusX: 0.5, source: 'manual', note: 'full 16:9 over blurred background (--layout blur-bg)' };
  if (o.layout === 'auto' && isFullCamGame(game, o.fullCamGames)) {
    return { mode: 'full', focusX: 0.5, source: 'default', note: `category "${game}" → full centre crop (no CV)` };
  }
  if (o.layout === 'split') {
    return {
      mode: 'split',
      cam: camBoxAroundFace(0.12, 0.8, 0.06, aspect),
      focusX: 0.5,
      source: 'manual',
      note: 'split layout with default corner cam (set --cam or config for exact framing)',
    };
  }
  return { mode: 'full', focusX: 0.5, source: 'default', note: 'centre crop (zero-AI default; set --cam X,Y,W in config or pass --detect-cam)' };
}

export interface ClipRenderArgs {
  input: string;
  /** seconds into `input` where the clip starts */
  offsetSec: number;
  durationSec: number;
  /** moment in source time (startSec/endSec/peakSec/score/reasons) */
  moment: Moment;
  rank: number;
  layout: Layout;
  channel: string;
  game: string;
  isTwitch: boolean;
  outDir: string;
  work: string;
  o: PipelineOptions;
  doWhisper: boolean;
  /** subtitle words on the `input` timeline (sidecar / yt-dlp VTT) */
  inputWords?: Word[];
  /** move the in/out points onto word boundaries (auto mode); off when a person trimmed the clip */
  snapToSpeech: boolean;
  /** file name stem without extension (default `NN-<title-slug>`) */
  baseName?: string;
  title?: string;
  /** hook banner text; null = no hook, undefined = automatic */
  hook?: string | null;
  /** header text pinned at the top; null = none, undefined = automatic from game / stream title */
  header?: string | null;
  /** stream / VOD title, used to find the game for the automatic header */
  sourceTitle?: string;
  sourceLink?: string;
}

export interface RenderedClip {
  result: ClipResult;
  outFile: string;
  srtFile?: string;
  txtFile: string;
  captionText: string;
}

/** Captions + title + ASS overlay + ffmpeg render for one clip. Shared by the auto pipeline and the studio editor. */
export async function renderMomentClip(a: ClipRenderArgs): Promise<RenderedClip> {
  const { o, rank } = a;
  const layout = withSplitRatio(a.layout, o.splitRatio);
  let offset = a.offsetSec;
  let dur = a.durationSec;
  let words: Word[] = [];

  const placeWords = (rel: Word[], pre: number) => {
    if (a.snapToSpeech) {
      const [ns, ne] = snapToWords(rel, 0, dur);
      const shift = Math.max(-pre, ns);
      offset += shift;
      dur = Math.max(o.minLen * 0.8, ne - shift);
      return rel.map((w) => ({ ...w, s: w.s - shift, e: w.e - shift })).filter((w) => w.e > 0 && w.s < dur);
    }
    return rel.filter((w) => w.e > 0 && w.s < dur);
  };

  if (a.doWhisper) {
    const pre = Math.min(1.5, offset);
    const wav = path.join(a.work, `clip-${rank}-${crypto.randomUUID().slice(0, 6)}.wav`);
    await extractWav(a.input, offset - pre, dur + pre + 2.5, wav);
    log.info(`transcribing (whisper ${o.whisperModel})…`);
    const t = await transcribe(wav, o.whisperModel, o.language).catch((e) => {
      log.warn(`transcription failed: ${(e as Error).message.split('\n')[0]}`);
      return { language: '', words: [] as Word[] };
    });
    words = placeWords(t.words.map((w) => ({ ...w, s: w.s - pre, e: w.e - pre })), pre);
    log.info(`${words.length} words${t.language ? ` (${t.language})` : ''}`);
  } else if (o.subtitles === 'source' && a.inputWords?.length) {
    const pre = Math.min(1.5, offset);
    const rel = a.inputWords
      .filter((w) => w.e > offset - pre && w.s < offset + dur + 2.5)
      .map((w) => ({ ...w, s: w.s - offset, e: w.e - offset }));
    words = placeWords(rel, pre);
  }

  const peakRel = a.moment.peakSec > a.moment.startSec ? a.moment.peakSec - a.moment.startSec : undefined;
  const title =
    a.title?.trim() ||
    (o.titleFormat === 'shorts'
      ? shortsTitle({ streamer: a.channel, words, peakSec: peakRel, game: a.game, streamTitle: a.sourceTitle })
      : pickTitle(a.moment, words, a.channel, a.game, rank));
  const autoHook = o.hook && a.moment.viewerTitle ? shorten(a.moment.viewerTitle, 48) : undefined;
  const hookText = a.hook === null ? undefined : a.hook !== undefined ? a.hook.trim() || undefined : autoHook;
  const base = a.baseName || `${String(rank).padStart(2, '0')}-${slugify(title)}`;
  const lines = groupLines(words, { maxWords: o.captionWords });
  const fx = o.effects ?? {};
  const watermark = fx.watermark === 'auto' ? `@${a.channel}` : fx.watermark;
  const logo = hasHeaderLogo(fx) && a.header !== null;
  const autoHead = o.header
    ? autoHeader(a.game, a.sourceTitle, {
        viewerTitle: a.moment.viewerTitle,
        reasons: a.moment.reasons,
        words,
        peakSec: a.moment.peakSec > a.moment.startSec ? a.moment.peakSec - a.moment.startSec : undefined,
        channel: a.channel,
      })
    : undefined;
  const headerText = logo || a.header === null ? undefined : a.header !== undefined ? a.header.trim() || undefined : autoHead;
  const deferHeader = Boolean(o.autoEnhance?.auto && headerText && !logo);
  const burnHeader = deferHeader ? undefined : headerText;
  const hookY = layout.mode === 'split' ? splitPanes(layout).camH : logo ? 420 : 300;
  const hasOverlay = lines.length > 0 || Boolean(hookText) || Boolean(burnHeader) || Boolean(fx.progressBar) || Boolean(watermark);
  let assFile: string | undefined;
  if (hasOverlay) {
    assFile = path.join(a.work, `${base}.ass`);
    await fs.promises.writeFile(
      assFile,
      buildAss(lines, {
        font: FONT,
        style: o.captionStyle,
        captionY: captionYFor(layout, o.captionPlacement),
        censor: o.censor,
        hook: hookText ? { text: hookText, y: hookY, durationSec: 2.8 } : undefined,
        header: burnHeader ? { text: burnHeader, y: HEADER_Y, durationSec: dur } : undefined,
        watermark,
        progressBar: fx.progressBar ? { durationSec: dur } : undefined,
      }),
      'utf8'
    );
  }

  const outFile = path.join(a.outDir, `${base}.mp4`);
  const peakOffsetSec = Math.max(0, a.moment.peakSec - a.moment.startSec);
  log.info(`rendering ${path.basename(outFile)} (${dur.toFixed(1)}s)`);
  await renderClip({
    input: a.input,
    offsetSec: offset,
    durationSec: dur,
    peakOffsetSec,
    layout,
    assFile,
    output: outFile,
    fps: o.fps,
    encoder: o.encoder,
    effects: a.header === null ? { ...fx, headerLogo: undefined } : fx,
  });
  const srtFile = lines.length ? path.join(a.outDir, `${base}.srt`) : undefined;
  if (srtFile) await fs.promises.writeFile(srtFile, buildSrt(lines), 'utf8');

  const captionText = postCaption(title, a.channel, a.game, a.isTwitch);
  const txtFile = path.join(a.outDir, `${base}.txt`);
  await fs.promises.writeFile(txtFile, captionText, 'utf8');

  if (o.autoEnhance?.auto) {
    try {
      log.info('auto-enhancing (header / subtitles / sound effects / music)…');
      for (const n of await autoEnhanceClip(
        outFile,
        {
          whisperModel: o.whisperModel,
          language: o.language,
          captionStyle: o.captionStyle,
          captionWords: o.captionWords,
          captionY: captionYFor(layout, o.captionPlacement),
          censor: o.censor,
          ...o.autoEnhance,
        },
        layout.note,
        deferHeader ? headerText : undefined
      )) {
        log.info(n);
      }
    } catch (err) {
      log.warn(`auto-enhance failed: ${(err as Error).message.split('\n')[0]}`);
    }
  }

  const result: ClipResult = {
    rank,
    file: outFile,
    title,
    startSec: a.moment.startSec,
    endSec: a.moment.endSec,
    score: a.moment.score,
    reasons: a.moment.reasons,
    sourceLink: a.sourceLink,
    layout: layout.note,
  };
  return { result, outFile, srtFile, txtFile, captionText };
}

interface Prepared {
  moment: Moment;
  input: string;
  offsetSec: number;
  durationSec: number;
}

export async function runPipeline(input: string, o: PipelineOptions): Promise<ClipResult[]> {
  if (!(await commandWorks(FFMPEG, ['-version']))) throw new Error(`ffmpeg not runnable at ${FFMPEG}. Run npm install or set FFMPEG_PATH.`);
  const work = path.join(os.tmpdir(), 'clipsnipe', crypto.randomUUID().slice(0, 8));
  await fs.promises.mkdir(work, { recursive: true });

  try {
    log.step(`Resolving ${input}`);
    const src = await resolveSource(input, work, o);

    const channel = src.kind === 'vod' ? src.vod.login : src.channel;
    const game = src.kind === 'vod' ? src.vod.game : src.game;
    const outDir = outDirFor(o, src);
    await fs.promises.mkdir(outDir, { recursive: true });

    // ── 1. find moments ──────────────────────────────────────────────
    const judging = o.judge !== false && !o.dryRun && !(src.kind === 'file' && src.forced);
    const pool = Math.max(1, Math.round(o.judgePool ?? 4));
    const found = await findMoments(src, judging ? { ...o, count: o.count * pool, spreadCandidates: true } : o, work);
    const moments = found.moments;
    const videoPlaylist = found.videoPlaylist;

    if (moments.length === 0) {
      if (o.minScore > 0) {
        log.info(`No moments met --min-score ${o.minScore}; skipping render.`);
        await writeManifest(outDir, src, []);
        return [];
      }
      throw new Error('No standout moments found (flat chat and audio). Try a different VOD or range.');
    }
    log.step(`Picked ${moments.length} moments`);
    moments.forEach((m, i) =>
      log.info(`#${i + 1} ${hms(m.startSec)} (${Math.round(m.endSec - m.startSec)}s) score ${m.score} — ${m.reasons.join(', ') || 'loudness'}${m.viewerTitle ? ` — "${m.viewerTitle}"` : ''}`)
    );

    if (o.dryRun) {
      const results = moments.map((m, i) => toResult(m, i, src, channel, game, undefined, m.viewerTitle));
      await writeManifest(outDir, src, results);
      return results;
    }

    // ── 2. fetch video for each moment ───────────────────────────────
    log.step('Downloading video');
    const prepared: Prepared[] = [];
    for (const [i, m] of moments.entries()) {
      if (src.kind === 'vod' && videoPlaylist) {
        const f = path.join(work, `video-${i + 1}.ts`);
        const got = await downloadRange(videoPlaylist, m.startSec - 3, m.endSec + 3, f, { onProgress: progress(`clip ${i + 1}`) });
        const offset = m.startSec - got.fileStartSec;
        const avail = got.durationSec - offset;
        if (avail < o.minLen * 0.5) {
          log.warn(`clip ${i + 1}: only ${avail.toFixed(0)}s downloadable, skipping`);
          continue;
        }
        prepared.push({ moment: m, input: f, offsetSec: offset, durationSec: Math.min(m.endSec - m.startSec, avail) });
      } else if (src.kind === 'file') {
        prepared.push({ moment: m, input: src.path, offsetSec: m.startSec, durationSec: m.endSec - m.startSec });
      }
    }

    // ── 3. layout ────────────────────────────────────────────────────
    log.step('Choosing layout per clip');
    const needsPython = o.detectFacecam || o.subtitles === 'whisper' || judging;
    const caps = needsPython ? await localCapabilities() : { whisper: false, opencv: false };
    // judging reads the streamer's face, so it needs to know where the facecam is
    let layouts = await chooseLayouts(prepared, judging ? { ...o, detectFacecam: true } : o, game, caps.opencv, work);
    if (!judging) layouts.forEach((l, i) => log.info(`clip ${i + 1}: ${l.note}`));

    // ── 3b. judge: rate every candidate, keep only the best that are worth posting ──
    let verdicts: Array<Judged | undefined> = [];
    if (judging && prepared.length) {
      log.step(`Judging ${prepared.length} candidates (speech, face, chat)`);
      const judged = await judgeCandidates(
        prepared.map((p, i) => ({ ...p, layout: layouts[i] })),
        { vodId: src.kind === 'vod' ? src.vod.id : undefined, whisperModel: o.whisperModel, language: o.language, work }
      );
      const floor = o.ratingFloor ?? DEFAULT_RATING_FLOOR;
      const order = judged.map((j, i) => ({ j, i })).sort((a, b) => b.j.rating - a.j.rating);
      for (const { j, i } of order) {
        log.info(`${j.rating.toFixed(1).padStart(4)}/10  ${hms(prepared[i].moment.startSec)}  ${j.notes.join(', ')}`);
      }
      const keep = order.filter(({ j }) => j.rating >= floor).slice(0, o.count).sort((a, b) => a.i - b.i);
      if (!keep.length) {
        log.info(`No candidate rated ${floor}+ (best ${order[0]?.j.rating ?? 0}/10) — nothing worth rendering here.`);
        await writeManifest(outDir, src, []);
        return [];
      }
      log.info(`Keeping ${keep.length} of ${prepared.length} (rated ${floor}+)`);
      const kept = keep.map(({ i }) => i);
      prepared.splice(0, prepared.length, ...kept.map((i) => prepared[i]));
      layouts = kept.map((i) => layouts[i]);
      verdicts = keep.map(({ j }) => j);
      layouts.forEach((l, i) => log.info(`clip ${i + 1}: ${l.note}`));
    }

    // ── 4. captions + render ─────────────────────────────────────────
    const doWhisper = o.subtitles === 'whisper' && caps.whisper;
    if (o.subtitles === 'whisper' && !caps.whisper) log.warn('Whisper not installed → rendering without captions (npm run setup:python)');
    const sourceWords = src.kind === 'file' ? src.subtitleWords : undefined;
    if (o.encoder === 'auto') {
      const enc = await detectVideoEncoder();
      log.info(`video encoder: ${enc.codec}`);
    }

    const manifestFile = path.join(outDir, 'clips.json');
    const results: ClipResult[] = new Array(prepared.length);
    const pendingHooks: Array<{ rank: number; payload: Parameters<typeof runClipHooks>[1] }> = [];
    const maxWorkers = Math.max(1, Math.min(o.concurrency || 1, prepared.length));
    let cursor = 0;

    const worker = async () => {
      while (cursor < prepared.length) {
        const i = cursor++;
        const p = prepared[i];
        const rank = i + 1;
        const layout = layouts[i];
        log.step(`Clip ${rank}/${prepared.length}`);
        const { result, srtFile, txtFile, captionText } = await renderMomentClip({
          input: p.input,
          offsetSec: p.offsetSec,
          durationSec: p.durationSec,
          moment: p.moment,
          rank,
          layout,
          channel,
          game,
          isTwitch: src.kind === 'vod',
          outDir,
          work,
          o,
          doWhisper,
          inputWords: sourceWords,
          snapToSpeech: true,
          sourceTitle: src.kind === 'vod' ? src.vod.title : src.name,
          sourceLink: toResult(p.moment, i, src, channel, game, undefined).sourceLink,
        });
        const v = verdicts[i];
        results[i] = v
          ? {
              ...result,
              rating: v.rating,
              ratingNotes: v.notes,
              face: v.face ? { score: v.face.score, burst: v.face.burst, intensity: v.face.intensity, coverage: v.face.coverage, reasons: v.face.reasons } : result.face,
              chatReaction: v.chat ?? result.chatReaction,
              chatWeight: v.chatWeight ?? result.chatWeight,
              startleDb: v.startleDb,
              reasons: [...result.reasons, `rating ${v.rating}/10`],
            }
          : result;
        pendingHooks.push({
          rank,
          payload: {
            channel,
            game,
            outDir,
            manifestFile,
            clip: { ...result, srtFile, txtFile, captionText },
          },
        });
      }
    };

    await Promise.all(Array.from({ length: maxWorkers }, () => worker()));

    await writeManifest(outDir, src, results);

    if (hasHooks(o.hooks)) {
      log.step('Running delivery hooks');
      pendingHooks.sort((a, b) => a.rank - b.rank);
      for (const item of pendingHooks) await runClipHooks(o.hooks, item.payload);
      await runBatchHook(o.hooks, { channel, game, outDir, manifestFile, clipCount: results.length });
    }

    log.step(`Done → ${outDir}`);
    return results;
  } finally {
    if (!o.keepTemp) await fs.promises.rm(work, { recursive: true, force: true }).catch(() => undefined);
    else log.info(`temp files kept in ${work}`);
  }
}

/**
 * Deterministic layout selection first (manual --cam, per-channel preset, category rule);
 * falls back to optional OpenCV facecam detection only when `detectFacecam` is enabled.
 */
async function chooseLayouts(prepared: Prepared[], o: PipelineOptions, game: string, hasOpenCv: boolean, work: string): Promise<Layout[]> {
  const first = prepared[0];
  const probe = first ? await probeVideo(first.input) : { width: 1920, height: 1080 };
  const aspect = probe.width / probe.height;
  const same = (l: Layout) => prepared.map(() => l);

  const preset = defaultLayout(o, game, aspect);
  const fullCamCategory = o.layout === 'auto' && isFullCamGame(game, o.fullCamGames);
  if (o.cam || o.layout === 'full' || o.layout === 'blur-bg' || fullCamCategory || !o.detectFacecam) return same(preset);
  if (!hasOpenCv) {
    return same({
      mode: 'full',
      focusX: 0.5,
      source: 'default',
      note: 'OpenCV not installed → centre crop. Run `npm run setup:python` or set --cam x,y,w',
    });
  }

  const SAMPLES = [0.1, 0.3, 0.5, 0.7, 0.9];
  const frames: string[] = [];
  const owner: number[] = [];
  for (const [i, p] of prepared.entries()) {
    for (const f of SAMPLES) {
      const jpg = path.join(work, `frame-${i}-${f}.jpg`);
      try {
        await extractFrame(p.input, p.offsetSec + p.durationSec * f, jpg);
        frames.push(jpg);
        owner.push(i);
      } catch {
        // skip unreadable frame
      }
    }
  }
  const faces = await detectFaces(frames).catch(() => [] as number[][][]);
  return prepared.map((_, i) => {
    const mine = faces.filter((_, j) => owner[j] === i);
    const layout = decideLayout(mine, aspect);
    if (o.layout === 'split' && layout.mode !== 'split') {
      return { ...layout, mode: 'split' as const, cam: layout.cam ?? camBoxAroundFace(0.12, 0.8, 0.06, aspect), note: `${layout.note}; forced split (--layout split)` };
    }
    return layout;
  });
}

export function shorten(s: string, max: number): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
}

export function pickTitle(m: Moment, words: Word[], channel: string, game: string, rank: number): string {
  if (m.viewerTitle && m.viewerTitle.trim().length > 3) return maskSlurs(shorten(m.viewerTitle, 80));
  // loudest-ish spoken line: the longest sentence among the first few, as a plain-text fallback
  const text = words.map((w) => w.w).join(' ').trim();
  const sentence = text.split(/(?<=[.!?])\s+/).find((s) => s.split(' ').length >= 3);
  if (sentence) return maskSlurs(shorten(sentence.replace(/^[^a-z0-9]+/i, ''), 70));
  return `${channel}${game ? ` ${game}` : ''} highlight ${rank}`;
}

export function postCaption(title: string, channel: string, game: string, isTwitch: boolean): string {
  const tag = (s: string) => `#${s.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
  const tags = [...new Set([tag(channel), game ? tag(game) : '', isTwitch ? '#twitch' : '', '#clips', '#fyp'].filter((t) => t.length > 1))];
  title = maskSlurs(title);
  return `${title}\n\n${isTwitch ? `🎥 twitch.tv/${channel}\n` : ''}${tags.join(' ')}\n`;
}

function toResult(m: Moment, i: number, src: Source, channel: string, game: string, file: string | undefined, title?: string): ClipResult {
  return {
    rank: i + 1,
    file,
    title: title || `${channel}${game ? ` ${game}` : ''} highlight ${i + 1}`,
    startSec: m.startSec,
    endSec: m.endSec,
    score: m.score,
    reasons: m.reasons,
    sourceLink: src.kind === 'vod' ? `https://www.twitch.tv/videos/${src.vod.id}?t=${hms(m.startSec)}` : undefined,
  };
}

/**
 * Writes clips.json, keeping earlier clips from the same folder whose MP4 still exists
 * (re-running a VOD or rendering more clips from the editor must not hide older renders).
 */
export async function writeManifest(outDir: string, src: Source, results: ClipResult[]) {
  const manifestPath = path.join(outDir, 'clips.json');
  const now = new Date().toISOString();
  const fresh = results.filter(Boolean).map((r) => ({ ...r, file: r.file ? path.basename(r.file) : undefined, renderedAt: now }));
  const freshFiles = new Set(fresh.map((c) => c.file).filter(Boolean));
  let kept: Array<ClipResult & { renderedAt?: string }> = [];
  try {
    const prev = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as { clips?: Array<ClipResult & { renderedAt?: string }> };
    kept = (prev.clips ?? []).filter((c) => c.file && !freshFiles.has(c.file) && fs.existsSync(path.join(outDir, c.file)));
  } catch {
    // no previous manifest
  }
  const manifest = {
    createdAt: now,
    source: src.kind === 'vod' ? { type: 'twitch-vod', ...src.vod } : { type: 'file', path: src.path },
    clips: [...fresh, ...kept],
  };
  await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
}
