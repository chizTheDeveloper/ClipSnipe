/**
 * Zero-dependency local web dashboard for ClipSnipe.
 * Run with: npm run app   (default http://localhost:3000)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_OPTIONS, type PipelineOptions, type SubtitleMode, runPipeline } from './pipeline.ts';
import { FFMPEG, addLogListener, commandWorks, log, probeVideo, run } from './proc.ts';
import { type CaptionStyle } from './captions.ts';
import { type EffectsConfig, detectVideoEncoder } from './render.ts';
import { LiveSession } from './live.ts';
import {
  type ClipEdit,
  type StudioStyle,
  addCandidate,
  applyFramingToAll,
  createProject,
  deleteProject,
  extendCandidate,
  getProjectState,
  listProjects,
  loadProjects,
  publicProject,
  removeCandidate,
  renderProject,
  studioFile,
  updateCandidate,
  updateStyle,
} from './studio.ts';
import { getChannelClips, getClipDownload, getRecentVods, parseTwitchInput } from './twitch.ts';
import { DEFAULT_MIN_RATING, autoDeleteLibrary, rateSavedClip } from './rating.ts';
import { labelKey, readLabels, recordFeedback, setLabel } from './labels.ts';
import { cleanPost, connectUrl, disconnect as disconnectYouTube, finishConnect, postVideo, youtubeClientPath, youtubeStatus } from './youtube.ts';
import { DesktopHandoff, authEnabled, clearSessionCookieHeader, cookieFrom, createSession, firebaseConfig, firebaseConfigPath, isPublicRoute, readSession, sessionCookieHeader, verifyIdToken } from './auth.ts';
import {
  type AssetKind,
  type EnhanceSpec,
  applyEnhance,
  assetFileForUrl,
  autoSpec,
  suggestHeader,
  suggestClipHeaderIdeas,
  detectBakedHeader,
  editSource,
  listAssets,
  readEnhanceState,
  removeEnhanceFiles,
  revertClip,
  saveEnhanceDraft,
  saveUploadedAsset,
  transcribeClip,
  whisperAvailable,
} from './enhance.ts';
import {
  type ClipSnipeConfig,
  DEFAULT_CONFIG_FILE,
  findChannelConfig,
  findChannelPreset,
  isVodReady,
  loadConfig,
  matchesGameFilter,
  mergePipelineOptions,
  normalizeChannels,
  pruneOldClips,
} from './config.ts';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_HTML = fileURLToPath(new URL('../public/index.html', import.meta.url));

interface Job {
  id: string;
  label: string;
  source: string;
  projectId?: string;
  status: 'running' | 'done' | 'error';
  startedAt: string;
  finishedAt?: string;
  clipCount?: number;
  error?: string;
  logs: string[];
}

const jobs: Job[] = [];
let activeJob: Job | null = null;
let watchTimer: NodeJS.Timeout | null = null;
let watchBusy = false;
let watchNextRunAt: string | null = null;
const MAX_LIVE_STREAMS = 5;
const liveSessions = new Map<string, LiveSession>();
function getActiveLiveSessions(): LiveSession[] {
  for (const [k, s] of liveSessions) {
    if (!s.getStatus().active) liveSessions.delete(k);
  }
  return [...liveSessions.values()];
}

addLogListener((level, msg) => {
  if (!activeJob) return;
  const prefix = level === 'step' ? '▸ ' : level === 'warn' ? '! ' : '  ';
  activeJob.logs.push(`${prefix}${msg}`);
  if (activeJob.logs.length > 300) activeJob.logs.shift();
});

function getConfigState(): { config: ClipSnipeConfig; outDir: string; configPath: string } {
  const { config, filePath } = loadConfig();
  const outDir = path.resolve(config.defaults?.outDir || DEFAULT_OPTIONS.outDir);
  return { config, outDir, configPath: filePath || path.resolve(DEFAULT_CONFIG_FILE) };
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(payload);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    size += buf.length;
    if (size > 1_000_000) throw new Error('Request body too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return (text ? JSON.parse(text) : {}) as T;
}

function safeResolveUnder(root: string, ...parts: string[]): string | null {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...parts);
  if (target === resolvedRoot || !target.startsWith(resolvedRoot + path.sep)) return null;
  return target;
}

interface LibraryClip {
  rank: number;
  title: string;
  file?: string;
  videoUrl?: string;
  srtUrl?: string;
  thumbUrl?: string;
  captionText?: string;
  startSec: number;
  endSec: number;
  score: number;
  reasons: string[];
  sourceLink?: string;
  layout?: string;
  renderedAt?: string;
  sizeBytes?: number;
  /** 0–10 viral rating (same as npm run prune) */
  rating?: number;
  ratingNotes?: string[];
  /** kept as one of its hour's best moments despite rating under the bar */
  candidate?: boolean;
  /** your own 0–10 rating (labels.json), used to check and tune the automatic one */
  myRating?: number | null;
}

interface LibraryBatch {
  channel: string;
  folder: string;
  createdAt: string;
  sourceTitle: string;
  sourceType: string;
  game: string;
  /** source string the editor can re-open (Twitch VOD URL or local file), if still available */
  reopenSource?: string;
  clips: LibraryClip[];
}

const mediaUrl = (...parts: string[]) => `/media/${parts.map(encodeURIComponent).join('/')}`;

