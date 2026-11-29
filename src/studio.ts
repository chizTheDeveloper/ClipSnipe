/**
 * Clip Studio projects: analyze a source once, review candidate moments with real video previews,
 * trim / reframe / retitle each one, then render only the clips you keep.
 *
 * A project lives in <tmp>/clipsnipe/studio/<id>/ (state.json + low-res preview proxies + thumbnails)
 * so it survives a server restart. Final renders go to the normal clips/ output folder.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { FFMPEG, FFPROBE, log, probeVideo, run } from './proc.ts';
import { type Box, type Layout, clamp, withSplitRatio } from './layout.ts';
import { type CaptionStyle, autoHeader } from './captions.ts';
import type { Word } from './local-ml.ts';
import { localCapabilities } from './local-ml.ts';
import type { EffectsConfig } from './render.ts';
import { detectVideoEncoder } from './render.ts';
import { downloadRange, fetchMediaPlaylist, type MediaPlaylist } from './hls.ts';
import { getVodPlaylists } from './twitch.ts';
import type { Moment } from './scoring.ts';
import { hasHooks, runBatchHook, runClipHooks } from './hooks.ts';
import {
  type ClipResult,
  type PipelineOptions,
  type Source,
  type SubtitleMode,
  cleanInput,
  defaultLayout,
  findMoments,
  hms,
  outDirFor,
  renderMomentClip,
  resolveSource,
  shorten,
  slugify,
  writeManifest,
} from './pipeline.ts';

const STUDIO_ROOT = path.join(os.tmpdir(), 'clipsnipe', 'studio');
const KEEP_PROJECTS = 12;
const WINDOW_PAD_SEC = 20;
const BROWSER_SAFE = /\.(mp4|m4v|webm|mov)$/i;

export type LayoutMode = 'split' | 'full' | 'blur-bg';

export interface ClipEdit {
  /** source seconds */
  inSec: number;
  outSec: number;
  /** '' = automatic title at render time */
  title: string;
  /** '' = no hook banner */
  hook: string;
  /** big title pinned at the top for the whole clip, e.g. "GTA 6"; '' = none (missing on older projects = automatic) */
  header?: string;
  mode: LayoutMode;
  /** split: normalized facecam region */
  cam: Box;
  /** full: centre of the 9:16 crop. split: centre of the gameplay pane. 0..1 */
  focusX: number;
  /** included in "Render selected" */
  selected: boolean;
}

export interface StudioStyle {
  captionStyle: CaptionStyle;
  subtitles: SubtitleMode;
  effects: EffectsConfig;
  /** from the clip style preset (read-only in the editor): split cam pane height and caption placement */
  camPaneH?: number;
  captionPlacement?: 'auto' | 'seam';
}

/** Preview geometry for the editor from the options' style preset. */
function presetGeometry(o: PipelineOptions): Pick<StudioStyle, 'camPaneH' | 'captionPlacement'> {
  const split = withSplitRatio({ mode: 'split', cam: { x: 0, y: 0, w: 1, h: 1 }, focusX: 0.5, source: 'default', note: '' }, o.splitRatio);
  return { camPaneH: split.camPaneH, captionPlacement: o.captionPlacement };
}

export interface Candidate {
  id: string;
  rank: number;
  /** what the detector suggested (source seconds) */
  suggested: { startSec: number; endSec: number; peakSec: number };
  score: number;
  reasons: string[];
  viewerTitle?: string;
  manual?: boolean;
  /** source-time range the preview proxy covers */
  window: { startSec: number; endSec: number };
  proxy: { status: 'pending' | 'ready' | 'error'; file?: string; fileStartSec: number; error?: string };
  thumb?: string;
  edit: ClipEdit;
  rendered?: { file: string; folderUrl: string; videoUrl: string; at: string };
  renderError?: string;
}

export interface Project {
  id: string;
  input: string;
  createdAt: string;
  status: 'analyzing' | 'preparing' | 'ready' | 'error';
  error?: string;
  source: {
    kind: 'vod' | 'file';
    title: string;
    channel: string;
    game: string;
    durationSec: number;
    vodId?: string;
    link?: string;
  };
  candidates: Candidate[];
  style: StudioStyle;
}