async function listBatches(outDir: string): Promise<LibraryBatch[]> {
  if (!fs.existsSync(outDir)) return [];
  const batches: LibraryBatch[] = [];
  const tmpRoot = path.resolve(os.tmpdir());
  const labels = readLabels(outDir);

  const channels = await fs.promises.readdir(outDir, { withFileTypes: true });
  for (const ch of channels) {
    if (!ch.isDirectory() || ch.name.startsWith('.')) continue;
    const chDir = path.join(outDir, ch.name);
    const folders = await fs.promises.readdir(chDir, { withFileTypes: true });
    for (const f of folders) {
      if (!f.isDirectory()) continue;
      const dir = path.join(chDir, f.name);
      const manifestPath = path.join(dir, 'clips.json');
      let manifest: {
        createdAt?: string;
        source?: { type?: string; id?: string; title?: string; game?: string; path?: string };
        clips?: Array<Omit<LibraryClip, 'videoUrl' | 'srtUrl' | 'captionText'>>;
      } = {};
      try {
        if (fs.existsSync(manifestPath)) manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
      } catch {
        // unreadable manifest: still list the MP4s below
      }
      const entries = await fs.promises.readdir(dir);
      const listed = new Set((manifest.clips ?? []).map((c) => c.file).filter(Boolean));
      // MP4s from earlier runs whose manifest entry was overwritten
      const unlisted = entries
        .filter((n) => n.toLowerCase().endsWith('.mp4') && !listed.has(n))
        .map((n) => ({ rank: Number(n.match(/^(\d+)-/)?.[1]) || 0, file: n, title: n.replace(/^\d+-/, '').replace(/\.mp4$/i, '').replace(/-/g, ' '), startSec: 0, endSec: 0, score: 0, reasons: ['earlier run'] }));
      const all: Array<Omit<LibraryClip, "videoUrl" | "srtUrl" | "captionText">> = [...(manifest.clips ?? []), ...unlisted].filter((c) => !c.file || entries.includes(c.file));
      if (!all.length) continue;

      const clips = await Promise.all(
        all.map(async (c) => {
          const base = c.file ? c.file.replace(/\.mp4$/i, '') : undefined;
          const txt = base ? `${base}.txt` : '';
          const srt = base ? `${base}.srt` : '';
          const stat = c.file ? await fs.promises.stat(path.join(dir, c.file)).catch(() => null) : null;
          return {
            ...c,
            renderedAt: c.renderedAt || stat?.mtime.toISOString(),
            sizeBytes: stat?.size,
            version: stat ? Math.round(stat.mtimeMs) : 0,
            enhanced: base ? fs.existsSync(path.join(dir, '.originals', `${base}.edit.json`)) : false,
            // edits saved in the editor after the clip was last rendered = not exported yet (rendering writes the
            // MP4 and then the edit file within a second, so only a later save counts)
            draft: base && stat ? ((await fs.promises.stat(path.join(dir, '.originals', `${base}.edit.json`)).catch(() => null))?.mtimeMs ?? 0) > stat.mtimeMs + 5000 : false,
            ...(c.file ? (({ rating, notes }) => ({ rating, ratingNotes: notes }))(rateSavedClip(dir, c)) : {}),
            myRating: c.file ? labels[labelKey(ch.name, f.name, c.file)] ?? null : null,
            videoUrl: c.file ? mediaUrl(ch.name, f.name, c.file) : undefined,
            srtUrl: srt && entries.includes(srt) ? mediaUrl(ch.name, f.name, srt) : undefined,
            captionText: txt && entries.includes(txt) ? await fs.promises.readFile(path.join(dir, txt), 'utf8') : undefined,
          } as LibraryClip;
        })
      );
      clips.sort((a, b) => Date.parse(b.renderedAt || '') - Date.parse(a.renderedAt || '') || a.rank - b.rank);

      const src = manifest.source ?? {};
      let reopenSource: string | undefined;
      if (src.type === 'twitch-vod' && src.id) reopenSource = `https://www.twitch.tv/videos/${src.id}`;
      else if (src.type === 'file' && src.path && fs.existsSync(src.path) && !path.resolve(src.path).startsWith(tmpRoot)) reopenSource = src.path;

      const dirStat = await fs.promises.stat(dir);
      batches.push({
        channel: ch.name,
        folder: f.name,
        createdAt: manifest.createdAt || clips[0]?.renderedAt || dirStat.mtime.toISOString(),
        sourceTitle: src.title || f.name,
        sourceType: src.type || 'unknown',
        game: src.game || '',
        reopenSource,
        clips,
      });
    }
  }
  return batches.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** Delete one rendered clip (mp4 + txt + srt) and drop it from clips.json. */
async function deleteClip(dir: string, file: string) {
  const base = file.replace(/\.mp4$/i, '');
  await removeEnhanceFiles(path.join(dir, file));
  for (const ext of ['.mp4', '.txt', '.srt']) await fs.promises.rm(path.join(dir, base + ext), { force: true });
  await fs.promises.rm(path.join(dir, '.thumbs', base + '.jpg'), { force: true });
  const manifestPath = path.join(dir, 'clips.json');
  if (fs.existsSync(manifestPath)) {
    const m = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as { clips?: Array<{ file?: string }> };
    m.clips = (m.clips ?? []).filter((c) => c.file !== file);
    await fs.promises.writeFile(manifestPath, JSON.stringify(m, null, 2), 'utf8');
  }
  const left = (await fs.promises.readdir(dir)).filter((n) => n.toLowerCase().endsWith('.mp4'));
  if (!left.length) await fs.promises.rm(dir, { recursive: true, force: true });
}

function enqueueJob(label: string, source: string, fn: () => Promise<number>, projectId?: string): Job {
  const job: Job = {
    id: crypto.randomUUID().slice(0, 8),
    label,
    source,
    projectId,
    status: 'running',
    startedAt: new Date().toISOString(),
    logs: [],
  };
  jobs.unshift(job);
  if (jobs.length > 25) jobs.pop();
  activeJob = job;

  fn()
    .then((clipCount) => {
      job.status = 'done';
      job.clipCount = clipCount;
      job.finishedAt = new Date().toISOString();
    })
    .catch((err) => {
      job.status = 'error';
      job.error = (err as Error).message;
      job.logs.push(`✘ ${job.error}`);
      job.finishedAt = new Date().toISOString();
    })
    .finally(() => {
      if (activeJob?.id === job.id) activeJob = null;
    });

  return job;
}

async function runWatchSweep(): Promise<number> {
  if (watchBusy) throw new Error('A watch sweep is already running.');
  watchBusy = true;
  let totalClips = 0;
  try {
    const { config, outDir } = getConfigState();
    const channels = normalizeChannels(config);
    if (!channels.length) throw new Error('No enabled channels in clipsnipe.config.json.');

    const stateFile = path.join(outDir, '.clipsnipe-state.json');
    await fs.promises.mkdir(outDir, { recursive: true });
    let state: { processed: Record<string, { at: string; ok: boolean; attempts: number }> } = { processed: {} };
    try {
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      state = { processed: {} };
    }
    const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

    const backlog = config.watch?.backlog ?? 1;
    const defaultCooldown = config.watch?.cooldownMin ?? 20;
    const retentionDays = config.watch?.retentionDays ?? 0;
    const watchSource = config.watch?.source ?? 'vods';
    const clipPeriod = config.watch?.clipPeriod ?? 'LAST_DAY';
    const minViews = config.watch?.minViews ?? 0;

    for (const ch of channels) {
      log.step(`Checking ${ch.login} (${watchSource === 'clips' ? `top Twitch clips · ${clipPeriod}` : 'recent VODs'})`);
      if (watchSource === 'clips') {
        const limit = ch.count ?? config.defaults?.count ?? 5;
        const clips = await getChannelClips(ch.login, { period: clipPeriod, count: Math.max(20, limit * 3), minViews });
        const todo = clips
          .filter((c) => {
            const key = `clip:${c.slug}`;
            return !state.processed[key]?.ok && (state.processed[key]?.attempts ?? 0) < 3;
          })
          .filter((c) => {
            if (!matchesGameFilter(c.game, ch)) {
              log.info(`${ch.login} clip "${c.title}" skipped (category "${c.game || 'none'}")`);
              return false;
            }
            return true;
          })
          .slice(0, limit);
        if (!todo.length) log.info(`${ch.login}: no new Twitch clips found (${clips.length} checked)`);
        for (const clip of todo) {
          const key = `clip:${clip.slug}`;
          const entry = state.processed[key] ?? { at: '', ok: false, attempts: 0 };
          const opts = mergePipelineOptions(DEFAULT_OPTIONS, config, ch, { count: 1 });
          try {
            log.info(`Grabbing clip "${clip.title}" (${clip.views} views, ${Math.round(clip.durationSec)}s)…`);
            const res = await runPipeline(clip.url, opts);
            totalClips += res.length;
            state.processed[key] = { at: new Date().toISOString(), ok: true, attempts: entry.attempts + 1 };
          } catch (err) {
            log.warn(`${ch.login} clip ${clip.slug} failed: ${(err as Error).message}`);
            state.processed[key] = { at: new Date().toISOString(), ok: false, attempts: entry.attempts + 1 };
          }
          save();
        }
        continue;
      }

      const vods = (await getRecentVods(ch.login, 10)).filter((v) => v.status !== 'RECORDING');
      const todo = vods
        .slice(0, Math.max(backlog, 1))
        .filter((v) => !state.processed[v.id]?.ok && (state.processed[v.id]?.attempts ?? 0) < 3);

      for (const v of todo.reverse()) {
        const readiness = isVodReady(v, ch.cooldownMin ?? defaultCooldown);
        if (!readiness.ready) {
          log.info(`${ch.login} VOD ${v.id} waiting ${readiness.waitMin}m cooldown`);
          continue;
        }
        if (!matchesGameFilter(v.game, ch)) {
          log.info(`${ch.login} VOD ${v.id} skipped (category "${v.game || 'none'}")`);
          state.processed[v.id] = { at: new Date().toISOString(), ok: true, attempts: 0 };
          save();
          continue;
        }
        const entry = state.processed[v.id] ?? { at: '', ok: false, attempts: 0 };
        const opts = mergePipelineOptions(DEFAULT_OPTIONS, config, ch);
        try {
          const res = await runPipeline(`https://www.twitch.tv/videos/${v.id}`, opts);
          totalClips += res.length;
          state.processed[v.id] = { at: new Date().toISOString(), ok: true, attempts: entry.attempts + 1 };
        } catch (err) {
          log.warn(`${ch.login} VOD ${v.id} failed: ${(err as Error).message}`);
          state.processed[v.id] = { at: new Date().toISOString(), ok: false, attempts: entry.attempts + 1 };
        }
        save();
      }
    }

    if (retentionDays > 0) {
      const removed = await pruneOldClips(outDir, retentionDays);
      if (removed.length) log.info(`Pruned ${removed.length} old clip folder(s)`);
    }
    return totalClips;
  } finally {
    watchBusy = false;
  }
}

function startWatchLoop() {
  if (watchTimer) return;
  const { config } = getConfigState();
  const everyMin = Math.max(1, config.watch?.everyMin ?? 15);
  const trigger = () => {
    watchNextRunAt = new Date(Date.now() + everyMin * 60_000).toISOString();
    if (!activeJob && !watchBusy) {
      enqueueJob('Scheduled watch sweep', 'watch', runWatchSweep);
    }
  };
  trigger();
  watchTimer = setInterval(trigger, everyMin * 60_000);
}

function stopWatchLoop() {
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = null;
  watchNextRunAt = null;
}

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.srt': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

async function serveFile(req: http.IncomingMessage, res: http.ServerResponse, filePath: string, download = false, cacheable = false) {
  const stat = await fs.promises.stat(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const headers: Record<string, string | number> = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    // versioned clip URLs (?v=) change when a clip is re-rendered, so the browser may keep them
    'Cache-Control': cacheable && !download ? 'private, max-age=86400' : 'no-cache',
  };
  if (download) headers['Content-Disposition'] = `attachment; filename="${path.basename(filePath).replace(/"/g, '')}"`;
  const range = req.headers.range;
  const match = range?.match(/bytes=(\d*)-(\d*)/);
  if (match && (match[1] || match[2])) {
    let start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2]));
    let end = match[1] && match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    // open-ended "bytes=N-" from a video element: send a piece, not the rest of the file
    if (match[1] && !match[2] && !download) end = Math.min(end, start + MEDIA_CHUNK - 1);
    if (start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  fs.createReadStream(filePath).pipe(res);
}

/** /api/clips/<ch>/<folder>/<file>.mp4 → absolute clip path (or null). */
function clipPathFor(outDir: string, ch: string, folder: string, file: string): string | null {
  if (!/\.mp4$/i.test(file)) return null;
  const p = safeResolveUnder(outDir, ch, folder, path.basename(file));
  return p && fs.existsSync(p) ? p : null;
}

/** The clip's layout note from clips.json (split layouts put captions lower). */
function clipLayout(clip: string): string {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(path.dirname(clip), 'clips.json'), 'utf8')) as { clips?: Array<{ file?: string; layout?: string }> };
    return m.clips?.find((c) => c.file === path.basename(clip))?.layout || '';
  } catch {
    return '';
  }
}


/** At most this much of a video per open-ended range request ("bytes=0-"). Browsers ask for more when they need it;
 *  without a cap every preview streamed its whole file and held one of the browser's 6 connections to this server,
 *  so clicks (API calls) queued behind video downloads. */
const MEDIA_CHUNK = 2 * 1024 * 1024;

// ── clip thumbnails: a small JPEG still per clip, made once and cached next to it (.thumbs/) ──
let thumbJobs = 0;
const thumbWaiters: Array<() => void> = [];
async function withThumbSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (thumbJobs >= 3) await new Promise<void>((r) => thumbWaiters.push(r));
  thumbJobs++;
  try {
    return await fn();
  } finally {
    thumbJobs--;
    thumbWaiters.shift()?.();
  }
}
const thumbInflight = new Map<string, Promise<void>>();