interface ProjectState {
  project: Project;
  src?: Source;
  o: PipelineOptions;
  heat?: { startSec: number; values: number[] };
  /** local browser-playable source used directly as the preview */
  directSource?: boolean;
}

const projects = new Map<string, ProjectState>();

const dirOf = (id: string) => path.join(STUDIO_ROOT, id);

function save(st: ProjectState) {
  try {
    fs.mkdirSync(dirOf(st.project.id), { recursive: true });
    fs.writeFileSync(path.join(dirOf(st.project.id), 'state.json'), JSON.stringify(st));
  } catch (err) {
    log.warn(`could not save project ${st.project.id}: ${(err as Error).message}`);
  }
}

/** Reload projects saved by a previous server run. */
export function loadProjects() {
  if (!fs.existsSync(STUDIO_ROOT)) return;
  for (const id of fs.readdirSync(STUDIO_ROOT)) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(dirOf(id), 'state.json'), 'utf8')) as ProjectState;
      // anything that was mid-flight when the server stopped is no longer running
      if (st.project.status === 'analyzing' || st.project.status === 'preparing') {
        st.project.status = st.project.candidates.length ? 'ready' : 'error';
        if (!st.project.candidates.length) st.project.error = 'Server restarted during analysis.';
      }
      for (const c of st.project.candidates) if (c.proxy.status === 'pending') c.proxy = { ...c.proxy, status: 'error', error: 'interrupted' };
      projects.set(id, st);
    } catch {
      // not a project folder
    }
  }
}

function pruneProjects() {
  const all = [...projects.values()].sort((a, b) => Date.parse(b.project.createdAt) - Date.parse(a.project.createdAt));
  for (const st of all.slice(KEEP_PROJECTS)) deleteProject(st.project.id);
}

export function deleteProject(id: string): boolean {
  const had = projects.delete(id);
  fs.rmSync(dirOf(id), { recursive: true, force: true });
  return had;
}