async function serveThumb(res: http.ServerResponse, outDir: string, pathname: string) {
  const parts = pathname.replace(/^\/thumb\//, '').split('/').map((p) => decodeURIComponent(p));
  if (parts.length !== 3 || !/\.jpg$/i.test(parts[2])) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const clip = safeResolveUnder(outDir, parts[0], parts[1], path.basename(parts[2]).replace(/\.jpg$/i, '.mp4'));
  const clipStat = clip ? await fs.promises.stat(clip).catch(() => null) : null;
  if (!clip || !clipStat) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const thumb = path.join(path.dirname(clip), '.thumbs', path.basename(clip).replace(/\.mp4$/i, '.jpg'));
  const thumbStat = await fs.promises.stat(thumb).catch(() => null);
  if (!thumbStat || thumbStat.mtimeMs < clipStat.mtimeMs) {
    let job = thumbInflight.get(thumb);
    if (!job) {
      job = withThumbSlot(async () => {
        await fs.promises.mkdir(path.dirname(thumb), { recursive: true });
        const seek = Math.min(0.8, Math.max(0, (await probeVideo(clip).catch(() => ({ durationSec: 2 }))).durationSec - 0.1));
        await run(FFMPEG, ['-y', '-v', 'error', '-ss', seek.toFixed(2), '-i', clip, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '5', thumb], { timeoutMs: 30000 });
      }).finally(() => thumbInflight.delete(thumb));
      thumbInflight.set(thumb, job);
    }
    try {
      await job;
    } catch {
      res.writeHead(404);
      res.end('No thumbnail');
      return;
    }
  }
  const buf = await fs.promises.readFile(thumb);
  // the URL carries the clip's version (?v=), so a re-rendered clip gets a new URL: safe to keep for a week
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=604800' });
  res.end(buf);
}

async function serveMedia(req: http.IncomingMessage, res: http.ServerResponse, outDir: string, pathname: string, download: boolean, cacheable = false) {
  const parts = pathname.replace(/^\/media\//, '').split('/').map((p) => decodeURIComponent(p));
  const filePath = parts.length === 3 ? safeResolveUnder(outDir, ...parts) : null;
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  await serveFile(req, res, filePath, download, cacheable);
}

const desktopHandoff = new DesktopHandoff();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const { pathname } = url;
    const { config, outDir, configPath } = getConfigState();

    // Only answer requests addressed to this PC (blocks DNS-rebinding pages that point a domain at 127.0.0.1)
    const host = (req.headers.host || '').toLowerCase();
    if (!new RegExp(`^(?:127\\.0\\.0\\.1|localhost|\\[::1\\])(?::${PORT})?$`).test(host)) {
      res.writeHead(421, { 'Content-Type': 'text/plain' });
      res.end('Misdirected request');
      return;
    }
    // Changes may only come from this app's own page, not from another website open in the browser
    const origin = req.headers.origin;
    if (req.method !== 'GET' && req.method !== 'HEAD' && origin && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin)) {
      return json(res, 403, { error: 'Cross-site request blocked' });
    }

    // ── accounts (Firebase) ──
    const user = authEnabled() ? readSession(cookieFrom(req.headers.cookie)) : null;
    if (pathname === '/api/auth/config' && req.method === 'GET') {
      return json(res, 200, { enabled: authEnabled(), firebase: firebaseConfig() });
    }
    if (pathname === '/api/auth/me' && req.method === 'GET') {
      return json(res, 200, { enabled: authEnabled(), user });
    }
    if (pathname === '/api/auth/session' && req.method === 'POST') {
      const fb = firebaseConfig();
      if (!fb) return json(res, 400, { error: 'Accounts are not set up (firebase.config.json missing).' });
      const body = await readJsonBody<{ idToken?: string }>(req);
      try {
        const signedIn = await verifyIdToken(String(body.idToken || ''), fb.projectId);
        const s = createSession(signedIn);
        res.setHeader('Set-Cookie', sessionCookieHeader(s.value, s.maxAgeSec));
        return json(res, 200, { ok: true, user: signedIn });
      } catch (err) {
        return json(res, 401, { error: `Sign-in could not be verified: ${(err as Error).message}` });
      }
    }
    // desktop app: Google sign-in happens in the user's browser, then the app window picks up the session
    if (pathname === '/api/auth/desktop/start' && req.method === 'POST') {
      if (!authEnabled()) return json(res, 400, { error: 'Accounts are not set up.' });
      return json(res, 200, { code: desktopHandoff.start() });
    }
    if (pathname === '/api/auth/desktop/approve' && req.method === 'POST') {
      if (!user) return json(res, 401, { error: 'Please sign in.' });
      const body = await readJsonBody<{ code?: string }>(req);
      if (!desktopHandoff.approve(String(body.code || ''), user)) return json(res, 410, { error: 'This sign-in link has expired. Click “Continue with Google” in Rovekt again.' });
      return json(res, 200, { ok: true });
    }
    if (pathname === '/api/auth/desktop/claim' && req.method === 'POST') {
      const body = await readJsonBody<{ code?: string }>(req);
      const r = desktopHandoff.claim(String(body.code || ''));
      if (r === 'pending') return json(res, 202, { pending: true });
      if (r === 'expired') return json(res, 410, { error: 'Sign-in timed out. Try again.' });
      res.setHeader('Set-Cookie', sessionCookieHeader(r.value, r.maxAgeSec));
      return json(res, 200, { ok: true });
    }
    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', clearSessionCookieHeader);
      return json(res, 200, { ok: true });
    }
    if (authEnabled() && !user && !isPublicRoute(req.method || 'GET', pathname)) {
      if (pathname.startsWith('/api/')) return json(res, 401, { error: 'Please sign in.' });
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Please sign in.');
      return;
    }

    // ── YouTube posting (per Rovekt account; "local" in the developer build) ──
    const ytUid = user?.uid ?? 'local';
    if (pathname === '/api/youtube/status' && req.method === 'GET') {
      return json(res, 200, { ...youtubeStatus(ytUid), clientFile: youtubeClientPath() });
    }
    if (pathname === '/api/youtube/connect' && req.method === 'POST') {
      try {
        return json(res, 200, { url: connectUrl(ytUid, `http://${HOST}:${PORT}/api/youtube/callback`) });
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    }
    if (pathname === '/api/youtube/callback' && req.method === 'GET') {
      // Google redirects the browser here (a cross-site navigation, so no session cookie): the one-time state ties it
      // to the account that clicked Connect
      const done = (ok: boolean, msg: string) => {
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><title>YouTube · Rovekt</title><body style="font:16px system-ui;background:#0c0b12;color:#f1f0f7;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:440px"><h2>${ok ? '✓ YouTube connected' : 'Could not connect YouTube'}</h2><p style="color:#9a97ad">${msg.replace(/[<>&]/g, '')}</p><p style="color:#9a97ad">You can close this tab and go back to Rovekt.</p></div><script>try{window.opener&&window.opener.postMessage('rovekt-youtube','*')}catch(e){};setTimeout(()=>window.close(),2500)</script>`);
      };
      const err = url.searchParams.get('error');
      if (err) return done(false, err === 'access_denied' ? 'You cancelled, or uploads were not allowed.' : err);
      try {
        const ch = await finishConnect(url.searchParams.get('state') || '', url.searchParams.get('code') || '');
        return done(true, `Clips will post to “${ch.title}”.`);
      } catch (e) {
        return done(false, (e as Error).message);
      }
    }
    if (pathname === '/api/youtube/disconnect' && req.method === 'POST') {
      await disconnectYouTube(ytUid);
      return json(res, 200, { ok: true });
    }
    const ytPost = req.method === 'POST' ? pathname.match(/^\/api\/clips\/([^/]+)\/([^/]+)\/([^/]+\.mp4)\/youtube$/i) : null;
    if (ytPost) {
      const [chName, folder, file] = ytPost.slice(1).map((p) => decodeURIComponent(p));
      const clip = safeResolveUnder(outDir, chName, folder, path.basename(file));
      if (!clip || !fs.existsSync(clip)) return json(res, 404, { error: 'Clip not found' });
      if (!youtubeStatus(ytUid).connected) return json(res, 400, { error: 'Connect your YouTube channel first (Settings → Delivery).' });
      let post;
      try {
        post = cleanPost(await readJsonBody(req));
      } catch (e) {
        return json(res, 400, { error: (e as Error).message });
      }
      const job = enqueueJob(post.publishAt ? `Schedule on YouTube · ${post.title}` : `Post to YouTube · ${post.title}`, clip, async () => {
        log.step(`Uploading ${path.basename(clip)} to YouTube…`);
        const r = await postVideo(ytUid, clip, post, (f) => log.info(`Upload ${Math.round(f * 100)}%`));
        // remember it on the clip (Library shows "Posted" / "Scheduled") and as strong "this was good" feedback
        const manifestPath = path.join(path.dirname(clip), 'clips.json');
        try {
          const m = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as { clips?: Array<Record<string, unknown>> };
          const entry = m.clips?.find((c) => c.file === path.basename(clip));
          if (entry) {
            entry.youtube = r;
            await fs.promises.writeFile(manifestPath, JSON.stringify(m, null, 2), 'utf8');
          }
        } catch {
          // a clip without a manifest still posted fine
        }
        try {
          recordFeedback(outDir, labelKey(chName, folder, path.basename(clip)), 'posted');
        } catch {
          // best-effort
        }
        const forcedPrivate = !r.publishAt && r.requestedPrivacy !== 'private' && r.privacy === 'private';
        log.info(
          forcedPrivate
            ? `Uploaded ${r.url}, but YouTube kept it PRIVATE: apps that haven't passed YouTube's API audit can only upload private videos. Make it public in YouTube Studio.`
            : r.publishAt
              ? `Scheduled ${r.url} to go public ${new Date(r.publishAt).toLocaleString()}`
              : `Posted ${r.url} (${r.privacy})`
        );
        return 1;
      });
      return json(res, 200, { jobId: job.id });
    }

    if (req.method === 'GET' && pathname === '/') {
      const html = await fs.promises.readFile(PUBLIC_HTML, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/media/')) {
      const download = url.searchParams.has('download');
      // downloading a clip (to post it) = you liked it: remember it as an implicit "good" rating
      const parts = pathname.replace(/^\/media\//, '').split('/').map((p) => decodeURIComponent(p));
      if (download && parts.length === 3 && /\.mp4$/i.test(parts[2])) {
        const file = safeResolveUnder(outDir, parts[0], parts[1], path.basename(parts[2]));
        if (file && fs.existsSync(file)) {
          try {
            recordFeedback(outDir, labelKey(parts[0], parts[1], path.basename(parts[2])), 'downloaded');
          } catch {
            // feedback is best-effort; never block the download
          }
        }
      }
      await serveMedia(req, res, outDir, pathname, download, url.searchParams.has('v'));
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/thumb/')) {
      await serveThumb(res, outDir, pathname);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/studio/')) {
      const [pid, name] = pathname.replace(/^\/studio\//, '').split('/').map((x) => decodeURIComponent(x));
      const file = pid && name ? studioFile(pid, name) : null;
      if (!file) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      await serveFile(req, res, file);
      return;
    }

    // ── Studio projects (analyze → review → render) ─────────────────
    if (pathname === '/api/projects' && req.method === 'GET') {
      json(res, 200, { projects: listProjects() });
      return;
    }

    if (pathname === '/api/projects' && req.method === 'POST') {
      if (activeJob) return json(res, 409, { error: `Busy with "${activeJob.label}". Wait for it to finish.` });
      const body = await readJsonBody<{
        source?: string;
        count?: number;
        targetLen?: number;
        fromMin?: number;
        toMin?: number;
        moments?: Array<{ startSec: number; endSec: number; title?: string }>;
      }>(req);
      const source = (body.source || '').trim();
      if (!source) return json(res, 400, { error: 'Paste a Twitch VOD/channel/clip URL, a YouTube URL, or a local video path.' });
      const tw = parseTwitchInput(source.replace(/^["']+|["']+$/g, ''));
      const overrides: Partial<PipelineOptions> = { dryRun: false };
      if (body.count) overrides.count = Math.max(1, Math.min(25, Number(body.count)));
      if (body.targetLen) overrides.targetLen = Math.max(8, Math.min(120, Number(body.targetLen)));
      if (body.fromMin !== undefined && body.fromMin !== null && Number(body.fromMin) > 0) overrides.fromMin = Number(body.fromMin);
      if (body.toMin !== undefined && body.toMin !== null && Number(body.toMin) > 0) overrides.toMin = Number(body.toMin);
      const optionsFor = (login?: string) => {
        const o = mergePipelineOptions(DEFAULT_OPTIONS, config, login ? findChannelPreset(config, login) : undefined, overrides);
        // editor defaults when the config sets no effects
        if (!config.defaults?.effects) o.effects = { fade: true, vibrance: true, progressBar: true, ...o.effects };
        return o;
      };
      const { project, task } = createProject({
        source,
        options: optionsFor(tw?.kind === 'channel' ? tw.login : undefined),
        optionsForChannel: (login) => optionsFor(login),
        moments: body.moments,
      });
      const job = enqueueJob(`Analyze ${source}`, source, task, project.id);
      json(res, 202, { project: publicProject(project.id), job });
      return;
    }

    const projMatch = pathname.match(/^\/api\/projects\/([\w-]+)(?:\/(.*))?$/);
    if (projMatch) {
      const [, pid, rest = ''] = projMatch;
      if (!getProjectState(pid)) return json(res, 404, { error: 'Project not found.' });

      if (rest === '' && req.method === 'GET') return json(res, 200, { project: publicProject(pid) });
      if (rest === '' && req.method === 'DELETE') {
        deleteProject(pid);
        return json(res, 200, { ok: true });
      }
      if (rest === 'style' && req.method === 'PATCH') {
        const style = updateStyle(pid, await readJsonBody<Partial<StudioStyle>>(req));
        return json(res, 200, { style });
      }
      if (rest === 'render' && req.method === 'POST') {
        if (activeJob) return json(res, 409, { error: `Busy with "${activeJob.label}". Wait for it to finish.` });
        const body = await readJsonBody<{ ids?: string[] }>(req);
        const st = getProjectState(pid)!;
        const n = body.ids?.length ?? st.project.candidates.filter((c) => c.edit.selected).length;
        if (!n) return json(res, 400, { error: 'Select at least one clip to render.' });
        const job = enqueueJob(`Render ${n} clip${n === 1 ? '' : 's'} · ${st.project.source.title || st.project.input}`, st.project.input, () => renderProject(pid, body.ids), pid);
        return json(res, 202, { job });
      }
      if (rest === 'candidates' && req.method === 'POST') {
        const body = await readJsonBody<{ atSec?: number; lenSec?: number }>(req);
        if (!Number.isFinite(Number(body.atSec))) return json(res, 400, { error: 'Enter a start time like 1:23:45.' });
        const c = addCandidate(pid, Number(body.atSec), Number(body.lenSec) || 30);
        return json(res, 200, { candidateId: c.id, project: publicProject(pid) });
      }
      const candMatch = rest.match(/^candidates\/([\w-]+)(?:\/(extend|apply-framing))?$/);
      if (candMatch) {
        const [, cid, action] = candMatch;
        if (!action && req.method === 'PATCH') {
          updateCandidate(pid, cid, await readJsonBody<Partial<ClipEdit>>(req));
          return json(res, 200, { ok: true });
        }
        if (!action && req.method === 'DELETE') {
          removeCandidate(pid, cid);
          return json(res, 200, { project: publicProject(pid) });
        }
        if (action === 'extend' && req.method === 'POST') {
          const body = await readJsonBody<{ beforeSec?: number; afterSec?: number }>(req);
          extendCandidate(pid, cid, Number(body.beforeSec) || 0, Number(body.afterSec) || 0);
          return json(res, 200, { project: publicProject(pid) });
        }
        if (action === 'apply-framing' && req.method === 'POST') {
          applyFramingToAll(pid, cid);
          return json(res, 200, { project: publicProject(pid) });
        }
      }
      return json(res, 404, { error: 'Not found' });
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      const ff = await commandWorks(FFMPEG, ['-version']);
      const enc = ff ? await detectVideoEncoder() : null;
      const activeLive = getActiveLiveSessions();
      json(res, 200, {
        ffmpeg: ff,
        encoder: enc?.codec ?? 'unavailable',
        hardwareAccelerated: Boolean(enc && enc.id !== 'cpu'),
        configExists: fs.existsSync(configPath),
        configPath,
        outDir,
        watchRunning: Boolean(watchTimer),
        watchNextRunAt,
        liveActive: activeLive.length > 0,
        liveChannel: activeLive[0]?.login ?? null,
        liveCount: activeLive.length,
        maxLiveStreams: MAX_LIVE_STREAMS,
        busy: Boolean(activeJob),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      json(res, 200, { config, configPath, exists: fs.existsSync(configPath) });
      return;
    }

    if (req.method === 'PUT' && pathname === '/api/config') {
      const body = await readJsonBody<ClipSnipeConfig>(req);
      await fs.promises.writeFile(configPath, JSON.stringify(body, null, 2) + '\n', 'utf8');
      json(res, 200, { ok: true, configPath });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/twitch/clips') {
      const raw = (url.searchParams.get('channel') || '').trim();
      const login = raw.replace(/^.*twitch\.tv\//i, '').replace(/^@/, '').replace(/\/.*$/, '').trim().toLowerCase();
      if (!login) return json(res, 400, { error: 'Enter a Twitch channel name.' });
      const p = url.searchParams.get('period') || 'LAST_WEEK';
      const period = (['LAST_DAY', 'LAST_WEEK', 'LAST_MONTH', 'ALL_TIME'].includes(p) ? p : 'LAST_WEEK') as 'LAST_DAY' | 'LAST_WEEK' | 'LAST_MONTH' | 'ALL_TIME';
      const count = Math.max(1, Math.min(40, Number(url.searchParams.get('count')) || 18));
      const clips = await getChannelClips(login, { period, count });
      json(res, 200, { channel: login, period, clips });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/twitch/clips/grab') {
      const body = await readJsonBody<{ slug?: string; url?: string }>(req);
      const raw = (body.slug || body.url || '').trim();
      const parsed = parseTwitchInput(raw);
      const slug = parsed?.kind === 'clip' ? parsed.slug : raw.replace(/^.*\/clip\//i, '').replace(/[?#].*$/, '').trim();
      if (!slug) return json(res, 400, { error: 'Missing Twitch clip slug.' });
      const info = await getClipDownload(slug);
      const channel = (info.login || 'twitch').toLowerCase().replace(/[^a-z0-9_-]+/g, '') || 'twitch';
      const folder = 'twitch-clips';
      const dir = path.join(outDir, channel, folder);
      await fs.promises.mkdir(dir, { recursive: true });
      const stem = (info.title || slug).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'clip';
      const file = `${slug.slice(0, 12)}-${stem}.mp4`;
      const target = path.join(dir, file);
      if (!fs.existsSync(target)) {
        const dl = await fetch(info.mp4Url, { signal: AbortSignal.timeout(60000) });
        if (!dl.ok || !dl.body) throw new Error(`Could not download Twitch clip (HTTP ${dl.status}).`);
        const buf = Buffer.from(await dl.arrayBuffer());
        await fs.promises.writeFile(target, buf);
      }
      const probe = await probeVideo(target).catch(() => ({ durationSec: info.durationSec, width: 1920, height: 1080, fps: 60 }));
      const manifestFile = path.join(dir, 'clips.json');
      let manifest: { createdAt?: string; source?: Record<string, unknown>; clips?: Array<Record<string, unknown>> } = {};
      try { manifest = JSON.parse(await fs.promises.readFile(manifestFile, 'utf8')); } catch {}
      const clips = manifest.clips ?? [];
      let entry = clips.find((c) => c.file === file);
      if (!entry) {
        entry = {
          rank: clips.length + 1,
          file,
          title: info.title || slug,
          startSec: 0,
          endSec: Number((probe.durationSec || info.durationSec || 30).toFixed(1)),
          score: 1,
          reasons: ['twitch clip (16:9 source)'],
          sourceLink: `https://clips.twitch.tv/${slug}`,
          manual: true,
          createdAtMs: Date.now(),
        };
        clips.push(entry);
        await fs.promises.writeFile(
          manifestFile,
          JSON.stringify({ createdAt: manifest.createdAt || new Date().toISOString(), source: manifest.source || { type: 'twitch-clips', login: channel, title: `${info.displayName || channel} Twitch Clips`, game: info.game }, clips }, null, 2),
          'utf8'
        );
      }
      json(res, 200, {
        batch: { channel, folder, title: `${info.displayName || channel} Twitch Clips`, game: info.game },
        clip: { ...entry, videoUrl: mediaUrl(channel, folder, file), version: Date.now() },
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/clips') {
      json(res, 200, { batches: await listBatches(outDir) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/clips/upload') {
      const rawName = path.basename(url.searchParams.get('name') || 'clip.mp4');
      if (!/\.(mp4|mov|m4v|webm)$/i.test(rawName)) {
        json(res, 400, { error: 'Upload a video file (.mp4, .mov, .m4v, or .webm).' });
        return;
      }
      const channel = 'uploads';
      const folder = new Date().toISOString().slice(0, 10);
      const dir = path.join(outDir, channel, folder);
      await fs.promises.mkdir(dir, { recursive: true });
      const stem = rawName.replace(/\.[^.]+$/, '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 50) || 'clip';
      const file = `${Date.now().toString(36).slice(-4)}-${stem}.mp4`;
      const target = path.join(dir, file);
      const isMp4 = /\.mp4$/i.test(rawName);
      const tmpDest = isMp4 ? target : path.join(dir, `.tmp-${file}${path.extname(rawName)}`);
      const ws = fs.createWriteStream(tmpDest);
      let size = 0;
      try {
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > 500 * 1024 * 1024) throw new Error('Video is larger than 500 MB.');
          if (!ws.write(buf)) await new Promise<void>((r) => ws.once('drain', () => r()));
        }
        await new Promise<void>((res2, rej) => ws.end((e?: Error | null) => (e ? rej(e) : res2())));
        if (!isMp4) {
          await run(FFMPEG, ['-y', '-v', 'error', '-i', tmpDest, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-movflags', '+faststart', target], { timeoutMs: 5 * 60 * 1000 });
          await fs.promises.rm(tmpDest, { force: true }).catch(() => undefined);
        }
      } catch (err) {
        ws.destroy();
        await fs.promises.rm(tmpDest, { force: true }).catch(() => undefined);
        if (!isMp4) await fs.promises.rm(target, { force: true }).catch(() => undefined);
        throw err;
      }
      const probe = await probeVideo(target).catch(() => ({ durationSec: 0, width: 0, height: 0, fps: 30 }));
      const manifestFile = path.join(dir, 'clips.json');
      let manifest: { createdAt?: string; source?: Record<string, unknown>; clips?: Array<Record<string, unknown>> } = {};
      try { manifest = JSON.parse(await fs.promises.readFile(manifestFile, 'utf8')); } catch {}
      const clips = manifest.clips ?? [];
      const title = rawName.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || stem;
      const entry = {
        rank: clips.length + 1,
        file,
        title,
        startSec: 0,
        endSec: Number((probe.durationSec || 0).toFixed(1)),
        score: 1,
        reasons: ['uploaded clip'],
        manual: true,
        createdAtMs: Date.now(),
      };
      clips.push(entry);
      await fs.promises.writeFile(
        manifestFile,
        JSON.stringify({ createdAt: manifest.createdAt || new Date().toISOString(), source: manifest.source || { type: 'upload', login: channel, title: 'Uploaded clips' }, clips }, null, 2),
        'utf8'
      );
      json(res, 200, {
        batch: { channel, folder, title: 'Uploaded clips' },
        clip: { ...entry, videoUrl: mediaUrl(channel, folder, file), version: Date.now() },
      });
      return;
    }

    // ── clip enhance: subtitles / sound effects / music ─────────────
    if (req.method === 'GET' && pathname === '/api/assets') {
      json(res, 200, await listAssets());
      return;
    }
    const upMatch = pathname.match(/^\/api\/assets\/(sfx|music|image)$/);
    if (req.method === 'POST' && upMatch) {
      const name = url.searchParams.get('name') || '';
      const asset = await saveUploadedAsset(upMatch[1] as AssetKind, name, req);
      json(res, 200, { asset });
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/assets/')) {
      const [kind, file] = pathname.slice('/assets/'.length).split('/').map((x) => decodeURIComponent(x));
      const f = kind && file ? assetFileForUrl(kind, file) : null;
      if (!f) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      await serveFile(req, res, f);
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/media-original/')) {
      const [ch, folder, file] = pathname.slice('/media-original/'.length).split('/').map((x) => decodeURIComponent(x));
      const clip = clipPathFor(outDir, ch || '', folder || '', file || '');
      if (!clip) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      await serveFile(req, res, editSource(clip));
      return;
    }
    const enhMatch = pathname.match(/^\/api\/clips\/([^/]+)\/([^/]+)\/([^/]+\.mp4)\/enhance(?:\/(transcribe|auto|revert))?$/i);
    if (enhMatch) {
      const [, ch, folder, file] = enhMatch.slice(0, 4).map((x) => decodeURIComponent(x));
      const action = enhMatch[4];
      const clip = clipPathFor(outDir, ch, folder, file);
      if (!clip) return json(res, 404, { error: 'Clip not found' });
      const layout = clipLayout(clip);

      if (req.method === 'GET' && !action) {
        const src = editSource(clip);
        const probe = await probeVideo(src);
        const state = readEnhanceState(clip);
        const sfxPeak = state.spec.sfx.find((f) => /boom|impact/i.test(f.asset))?.at;
        return json(res, 200, {
          state,
          suggestedHeader: suggestHeader(clip, { lines: state.spec.subtitles.lines, peakSec: sfxPeak }),
          headerIdeas: suggestClipHeaderIdeas(clip, { lines: state.spec.subtitles.lines, peakSec: sfxPeak }),
          bakedHeader: await detectBakedHeader(src),
          whisper: await whisperAvailable(),
          durationSec: probe.durationSec,
          layout,
          originalUrl: `/media-original/${[ch, folder, file].map(encodeURIComponent).join('/')}`,
        });
      }
      if (req.method === 'PUT' && !action) {
        const body = await readJsonBody<{ spec?: EnhanceSpec }>(req);
        if (!body.spec) return json(res, 400, { error: 'Missing edit spec.' });
        const state = await saveEnhanceDraft(clip, body.spec);
        return json(res, 200, { ok: true, state });
      }
      if (req.method === 'POST' && action === 'transcribe') {
        const body = await readJsonBody<{ model?: string; language?: string }>(req);
        const lines = await transcribeClip(clip, body.model || config.defaults?.whisperModel || 'small', body.language || config.defaults?.language);
        return json(res, 200, { lines });
      }
      if (req.method === 'POST' && action === 'auto') {
        const body = await readJsonBody<{ subtitles?: boolean; sfx?: boolean; music?: boolean; header?: boolean; replaceHeader?: boolean; apply?: boolean; base?: EnhanceSpec }>(req);
        const opts = { ...config.enhance, subtitles: body.subtitles, sfx: body.sfx, music: body.music, header: body.header, replaceHeader: body.replaceHeader, whisperModel: config.defaults?.whisperModel, language: config.defaults?.language };
        if (body.apply) {
          if (activeJob) return json(res, 409, { error: `Busy with "${activeJob.label}". Wait for it to finish.` });
          const job = enqueueJob(`Auto-enhance ${file}`, file, async () => {
            const { spec, notes } = await autoSpec(clip, opts);
            notes.forEach((n) => log.info(n));
            await applyEnhance(clip, spec, layout);
            return 1;
          });
          return json(res, 202, { job });
        }
        return json(res, 200, await autoSpec(clip, opts, body.base));
      }
      if (req.method === 'POST' && action === 'revert') {
        await revertClip(clip);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && !action) {
        if (activeJob) return json(res, 409, { error: `Busy with "${activeJob.label}". Wait for it to finish.` });
        const body = await readJsonBody<{ spec?: EnhanceSpec }>(req);
        if (!body.spec) return json(res, 400, { error: 'Missing edit.' });
        const job = enqueueJob(`Enhance ${file}`, file, async () => {
          log.step(`Rendering edits for ${file}`);
          await applyEnhance(clip, body.spec!, layout);
          return 1;
        });
        return json(res, 202, { job });
      }
      return json(res, 404, { error: 'Not found' });
    }
    const batchEnh = pathname.match(/^\/api\/clips\/([^/]+)\/([^/]+)\/enhance-all$/);
    if (req.method === 'POST' && batchEnh) {
      if (activeJob) return json(res, 409, { error: `Busy with "${activeJob.label}". Wait for it to finish.` });
      const [ch, folder] = batchEnh.slice(1, 3).map((x) => decodeURIComponent(x));
      const dir = safeResolveUnder(outDir, ch, folder);
      if (!dir || !fs.existsSync(dir)) return json(res, 404, { error: 'Folder not found' });
      const body = await readJsonBody<{ subtitles?: boolean; sfx?: boolean; music?: boolean; header?: boolean; replaceHeader?: boolean; files?: string[] }>(req);
      const files = (body.files?.length ? body.files.map((f) => path.basename(f)) : (await fs.promises.readdir(dir)).filter((f) => /\.mp4$/i.test(f))).filter((f) =>
        fs.existsSync(path.join(dir, f))
      );
      const opts = { ...config.enhance, subtitles: body.subtitles, sfx: body.sfx, music: body.music, header: body.header, replaceHeader: body.replaceHeader, whisperModel: config.defaults?.whisperModel, language: config.defaults?.language };
      const job = enqueueJob(`Auto-enhance ${files.length} clip${files.length === 1 ? '' : 's'}`, folder, async () => {
        let n = 0;
        for (const f of files) {
          const clip = path.join(dir, f);
          log.step(`Auto-enhancing ${f} (${n + 1}/${files.length})`);
          try {
            const { spec, notes } = await autoSpec(clip, opts);
            notes.forEach((x) => log.info(x));
            await applyEnhance(clip, spec, clipLayout(clip));
            n++;
          } catch (err) {
            log.warn(`${f}: ${(err as Error).message.split('\n')[0]}`);
          }
        }
        return n;
      });
      return json(res, 202, { job });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/clips/')) {
      const parts = pathname.replace(/^\/api\/clips\//, '').split('/').map((p) => decodeURIComponent(p));
      if (parts.length === 3) {
        const dir = safeResolveUnder(outDir, parts[0], parts[1]);
        if (!dir || !fs.existsSync(dir) || !/\.mp4$/i.test(parts[2])) return json(res, 404, { error: 'Clip not found' });
        // deleting a single clip = it was a bad pick (whole-folder deletes are cleanup, not feedback)
        try {
          recordFeedback(outDir, labelKey(parts[0], parts[1], path.basename(parts[2])), 'deleted');
        } catch {
          // best-effort
        }
        await deleteClip(dir, path.basename(parts[2]));
        return json(res, 200, { ok: true });
      }
      if (parts.length !== 2) return json(res, 400, { error: 'Expected /api/clips/<channel>/<folder>[/<file>]' });
      const target = safeResolveUnder(outDir, ...parts);
      if (!target || !fs.existsSync(target)) return json(res, 404, { error: 'Folder not found' });
      await fs.promises.rm(target, { recursive: true, force: true });
      json(res, 200, { ok: true });
      return;
    }

    if (req.method === 'PUT' && pathname.startsWith('/api/clips/') && pathname.endsWith('/label')) {
      const parts = pathname.replace(/^\/api\/clips\//, '').replace(/\/label$/, '').split('/').map((p) => decodeURIComponent(p));
      if (parts.length !== 3 || !/\.mp4$/i.test(parts[2])) return json(res, 400, { error: 'Expected /api/clips/<channel>/<folder>/<file>/label' });
      const clip = safeResolveUnder(outDir, parts[0], parts[1], path.basename(parts[2]));
      if (!clip || !fs.existsSync(clip)) return json(res, 404, { error: 'Clip not found' });
      const body = await readJsonBody<{ rating?: number | null }>(req);
      const value = body.rating === null || body.rating === undefined ? null : Number(body.rating);
      if (value !== null && !Number.isFinite(value)) return json(res, 400, { error: 'rating must be 0–10 or null' });
      const saved = setLabel(outDir, labelKey(parts[0], parts[1], path.basename(parts[2])), value);
      return json(res, 200, { ok: true, rating: saved });
    }

    if (req.method === 'PUT' && pathname.startsWith('/api/clips/') && pathname.endsWith('/caption')) {
      const parts = pathname.replace(/^\/api\/clips\//, '').replace(/\/caption$/, '').split('/').map((p) => decodeURIComponent(p));
      if (parts.length !== 3 || !/\.mp4$/i.test(parts[2])) return json(res, 400, { error: 'Expected /api/clips/<channel>/<folder>/<file>/caption' });
      const txt = safeResolveUnder(outDir, parts[0], parts[1], path.basename(parts[2]).replace(/\.mp4$/i, '.txt'));
      if (!txt || !fs.existsSync(path.dirname(txt))) return json(res, 404, { error: 'Clip not found' });
      const body = await readJsonBody<{ text?: string }>(req);
      await fs.promises.writeFile(txt, String(body.text ?? ''), 'utf8');
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/jobs') {
      json(res, 200, { jobs, busy: Boolean(activeJob) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/run') {
      if (activeJob) return json(res, 409, { error: 'Another job is already running.' });
      const body = await readJsonBody<{
        source?: string;
        count?: number;
        targetLen?: number;
        minScore?: number;
        layout?: 'auto' | 'split' | 'full' | 'blur-bg';
        cam?: { x: number; y: number; w: number } | null;
        subtitles?: SubtitleMode;
        captionStyle?: CaptionStyle;
        /** clip style preset: 'viral' = 50/50 Shorts format */
        style?: string;
        effects?: EffectsConfig;
        detectFacecam?: boolean;
        dryRun?: boolean;
      }>(req);
      const source = (body.source || '').trim();
      if (!source) return json(res, 400, { error: 'Enter a Twitch channel, VOD URL, clip URL, YouTube URL, or file path.' });

      const tw = parseTwitchInput(source);
      const chPreset = tw?.kind === 'channel' ? findChannelConfig(config, tw.login) : undefined;
      const overrides: Partial<PipelineOptions> = {};
      if (body.count) overrides.count = Number(body.count);
      if (body.targetLen) overrides.targetLen = Number(body.targetLen);
      if (body.minScore !== undefined) overrides.minScore = Number(body.minScore);
      if (body.layout) overrides.layout = body.layout;
      if (body.cam) overrides.cam = body.cam;
      if (body.subtitles) overrides.subtitles = body.subtitles;
      if (body.captionStyle) overrides.captionStyle = body.captionStyle;
      if (body.style === 'viral' || body.style === 'standard') overrides.style = body.style;
      if (body.effects) overrides.effects = body.effects;
      if (body.detectFacecam !== undefined) overrides.detectFacecam = Boolean(body.detectFacecam);
      if (body.dryRun !== undefined) overrides.dryRun = Boolean(body.dryRun);

      const opts = mergePipelineOptions(DEFAULT_OPTIONS, config, chPreset, overrides);
      const job = enqueueJob(`Clip ${source}`, source, async () => (await runPipeline(source, opts)).length);
      json(res, 202, { job });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/watch/once') {
      if (activeJob) return json(res, 409, { error: 'Another job is already running.' });
      const job = enqueueJob('Watch sweep (once)', 'watch', runWatchSweep);
      json(res, 202, { job });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/watch/start') {
      startWatchLoop();
      json(res, 200, { watchRunning: true, watchNextRunAt });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/watch/stop') {
      stopWatchLoop();
      json(res, 200, { watchRunning: false });
      return;
    }

    // Per-channel HLS live preview: /live/<channel>/stream.m3u8 & /live/<channel>/seg/<file> (plus legacy /live/stream.m3u8)
    const livePlMatch = pathname.match(/^\/live(?:\/([^/]+))?\/stream\.m3u8$/);
    if (req.method === 'GET' && livePlMatch) {
      const ch = livePlMatch[1] ? decodeURIComponent(livePlMatch[1]).toLowerCase() : undefined;
      const sess = ch ? liveSessions.get(ch) : getActiveLiveSessions()[0];
      const pl = sess?.previewPlaylist();
      if (!pl) {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        res.end('no live buffer');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.end(pl);
      return;
    }

    const liveSegMatch = pathname.match(/^\/live(?:\/([^/]+))?\/seg\/(.+)$/);
    if (req.method === 'GET' && liveSegMatch) {
      const ch = liveSegMatch[1] ? decodeURIComponent(liveSegMatch[1]).toLowerCase() : undefined;
      const sess = ch ? liveSessions.get(ch) : getActiveLiveSessions()[0];
      const file = sess?.previewFile(decodeURIComponent(liveSegMatch[2]));
      if (!file) {
        res.writeHead(404);
        res.end('gone');
        return;
      }
      const type = file.endsWith('.ts') ? 'video/mp2t' : 'video/mp4';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      fs.createReadStream(file).pipe(res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/live') {
      const sessions = getActiveLiveSessions().map((s) => s.getStatus());
      json(res, 200, { live: sessions[0] ?? null, sessions, maxStreams: MAX_LIVE_STREAMS });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/live/start') {
      const body = await readJsonBody<{
        channel?: string;
        targetLen?: number;
        layout?: 'auto' | 'split' | 'full' | 'blur-bg';
        cam?: { x: number; y: number; w: number } | null;
        subtitles?: SubtitleMode;
        captionStyle?: CaptionStyle;
        /** clip style preset: 'viral' = 50/50 Shorts format */
        style?: string;
        effects?: EffectsConfig;
        spikeMultiplier?: number;
        clipCooldownSec?: number;
        smartTrim?: boolean;
        triggerWords?: string[] | string;
        triggerMinUsers?: number;
        minQualityScore?: number;
        minRating?: number;
        visualTrigger?: boolean;
      }>(req);
      const channel = (body.channel || '').trim();
      if (!channel) return json(res, 400, { error: 'Enter a live Twitch channel name.' });
      const login = channel.replace(/^.*twitch\.tv\//i, '').replace(/^@/, '').replace(/\/.*$/, '').toLowerCase();
      const active = getActiveLiveSessions();
      if (liveSessions.get(login)?.getStatus().active) {
        return json(res, 409, { error: `Already sniping live stream "${login}".` });
      }
      if (active.length >= MAX_LIVE_STREAMS) {
        return json(res, 409, { error: `Multi-stream cap reached (${MAX_LIVE_STREAMS} streams max). Stop one first.` });
      }
      const chPreset = findChannelPreset(config, login);
      const overrides: Partial<PipelineOptions> = {};
      if (body.targetLen) overrides.targetLen = Number(body.targetLen);
      if (body.layout) overrides.layout = body.layout;
      if (body.cam) overrides.cam = body.cam;
      if (body.subtitles) overrides.subtitles = body.subtitles;
      if (body.captionStyle) overrides.captionStyle = body.captionStyle;
      if (body.style === 'viral' || body.style === 'standard') overrides.style = body.style;
      if (body.effects) overrides.effects = body.effects;
      if (body.minRating !== undefined) overrides.minRating = Number(body.minRating);

      const opts = mergePipelineOptions(DEFAULT_OPTIONS, config, chPreset, overrides);
      const triggerWords = Array.isArray(body.triggerWords)
        ? body.triggerWords.map((w) => String(w).trim()).filter(Boolean)
        : typeof body.triggerWords === 'string'
          ? body.triggerWords.split(',').map((w) => w.trim()).filter(Boolean)
          : undefined;
      const session = new LiveSession(login, {
        ...opts,
        spikeMultiplier: body.spikeMultiplier ? Number(body.spikeMultiplier) : 3.0,
        clipCooldownSec: body.clipCooldownSec ? Number(body.clipCooldownSec) : 45,
        smartTrim: body.smartTrim !== undefined ? Boolean(body.smartTrim) : true,
        triggerWords,
        triggerMinUsers: body.triggerMinUsers ? Number(body.triggerMinUsers) : undefined,
        minQualityScore: body.minQualityScore !== undefined ? Number(body.minQualityScore) : undefined,
        visualTrigger: body.visualTrigger !== undefined ? Boolean(body.visualTrigger) : true,
      });
      const status = await session.start();
      liveSessions.set(login, session);
      json(res, 200, { live: status, sessions: getActiveLiveSessions().map((s) => s.getStatus()), maxStreams: MAX_LIVE_STREAMS });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/live/snipe') {
      const body = await readJsonBody<{ channel?: string }>(req).catch(() => ({} as { channel?: string }));
      const login = body.channel?.trim().toLowerCase();
      const sess = login ? liveSessions.get(login) : getActiveLiveSessions()[0];
      if (!sess?.getStatus().active) return json(res, 400, { error: login ? `Stream "${login}" is not active.` : 'Live sniper is not running.' });
      // Keep recording 6s after the press: people hit Snipe right after the moment, and the reaction comes next
      const clip = await sess.snipeNow('manual live snipe', 6);
      json(res, 200, { clip, live: sess.getStatus(), sessions: getActiveLiveSessions().map((s) => s.getStatus()) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/live/stop') {
      const body = await readJsonBody<{ channel?: string }>(req).catch(() => ({} as { channel?: string }));
      const login = body.channel?.trim().toLowerCase();
      if (login) {
        const sess = liveSessions.get(login);
        sess?.stop();
        liveSessions.delete(login);
      } else {
        for (const s of liveSessions.values()) s.stop();
        liveSessions.clear();
      }
      const sessions = getActiveLiveSessions().map((s) => s.getStatus());
      json(res, 200, { live: sessions[0] ?? null, sessions, maxStreams: MAX_LIVE_STREAMS });
      return;
    }

    json(res, 404, { error: 'Not found' });
  } catch (err) {
    json(res, 500, { error: (err as Error).message });
  }
});

loadProjects();

/** autoDelete across the whole library: clips from stopped/older sessions, which the live session never revisits */
let sweeping = false;
async function sweepLowRated(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const { config, outDir } = getConfigState();
    const ad = config.defaults?.autoDelete;
    if (!ad) return;
    const belowRating = ad.belowRating ?? config.defaults?.minRating ?? DEFAULT_MIN_RATING;
    const active = getActiveLiveSessions().map((s) => s.sessionDir);
    const removed = await autoDeleteLibrary(outDir, { belowRating, afterMin: ad.afterMin, skipDirs: active });
    for (const f of removed) console.log(`[auto-delete] ${f} (rated under ${belowRating}/10)`);
  } catch (err) {
    console.warn(`[auto-delete] sweep failed: ${(err as Error).message}`);
  } finally {
    sweeping = false;
  }
}
void sweepLowRated();
setInterval(() => void sweepLowRated(), 5 * 60_000).unref();

server.listen(PORT, HOST, () => {
  console.log(`\n▸ ClipSnipe Studio running at http://${HOST}:${PORT}\n`);
  if (authEnabled()) console.log(`  Accounts: on (Firebase project "${firebaseConfig()?.projectId}")\n`);
  else console.log(`  Accounts: OFF, developer build. Add ${firebaseConfigPath()} to require sign-in.\n`);
});