export function listProjects() {
  return [...projects.values()]
    .map(({ project: p }) => ({
      id: p.id,
      title: p.source.title || p.input,
      channel: p.source.channel,
      game: p.source.game,
      status: p.status,
      createdAt: p.createdAt,
      candidates: p.candidates.length,
      rendered: p.candidates.filter((c) => c.rendered).length,
    }))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** Project as sent to the browser: adds URLs, the heat graph and subtitle words for each candidate window. */
export function publicProject(id: string) {
  const st = projects.get(id);
  if (!st) return null;
  const p = st.project;
  const words = st.src?.kind === 'file' ? st.src.subtitleWords : undefined;
  return {
    ...p,
    candidates: p.candidates.map((c) => ({
      ...c,
      proxyUrl: st.directSource
        ? c.proxy.status === 'ready'
          ? `/studio/${p.id}/source`
          : undefined
        : c.proxy.file
          ? `/studio/${p.id}/${encodeURIComponent(c.proxy.file)}`
          : undefined,
      thumbUrl: c.thumb ? `/studio/${p.id}/${encodeURIComponent(c.thumb)}` : undefined,
      heat: heatFor(st, c.window),
      words: words?.filter((w) => w.e > c.window.startSec && w.s < c.window.endSec),
    })),
  };
}

export function getProjectState(id: string) {
  return projects.get(id);
}

/** Resolves a /studio/<id>/<file> request to a file on disk (or null). */
export function studioFile(id: string, name: string): string | null {
  const st = projects.get(id);
  if (!st) return null;
  if (name === 'source') return st.directSource && st.src?.kind === 'file' ? st.src.path : null;
  const root = path.resolve(dirOf(id));
  const target = path.resolve(root, name);
  if (!target.startsWith(root + path.sep)) return null;
  return fs.existsSync(target) ? target : null;
}

function heatFor(st: ProjectState, win: { startSec: number; endSec: number }): number[] | undefined {
  const h = st.heat;
  if (!h) return undefined;
  const out: number[] = [];
  for (let t = Math.floor(win.startSec); t < Math.ceil(win.endSec); t++) {
    const v = h.values[t - Math.floor(h.startSec)];
    out.push(Number.isFinite(v) ? Number(v.toFixed(3)) : 0);
  }
  return out.some((v) => v > 0) ? out : undefined;
}

function sourceInfo(src: Source, durationSec: number): Project['source'] {
  if (src.kind === 'vod') {
    return {
      kind: 'vod',
      title: src.vod.title,
      channel: src.vod.login,
      game: src.vod.game,
      durationSec: src.vod.lengthSec,
      vodId: src.vod.id,
      link: `https://www.twitch.tv/videos/${src.vod.id}`,
    };
  }
  return { kind: 'file', title: src.name, channel: src.channel, game: src.game, durationSec };
}

function makeCandidate(st: ProjectState, m: Moment, rank: number, aspect: number, manual = false): Candidate {
  const dur = st.project.source.durationSec || m.endSec + WINDOW_PAD_SEC;
  const base = defaultLayout(st.o, st.project.source.game, aspect);
  const cam = base.cam ?? defaultLayout({ ...st.o, layout: 'split', cam: undefined }, '', aspect).cam!;
  const hook = st.o.hook && m.viewerTitle ? shorten(m.viewerTitle, 48) : '';
  return {
    id: crypto.randomUUID().slice(0, 8),
    rank,
    suggested: { startSec: m.startSec, endSec: m.endSec, peakSec: m.peakSec },
    score: m.score,
    reasons: m.reasons,
    viewerTitle: m.viewerTitle,
    manual,
    window: { startSec: Math.max(0, m.startSec - WINDOW_PAD_SEC), endSec: Math.min(dur, m.endSec + WINDOW_PAD_SEC) },
    proxy: { status: 'pending', fileStartSec: 0 },
    edit: {
      inSec: m.startSec,
      outSec: m.endSec,
      title: m.viewerTitle ? shorten(m.viewerTitle, 80) : '',
      hook,
      header: st.o.header
        ? autoHeader(st.project.source.game, st.project.source.title, {
            viewerTitle: m.viewerTitle,
            reasons: m.reasons,
            channel: st.project.source.channel,
          }) ?? ''
        : '',
      mode: base.mode,
      cam,
      focusX: base.focusX,
      selected: true,
    },
  };
}

async function videoCodec(file: string): Promise<string> {
  try {
    const { stdout } = await run(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { timeoutMs: 20000 });
    return stdout.trim().toLowerCase();
  } catch {
    return '';
  }
}

async function makeThumb(input: string, atSec: number, out: string) {
  await run(FFMPEG, ['-y', '-v', 'error', '-ss', Math.max(0, atSec).toFixed(2), '-i', input, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', out], {
    timeoutMs: 60000,
  });
}

let proxyPlaylistCache: { vodId: string; at: number; pl: MediaPlaylist } | null = null;

async function lowResPlaylist(vodId: string): Promise<MediaPlaylist> {
  if (proxyPlaylistCache?.vodId === vodId && Date.now() - proxyPlaylistCache.at < 20 * 60_000) return proxyPlaylistCache.pl;
  const { videos } = await getVodPlaylists(vodId);
  const byHeight = [...videos].sort((a, b) => a.height - b.height);
  const v = byHeight.find((x) => x.height >= 360 && x.height <= 540) || byHeight.find((x) => x.height >= 360) || byHeight[byHeight.length - 1];
  if (!v) throw new Error('VOD has no video variants.');
  const pl = await fetchMediaPlaylist(v.url);
  proxyPlaylistCache = { vodId, at: Date.now(), pl };
  return pl;
}

/** Builds the low-res preview video (and thumbnail) for one candidate window. */
async function buildProxy(st: ProjectState, c: Candidate) {
  const dir = dirOf(st.project.id);
  const src = st.src!;
  // keep serving the old preview file while the new one is built
  c.proxy = { ...c.proxy, status: 'pending', error: undefined };
  save(st);
  try {
    const name = `proxy-${c.id}-${Date.now().toString(36)}.mp4`;
    const out = path.join(dir, name);
    let previewInput = out;
    let fileStart = c.window.startSec;
    if (st.directSource && src.kind === 'file') {
      previewInput = src.path;
      fileStart = 0;
      c.proxy = { status: 'ready', fileStartSec: 0 };
    } else if (src.kind === 'vod') {
      const pl = await lowResPlaylist(src.vod.id);
      const raw = path.join(dir, `raw-${c.id}.ts`);
      const got = await downloadRange(pl, c.window.startSec, c.window.endSec, raw, { workers: 8 });
      await run(FFMPEG, ['-y', '-v', 'error', '-i', raw, '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', out], { timeoutMs: 120000 });
      await fs.promises.unlink(raw).catch(() => undefined);
      fileStart = got.fileStartSec;
      c.window = { startSec: got.fileStartSec, endSec: got.fileStartSec + got.durationSec };
    } else {
      const len = c.window.endSec - c.window.startSec;
      await run(
        FFMPEG,
        [
          '-y', '-v', 'error',
          '-ss', c.window.startSec.toFixed(3), '-t', len.toFixed(3), '-i', src.path,
          '-vf', 'scale=-2:480', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-g', '30',
          '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', out,
        ],
        { timeoutMs: 10 * 60_000 }
      );
    }
    const thumb = `thumb-${c.id}.jpg`;
    const peak = clamp(c.suggested.peakSec, c.window.startSec, c.window.endSec);
    await makeThumb(previewInput, peak - fileStart, path.join(dir, thumb)).catch(() => undefined);
    c.thumb = fs.existsSync(path.join(dir, thumb)) ? thumb : undefined;
    if (!(st.directSource && src.kind === 'file')) {
      for (const f of await fs.promises.readdir(dir)) {
        if (f.startsWith(`proxy-${c.id}-`) && f !== name) await fs.promises.unlink(path.join(dir, f)).catch(() => undefined);
      }
    }
    c.proxy = { status: 'ready', file: st.directSource ? undefined : name, fileStartSec: fileStart };
  } catch (err) {
    c.proxy = { ...c.proxy, status: 'error', error: (err as Error).message.split('\n')[0] };
    log.warn(`preview for #${c.rank} failed: ${c.proxy.error}`);
  }
  save(st);
}

async function buildProxies(st: ProjectState, list: Candidate[]) {
  let cursor = 0;
  const worker = async () => {
    while (cursor < list.length) {
      const c = list[cursor++];
      log.info(`preparing preview #${c.rank} (${hms(c.window.startSec)}–${hms(c.window.endSec)})`);
      await buildProxy(st, c);
    }
  };
  await Promise.all([worker(), worker()]);
}

export interface CreateProjectInput {
  source: string;
  options: PipelineOptions;
  /** re-merge options once the channel is known (applies saved per-channel presets to VOD URLs) */
  optionsForChannel?: (login: string) => PipelineOptions;
  /** skip detection and open these exact ranges (re-edit from the library) */
  moments?: Array<{ startSec: number; endSec: number; title?: string }>;
}

/** Creates the project immediately and returns it, plus the long-running analysis task to put on the job queue. */
export function createProject(input: CreateProjectInput): { project: Project; task: () => Promise<number> } {
  const id = crypto.randomUUID().slice(0, 8);
  const source = cleanInput(input.source);
  const project: Project = {
    id,
    input: source,
    createdAt: new Date().toISOString(),
    status: 'analyzing',
    source: { kind: 'file', title: source, channel: '', game: '', durationSec: 0 },
    candidates: [],
    style: {
      captionStyle: input.options.captionStyle,
      subtitles: input.options.subtitles,
      effects: input.options.effects ?? { fade: true, vibrance: true, progressBar: true },
      ...presetGeometry(input.options),
    },
  };
  const st: ProjectState = { project, o: input.options };
  projects.set(id, st);
  fs.mkdirSync(dirOf(id), { recursive: true });
  save(st);
  pruneProjects();

  const task = async () => {
    try {
      log.step(`Resolving ${source}`);
      const src = await resolveSource(source, dirOf(id), st.o);
      st.src = src;
      if (src.kind === 'vod' && input.optionsForChannel) {
        st.o = input.optionsForChannel(src.vod.login);
        project.style = { captionStyle: st.o.captionStyle, subtitles: st.o.subtitles, effects: st.o.effects ?? project.style.effects, ...presetGeometry(st.o) };
      }
      let durationSec = 0;
      let aspect = 16 / 9;
      if (src.kind === 'file') {
        const probe = await probeVideo(src.path);
        durationSec = probe.durationSec;
        aspect = probe.width / Math.max(1, probe.height);
        st.directSource = BROWSER_SAFE.test(src.path) && ['h264', 'vp8', 'vp9', 'av1'].includes(await videoCodec(src.path));
      }
      project.source = sourceInfo(src, durationSec);
      save(st);

      let moments: Moment[];
      if (input.moments?.length) {
        moments = input.moments.map((m) => ({
          startSec: m.startSec,
          endSec: m.endSec,
          peakSec: (m.startSec + m.endSec) / 2,
          score: 0,
          reasons: ['re-opened from library'],
          viewerTitle: m.title,
        }));
      } else {
        const found = await findMoments(src, st.o, dirOf(id));
        moments = found.moments;
        st.heat = found.heat;
      }
      if (!moments.length) throw new Error('No standout moments found (flat chat and audio). Add a moment by timestamp instead.');
      log.step(`Found ${moments.length} candidate moments`);
      project.candidates = moments.map((m, i) => makeCandidate(st, m, i + 1, aspect));
      if (input.moments?.length) project.candidates.forEach((c, i) => (c.edit.title = input.moments![i].title || c.edit.title));
      project.status = 'preparing';
      save(st);

      log.step('Preparing previews');
      await buildProxies(st, project.candidates);
      project.status = 'ready';
      save(st);
      log.step('Ready to edit');
      return 0;
    } catch (err) {
      project.status = 'error';
      project.error = (err as Error).message;
      save(st);
      throw err;
    }
  };
  return { project, task };
}

function requireProject(id: string): ProjectState {
  const st = projects.get(id);
  if (!st) throw new Error('Project not found (it may have been cleaned up).');
  return st;
}

function requireCandidate(st: ProjectState, cid: string): Candidate {
  const c = st.project.candidates.find((x) => x.id === cid);
  if (!c) throw new Error('Clip not found in project.');
  return c;
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

export function updateCandidate(id: string, cid: string, patch: Partial<ClipEdit>) {
  const st = requireProject(id);
  const c = requireCandidate(st, cid);
  const e = c.edit;
  const maxT = st.project.source.durationSec || Infinity;
  const inSec = clamp(num(patch.inSec, e.inSec), 0, maxT);
  const outSec = clamp(num(patch.outSec, e.outSec), inSec + 1, maxT);
  const cam = patch.cam
    ? {
        x: clamp(num(patch.cam.x, e.cam.x), 0, 0.98),
        y: clamp(num(patch.cam.y, e.cam.y), 0, 0.98),
        w: clamp(num(patch.cam.w, e.cam.w), 0.02, 1),
        h: clamp(num(patch.cam.h, e.cam.h), 0.02, 1),
      }
    : e.cam;
  c.edit = {
    inSec,
    outSec,
    title: typeof patch.title === 'string' ? patch.title.slice(0, 140) : e.title,
    hook: typeof patch.hook === 'string' ? patch.hook.slice(0, 80) : e.hook,
    header: typeof patch.header === 'string' ? patch.header.slice(0, 56) : e.header,
    mode: patch.mode && ['split', 'full', 'blur-bg'].includes(patch.mode) ? patch.mode : e.mode,
    cam,
    focusX: clamp(num(patch.focusX, e.focusX), 0, 1),
    selected: typeof patch.selected === 'boolean' ? patch.selected : e.selected,
  };
  save(st);
  return c;
}

export function updateStyle(id: string, patch: Partial<StudioStyle>) {
  const st = requireProject(id);
  const s = st.project.style;
  st.project.style = {
    ...s,
    captionStyle: patch.captionStyle ?? s.captionStyle,
    subtitles: patch.subtitles ?? s.subtitles,
    effects: patch.effects ? { ...patch.effects } : s.effects,
  };
  save(st);
  return st.project.style;
}

/** Applies one clip's framing (layout, cam box, focus) to every clip in the project. */
export function applyFramingToAll(id: string, cid: string) {
  const st = requireProject(id);
  const from = requireCandidate(st, cid).edit;
  for (const c of st.project.candidates) c.edit = { ...c.edit, mode: from.mode, cam: { ...from.cam }, focusX: from.focusX };
  save(st);
}

export function removeCandidate(id: string, cid: string) {
  const st = requireProject(id);
  const c = requireCandidate(st, cid);
  st.project.candidates = st.project.candidates.filter((x) => x.id !== cid);
  if (c.proxy.file) fs.rmSync(path.join(dirOf(id), c.proxy.file), { force: true });
  save(st);
}

/** Adds a clip at a timestamp the person picked, then builds its preview in the background. */
export function addCandidate(id: string, atSec: number, lenSec: number): Candidate {
  const st = requireProject(id);
  if (!st.src) throw new Error('Project is still resolving its source.');
  const dur = st.project.source.durationSec || Infinity;
  const startSec = clamp(atSec, 0, Math.max(0, dur - 2));
  const endSec = Math.min(dur, startSec + clamp(lenSec, 3, 180));
  const nextRank = Math.max(0, ...st.project.candidates.map((c) => c.rank)) + 1;
  const sample = st.project.candidates[0]?.edit;
  const c = makeCandidate(st, { startSec, endSec, peakSec: (startSec + endSec) / 2, score: 0, reasons: ['added manually'] }, nextRank, 16 / 9, true);
  if (sample) c.edit = { ...c.edit, mode: sample.mode, cam: { ...sample.cam }, focusX: sample.focusX };
  st.project.candidates.push(c);
  save(st);
  void buildProxy(st, c);
  return c;
}

/** Widens a clip's preview window so it can be trimmed beyond the original suggestion. */
export function extendCandidate(id: string, cid: string, beforeSec: number, afterSec: number): Candidate {
  const st = requireProject(id);
  const c = requireCandidate(st, cid);
  const dur = st.project.source.durationSec || Infinity;
  c.window = {
    startSec: Math.max(0, c.window.startSec - clamp(beforeSec, 0, 300)),
    endSec: Math.min(dur, c.window.endSec + clamp(afterSec, 0, 300)),
  };
  if (st.directSource) {
    save(st);
    return c;
  }
  void buildProxy(st, c);
  return c;
}

function layoutFromEdit(e: ClipEdit): Layout {
  const note =
    e.mode === 'split'
      ? `editor: split, cam at (${Math.round(e.cam.x * 100)}%, ${Math.round(e.cam.y * 100)}%)`
      : e.mode === 'full'
        ? `editor: full crop at ${Math.round(e.focusX * 100)}%`
        : 'editor: full frame over blurred background';
  return { mode: e.mode, cam: e.mode === 'split' ? e.cam : undefined, focusX: e.focusX, source: 'manual', note };
}

/** Renders the chosen clips at full quality with their edits. Returns the number rendered. */
export async function renderProject(id: string, ids?: string[]): Promise<number> {
  const st = requireProject(id);
  const src = st.src;
  if (!src) throw new Error('Project source is not resolved yet.');
  const p = st.project;
  const list = p.candidates.filter((c) => (ids?.length ? ids.includes(c.id) : c.edit.selected));
  if (!list.length) throw new Error('No clips selected to render.');

  const o: PipelineOptions = { ...st.o, captionStyle: p.style.captionStyle, subtitles: p.style.subtitles, effects: p.style.effects };
  const outDir = outDirFor(o, src);
  await fs.promises.mkdir(outDir, { recursive: true });
  const work = path.join(dirOf(id), `render-${crypto.randomUUID().slice(0, 6)}`);
  await fs.promises.mkdir(work, { recursive: true });

  const channel = p.source.channel;
  const game = p.source.game;
  const caps = o.subtitles === 'whisper' ? await localCapabilities() : { whisper: false, opencv: false };
  const doWhisper = o.subtitles === 'whisper' && caps.whisper;
  if (o.subtitles === 'whisper' && !caps.whisper) log.warn('Whisper not installed → rendering without captions (npm run setup:python)');
  if (o.encoder === 'auto') log.info(`video encoder: ${(await detectVideoEncoder()).codec}`);

  let videoPl: MediaPlaylist | null = null;
  if (src.kind === 'vod') {
    const { videos } = await getVodPlaylists(src.vod.id);
    const v = videos.find((x) => x.height > 0 && x.height <= 1080) || videos[0];
    if (!v) throw new Error('VOD has no video variants.');
    log.info(`render quality: ${v.height || '?'}p`);
    videoPl = await fetchMediaPlaylist(v.url);
  }

  const results: ClipResult[] = [];
  const hookPayloads: Array<Parameters<typeof runClipHooks>[1]> = [];
  const folderUrl = `${encodeURIComponent(path.basename(path.dirname(outDir)))}/${encodeURIComponent(path.basename(outDir))}`;
  try {
    for (const [n, c] of list.entries()) {
      const e = c.edit;
      log.step(`Rendering ${n + 1}/${list.length}: #${c.rank} ${e.title || '(auto title)'}`);
      c.renderError = undefined;
      try {
        let input: string;
        let offsetSec: number;
        let durationSec = e.outSec - e.inSec;
        if (src.kind === 'vod' && videoPl) {
          input = path.join(work, `video-${c.id}.ts`);
          const got = await downloadRange(videoPl, e.inSec - 3, e.outSec + 3, input);
          offsetSec = e.inSec - got.fileStartSec;
          durationSec = Math.min(durationSec, got.durationSec - offsetSec);
          if (durationSec < 1) throw new Error('that part of the VOD could not be downloaded');
        } else if (src.kind === 'file') {
          input = src.path;
          offsetSec = e.inSec;
        } else {
          throw new Error('unsupported source');
        }
        const moment: Moment = {
          startSec: e.inSec,
          endSec: e.inSec + durationSec,
          peakSec: clamp(c.suggested.peakSec, e.inSec, e.inSec + durationSec),
          score: c.score,
          reasons: c.reasons,
          viewerTitle: c.viewerTitle,
        };
        const rendered = await renderMomentClip({
          input,
          offsetSec,
          durationSec,
          moment,
          rank: c.rank,
          layout: layoutFromEdit(e),
          channel,
          game,
          isTwitch: src.kind === 'vod',
          outDir,
          work,
          o,
          doWhisper,
          inputWords: src.kind === 'file' ? src.subtitleWords : undefined,
          snapToSpeech: false,
          baseName: `${slugify(e.title || `${channel} clip ${c.rank}`, 44)}-${hms(e.inSec)}`,
          title: e.title || undefined,
          hook: e.hook.trim() ? e.hook : null,
          header: e.header === undefined ? undefined : e.header.trim() ? e.header : null,
          sourceTitle: p.source.title,
          sourceLink: src.kind === 'vod' ? `https://www.twitch.tv/videos/${src.vod.id}?t=${hms(e.inSec)}` : undefined,
        });
        results.push(rendered.result);
        const file = path.basename(rendered.outFile);
        c.rendered = { file, folderUrl, videoUrl: `/media/${folderUrl}/${encodeURIComponent(file)}`, at: new Date().toISOString() };
        hookPayloads.push({
          channel,
          game,
          outDir,
          manifestFile: path.join(outDir, 'clips.json'),
          clip: { ...rendered.result, srtFile: rendered.srtFile, txtFile: rendered.txtFile, captionText: rendered.captionText },
        });
        if (src.kind === 'vod') await fs.promises.unlink(input).catch(() => undefined);
      } catch (err) {
        c.renderError = (err as Error).message.split('\n')[0];
        log.warn(`#${c.rank} failed: ${c.renderError}`);
      }
      save(st);
    }
    if (results.length) await writeManifest(outDir, src, results);
    if (results.length && hasHooks(o.hooks)) {
      log.step('Running delivery hooks');
      for (const payload of hookPayloads) await runClipHooks(o.hooks, payload);
      await runBatchHook(o.hooks, { channel, game, outDir, manifestFile: path.join(outDir, 'clips.json'), clipCount: results.length });
    }
    log.step(`Done → ${results.length}/${list.length} clip(s) in ${outDir}`);
    if (!results.length) throw new Error('No clips rendered — see the log above.');
    return results.length;
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type { Word };
