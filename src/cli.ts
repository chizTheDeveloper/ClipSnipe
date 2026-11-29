import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_OPTIONS, type PipelineOptions, type SubtitleMode, runPipeline } from './pipeline.ts';
import { getChannelClips, getRecentVods, parseTwitchInput } from './twitch.ts';
import { FFMPEG, commandWorks, log, run } from './proc.ts';
import { localCapabilities } from './local-ml.ts';
import { type CaptionStyle } from './captions.ts';
import { type EffectsConfig, type EncoderChoice, detectVideoEncoder } from './render.ts';
import { LiveSession } from './live.ts';
import { DEFAULT_MIN_RATING, pruneLibrary } from './rating.ts';
import {
  type ChannelConfig,
  type ClipSnipeConfig,
  DEFAULT_CONFIG_FILE,
  findChannelConfig,
  isVodReady,
  loadConfig,
  matchesGameFilter,
  mergePipelineOptions,
  normalizeChannels,
  normalizeLogin,
  pruneOldClips,
} from './config.ts';

const HELP = `
ClipSnipe — stream → vertical shorts, zero-AI by default, fully automated.

Usage
  npm run app                               start ClipSnipe Studio web dashboard (http://127.0.0.1:3000)
  npm run live -- <channel> [options]       snipe highlights from a LIVE Twitch stream in real time
  npm run clip -- <source> [options]        find highlights from a VOD/file and render 9:16 MP4s
  npm run watch -- [channel...] [options]   clip every new finished VOD (reads clipsnipe.config.json)
  npm run prune -- [dir] [--min-rating 7] [--yes]
                                            rate saved clips 0–10; with --yes delete those under the bar
  npm run init                              create a starter clipsnipe.config.json
  npm run check                             show available encoders & optional features

<source>
  xqc | twitch.tv/xqc                       latest VOD of a channel
  twitch.tv/videos/123456789                a specific VOD
  twitch.tv/<ch>/clip/<slug>                convert one Twitch clip to vertical
  ./recording.mp4                           a local file (loudness-based; uses sibling .srt/.vtt if present)
  https://youtube.com/...                   any site yt-dlp supports (pulls existing VTT subs automatically)

Options
  --config FILE          path to config JSON (auto-loads ./clipsnipe.config.json if present)
  --count N              clips to make (default 5)
  --length S             target clip length in seconds (default 30)
  --min S / --max S      length bounds (default 15 / 60)
  --min-score N          quality gate 0..1; skip moments below this score (default 0)
  --from M / --to M      only analyze this part of the source, in minutes
  --out DIR              output folder (default ./clips)
  --layout L             auto | split | full | blur-bg (default auto)
  --cam X,Y,W            facecam centre & width as 0..1 fractions, e.g. 0.12,0.8,0.25 (zero CV)
  --detect-cam           opt-in: run OpenCV facecam detection when --cam is not set
  --no-judge             VOD/file: skip rating candidates (speech, face, chat) and render the raw picks
  --judge-pool N         VOD/file: judge N candidates per clip wanted, keep the best (default 4)
  --subs MODE            off | source | whisper (default source = existing VTT/SRT only, zero AI)
  --style viral          Shorts preset: 50/50 facecam split, 9–20s tight cuts, 1–2 word censored
                         captions on the seam, no header/watermark/progress bar, Shorts titles
  --sub-style STYLE      hormozi | neon | minimal | boxed | viral (default hormozi)
  --whisper              shorthand for --subs whisper (opt-in local Whisper ASR)
  --no-subs              shorthand for --subs off
  --model NAME           Whisper model: tiny | base | small | medium | large-v3 (default small)
  --lang CODE            caption language, e.g. en
  --no-hook              don't overlay the viewer clip title at the start
  --no-header            don't pin the game title (e.g. "GTA 6") at the top of every clip
  --header-logo FILE     pin your own logo image (.png) at the top instead of the text header
  --vibrance             FX: saturation & contrast color pop
  --vignette             FX: subtle cinematic edge darkening
  --fade                 FX: smooth video + audio fade-in/out
  --peak-zoom            FX: punch-in zoom on the clip's peak moment
  --peak-shake           FX: micro-camera shake on the clip's peak moment
  --progress-bar         FX: animated progress bar along the bottom
  --watermark TEXT       FX: corner badge text (or "auto" for @channel)
  --music FILE           FX: background music audio file looped softly under speech
  --music-vol N          FX: background music volume 0.02..0.5 (default 0.14)
  --fps N                output frame rate (default 30)
  --encoder ENC          auto | cpu | nvenc | qsv | amf | videotoolbox (default auto)
  --concurrency N        clips to render in parallel (default 2)
  --webhook URL          POST JSON payload for each clip & finished VOD
  --discord-webhook URL  post rendered clips (+ MP4 attachment <= 24 MB) to Discord
  --on-clip CMD          shell command to run per clip (receives CLIPSNIPE_* env vars)
  --dry-run              only pick moments and write clips.json (no download/render)
  --keep-temp            keep downloaded segments for debugging

Watch / Live options
  --once                 watch: check once, process ready VODs, prune old clips, and exit
  --every MIN            watch: minutes between checks in loop mode (default 15)
  --backlog N            watch: max recent finished VODs to process on first run (default 1)
  --cooldown MIN         watch: wait N min after a VOD ends so viewers can make clips (default 20)
  --retention-days N     watch: auto-delete rendered clip folders older than N days (default 0 = keep)
  --spike N              live: chat speed multiplier above baseline to auto-snipe (default 3.0)
  --clip-cooldown S      live: minimum seconds between auto-sniped live clips (default 45)
  --triggers WORDS       live: comma-separated chat trigger words (default "clip it,clipped,clip that,clip this")
  --trigger-users N      live: min unique viewers saying a trigger word within 6s (default 2)
  --min-quality N        live: min 0–100 post-capture quality score for auto-clips (default 45)
  --no-visual            live: disable visual motion & scene-change auto-clipping
  --min-rating N         live/prune: min 0–10 viral rating to keep a clip (default 7, 0 = off; manual snipes exempt)
  --rating-floor N       live: lowest rating that can still be kept as one of the hour's best (default 4)
  --top-per-hour N       live: clips to keep per rolling hour, filled with the best below the bar (default 3, 0 = off)
  --include-manual       prune: also delete manual snipes under the bar
  --include-candidates   prune: also delete "best of the hour" clips under the bar
  --yes                  prune: actually delete (otherwise only lists)
`;

const BOOL_FLAGS = new Set([
  'dry-run',
  'keep-temp',
  'help',
  'once',
  'yes',
  'include-manual',
  'include-candidates',
  'whisper',
  'detect-cam',
  'vibrance',
  'vignette',
  'fade',
  'peak-zoom',
  'peak-shake',
  'progress-bar',
]);

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (key.startsWith('no-') || BOOL_FLAGS.has(key) || next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function num(v: string | boolean | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${name} needs a number`);
  return n;
}

function parseCliOverrides(flags: Record<string, string | boolean>): Partial<PipelineOptions> {
  const o: Partial<PipelineOptions> = {};
  const count = num(flags.count, 'count');
  const targetLen = num(flags.length, 'length');
  const minLen = num(flags.min, 'min');
  const maxLen = num(flags.max, 'max');
  const minScore = num(flags['min-score'], 'min-score');
  const minRating = num(flags['min-rating'], 'min-rating');
  const ratingFloor = num(flags['rating-floor'], 'rating-floor');
  const topPerHour = num(flags['top-per-hour'], 'top-per-hour');
  const fromMin = num(flags.from, 'from');
  const toMin = num(flags.to, 'to');
  const fps = num(flags.fps, 'fps');
  const concurrency = num(flags.concurrency, 'concurrency');

  if (count !== undefined) o.count = count;
  if (targetLen !== undefined) o.targetLen = targetLen;
  if (minLen !== undefined) o.minLen = minLen;
  if (maxLen !== undefined) o.maxLen = maxLen;
  if (minScore !== undefined) o.minScore = minScore;
  if (minRating !== undefined) o.minRating = minRating;
  if (ratingFloor !== undefined) o.ratingFloor = ratingFloor;
  if (topPerHour !== undefined) o.topPerHour = Math.max(0, Math.floor(topPerHour));
  if (fromMin !== undefined) o.fromMin = fromMin;
  if (toMin !== undefined) o.toMin = toMin;
  if (fps !== undefined) o.fps = fps;
  if (concurrency !== undefined) o.concurrency = Math.max(1, Math.floor(concurrency));

  if (typeof flags.out === 'string') o.outDir = flags.out;
  if (typeof flags.model === 'string') o.whisperModel = flags.model;
  if (typeof flags.lang === 'string') o.language = flags.lang;
  if (typeof flags.layout === 'string') {
    if (!['auto', 'split', 'full', 'blur-bg'].includes(flags.layout)) throw new Error('--layout must be auto, split, full or blur-bg');
    o.layout = flags.layout as PipelineOptions['layout'];
  }
  if (typeof flags.cam === 'string') {
    const [x, y, w] = flags.cam.split(',').map(Number);
    if (![x, y, w].every((n) => Number.isFinite(n) && n > 0 && n < 1)) throw new Error('--cam expects X,Y,W fractions, e.g. 0.12,0.8,0.25');
    o.cam = { x, y, w };
  }
  if (flags['detect-cam']) o.detectFacecam = true;
  if (flags['no-detect-cam']) o.detectFacecam = false;
  if (flags['no-judge']) o.judge = false;
  if (typeof flags['judge-pool'] === 'string') o.judgePool = Number(flags['judge-pool']);

  if (typeof flags.subs === 'string') {
    if (!['off', 'source', 'whisper'].includes(flags.subs)) throw new Error('--subs must be off, source or whisper');
    o.subtitles = flags.subs as SubtitleMode;
  }
  if (typeof flags.style === 'string') {
    if (flags.style !== 'viral' && flags.style !== 'standard') throw new Error('--style must be viral or standard');
    o.style = flags.style;
  }
  if (typeof flags['sub-style'] === 'string') {
    if (!['hormozi', 'neon', 'minimal', 'boxed', 'viral'].includes(flags['sub-style'])) {
      throw new Error('--sub-style must be hormozi, neon, minimal, boxed or viral');
    }
    o.captionStyle = flags['sub-style'] as CaptionStyle;
  }
  if (flags.whisper) o.subtitles = 'whisper';
  if (flags['no-subs']) o.subtitles = 'off';

  const effects: EffectsConfig = {};
  if (flags.vibrance) effects.vibrance = true;
  if (flags.vignette) effects.vignette = true;
  if (flags.fade) effects.fade = true;
  if (flags['peak-zoom']) effects.peakZoom = true;
  if (flags['peak-shake']) effects.peakShake = true;
  if (flags['progress-bar']) effects.progressBar = true;
  if (typeof flags.watermark === 'string') effects.watermark = flags.watermark;
  if (typeof flags.music === 'string') effects.musicPath = flags.music;
  if (typeof flags['header-logo'] === 'string') effects.headerLogo = flags['header-logo'];
  const musicVol = num(flags['music-vol'], 'music-vol');
  if (musicVol !== undefined) effects.musicVolume = musicVol;
  if (Object.keys(effects).length) o.effects = effects;

  if (typeof flags.encoder === 'string') {
    if (!['auto', 'cpu', 'nvenc', 'qsv', 'amf', 'videotoolbox'].includes(flags.encoder)) {
      throw new Error('--encoder must be auto, cpu, nvenc, qsv, amf or videotoolbox');
    }
    o.encoder = flags.encoder as EncoderChoice;
  }

  if (flags['no-hook']) o.hook = false;
  if (flags['no-header']) o.header = false;
  if (flags['dry-run']) o.dryRun = true;
  if (flags['keep-temp']) o.keepTemp = true;

  const hooks: PipelineOptions['hooks'] = {};
  if (typeof flags.webhook === 'string') hooks.webhookUrl = flags.webhook;
  if (typeof flags['discord-webhook'] === 'string') hooks.discordWebhookUrl = flags['discord-webhook'];
  if (typeof flags['on-clip'] === 'string') hooks.onClipCommand = flags['on-clip'];
  if (Object.keys(hooks).length) o.hooks = hooks;

  return o;
}

function finalizeOptions(o: PipelineOptions): PipelineOptions {
  const minLen = Math.min(o.minLen, o.targetLen);
  const maxLen = Math.max(o.maxLen, o.targetLen);
  if (minLen > maxLen) throw new Error('--min is larger than --max');
  return { ...o, minLen, maxLen };
}

async function cmdCheck() {
  const ff = await commandWorks(FFMPEG, ['-version']);
  let hasAss = false;
  if (ff) {
    const { stdout } = await run(FFMPEG, ['-hide_banner', '-filters']).catch(() => ({ stdout: '' }));
    hasAss = /\bass\b/.test(stdout);
  }
  const enc = ff ? await detectVideoEncoder() : null;
  const caps = await localCapabilities();
  const ytdlp = await commandWorks('yt-dlp');
  const hasConfig = fs.existsSync(path.resolve(DEFAULT_CONFIG_FILE));
  const row = (ok: boolean, name: string, extra: string) => console.log(`  ${ok ? '✔' : '✘'} ${name.padEnd(24)} ${extra}`);
  console.log('\nClipSnipe environment');
  row(ff, 'ffmpeg', ff ? FFMPEG : 'run npm install, or set FFMPEG_PATH');
  row(Boolean(enc), 'video encoder', enc ? `${enc.codec}${enc.id === 'cpu' ? ' (CPU fallback)' : ' (hardware accelerated)'}` : 'unavailable');
  row(hasAss, 'caption burn-in (libass)', hasAss ? '' : 'this ffmpeg build lacks libass; set FFMPEG_PATH to a full build');
  row(hasConfig, 'clipsnipe.config.json', hasConfig ? path.resolve(DEFAULT_CONFIG_FILE) : 'optional: run npm run init');
  row(ytdlp, 'yt-dlp (non-Twitch URLs)', ytdlp ? '' : 'optional: https://github.com/yt-dlp/yt-dlp');
  row(caps.whisper, 'Whisper ASR (opt-in)', caps.whisper ? 'enabled via --whisper' : 'optional (not needed for zero-AI mode)');
  row(caps.opencv, 'OpenCV facecam (opt-in)', caps.opencv ? 'enabled via --detect-cam' : 'optional (use --cam / config instead)');
  console.log('');
}

async function cmdInit() {
  const dest = path.resolve(DEFAULT_CONFIG_FILE);
  if (fs.existsSync(dest)) {
    throw new Error(`${DEFAULT_CONFIG_FILE} already exists at ${dest}`);
  }
  const starter: ClipSnipeConfig = {
    defaults: {
      outDir: 'clips',
      count: 5,
      targetLen: 30,
      minLen: 15,
      maxLen: 60,
      minScore: 0.25,
      layout: 'auto',
      subtitles: 'source',
      detectFacecam: false,
      encoder: 'auto',
      concurrency: 2,
    },
    watch: {
      everyMin: 15,
      backlog: 1,
      cooldownMin: 20,
      retentionDays: 14,
    },
    hooks: {
      webhookUrl: '',
      discordWebhookUrl: '',
      onClipCommand: '',
    },
    channels: [
      {
        login: 'xqc',
        layout: 'split',
        cam: { x: 0.12, y: 0.8, w: 0.25 },
        skipGames: ['Just Chatting'],
      },
    ],
  };
  await fs.promises.writeFile(dest, JSON.stringify(starter, null, 2) + '\n', 'utf8');
  log.step(`Created ${dest}`);
  log.info('Edit channels/cam presets and run: npm run watch -- --once');
}

interface WatchState {
  processed: Record<string, { at: string; ok: boolean; attempts: number }>;
}

async function cmdWatch(
  channels: ChannelConfig[],
  config: ClipSnipeConfig,
  cliOverrides: Partial<PipelineOptions>,
  watchOpts: { everyMin: number; backlog: number; cooldownMin: number; retentionDays: number; once: boolean }
) {
  const baseOpts = finalizeOptions(mergePipelineOptions(DEFAULT_OPTIONS, config, undefined, cliOverrides));
  const stateFile = path.resolve(baseOpts.outDir, '.clipsnipe-state.json');
  await fs.promises.mkdir(path.dirname(stateFile), { recursive: true });
  const load = (): WatchState => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')) as WatchState;
    } catch {
      return { processed: {} };
    }
  };
  const save = (s: WatchState) => fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
  const firstRun = new Set(channels.map((c) => c.login));

  log.step(
    `Watching ${channels.map((c) => c.login).join(', ')} (${watchOpts.once ? 'single pass' : `every ${watchOpts.everyMin} min`}, cooldown ${watchOpts.cooldownMin}m)`
  );

  for (; ;) {
    for (const ch of channels) {
      const login = ch.login;
      try {
        const watchSource = config.watch?.source ?? 'vods';
        if (watchSource === 'clips') {
          const clipPeriod = config.watch?.clipPeriod ?? 'LAST_DAY';
          const minViews = config.watch?.minViews ?? 0;
          const limit = ch.count ?? config.defaults?.count ?? 5;
          const state = load();
          const clips = await getChannelClips(login, { period: clipPeriod, count: Math.max(20, limit * 3), minViews });
          const todo = clips
            .filter((c) => !state.processed[`clip:${c.slug}`]?.ok && (state.processed[`clip:${c.slug}`]?.attempts ?? 0) < 3)
            .filter((c) => matchesGameFilter(c.game, ch))
            .slice(0, limit);
          for (const clip of todo) {
            const key = `clip:${clip.slug}`;
            const entry = state.processed[key] ?? { at: '', ok: false, attempts: 0 };
            const runOpts = finalizeOptions(mergePipelineOptions(DEFAULT_OPTIONS, config, ch, { ...cliOverrides, count: 1 }));
            log.step(`Grabbing clip from ${login}: "${clip.title}" (${clip.views} views)`);
            try {
              await runPipeline(clip.url, runOpts);
              state.processed[key] = { at: new Date().toISOString(), ok: true, attempts: entry.attempts + 1 };
            } catch (err) {
              log.warn(`failed: ${(err as Error).message}`);
              state.processed[key] = { at: new Date().toISOString(), ok: false, attempts: entry.attempts + 1 };
            }
            save(state);
          }
          continue;
        }
        const vods = (await getRecentVods(login, 10)).filter((v) => v.status !== 'RECORDING');
        const state = load();
        const limit = firstRun.has(login) ? watchOpts.backlog : vods.length;
        firstRun.delete(login);
        const todo = vods
          .slice(0, Math.max(limit, 0))
          .filter((v) => !state.processed[v.id]?.ok && (state.processed[v.id]?.attempts ?? 0) < 3);
        // VODs older than the backlog window are marked seen so they aren't picked up later
        for (const v of vods.slice(limit)) state.processed[v.id] ??= { at: new Date().toISOString(), ok: true, attempts: 0 };
        save(state);

        const cooldown = ch.cooldownMin ?? watchOpts.cooldownMin;
        for (const v of todo.reverse()) {
          const readiness = isVodReady(v, cooldown);
          if (!readiness.ready) {
            log.info(`${login} VOD ${v.id} ended recently — waiting ${readiness.waitMin}m for community clips`);
            continue;
          }
          if (!matchesGameFilter(v.game, ch)) {
            log.info(`${login} VOD ${v.id} skipped (category "${v.game || 'none'}" filtered out)`);
            state.processed[v.id] = { at: new Date().toISOString(), ok: true, attempts: 0 };
            save(state);
            continue;
          }

          log.step(`New VOD from ${login}: ${v.id} "${v.title}"`);
          const entry = state.processed[v.id] ?? { at: '', ok: false, attempts: 0 };
          const runOpts = finalizeOptions(mergePipelineOptions(DEFAULT_OPTIONS, config, ch, cliOverrides));
          try {
            await runPipeline(`https://www.twitch.tv/videos/${v.id}`, runOpts);
            state.processed[v.id] = { at: new Date().toISOString(), ok: true, attempts: entry.attempts + 1 };
          } catch (err) {
            log.warn(`failed: ${(err as Error).message}`);
            state.processed[v.id] = { at: new Date().toISOString(), ok: false, attempts: entry.attempts + 1 };
          }
          save(state);
        }
      } catch (err) {
        log.warn(`${login}: ${(err as Error).message}`);
      }
    }

    if (watchOpts.retentionDays > 0) {
      const removed = await pruneOldClips(baseOpts.outDir, watchOpts.retentionDays);
      if (removed.length) log.info(`pruned ${removed.length} clip folder${removed.length > 1 ? 's' : ''} older than ${watchOpts.retentionDays}d`);
    }

    if (watchOpts.once) {
      log.step('Watch pass complete (--once)');
      return;
    }
    log.info(`next check at ${new Date(Date.now() + watchOpts.everyMin * 60000).toLocaleTimeString()}`);
    await new Promise((r) => setTimeout(r, watchOpts.everyMin * 60000));
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  if (!cmd || cmd === 'help' || flags.help) {
    console.log(HELP);
    return;
  }
  if (cmd === 'check') return cmdCheck();
  if (cmd === 'init') return cmdInit();

  const { config, filePath } = loadConfig(typeof flags.config === 'string' ? flags.config : undefined);
  if (filePath) log.info(`loaded config: ${filePath}`);
  const cliOverrides = parseCliOverrides(flags);

  if (cmd === 'prune') {
    const root = path.resolve(positional[0] ?? config.defaults?.outDir ?? 'clips');
    const minRating = num(flags['min-rating'], 'min-rating') ?? config.defaults?.minRating ?? DEFAULT_MIN_RATING;
    const apply = Boolean(flags.yes);
    const entries = pruneLibrary(root, { minRating, apply, includeManual: Boolean(flags['include-manual']), includeCandidates: Boolean(flags['include-candidates']) });
    for (const e of [...entries].sort((a, b) => b.rating - a.rating)) {
      const rel = path.relative(root, path.join(e.dir, e.file));
      console.log(`  ${e.rating.toFixed(1).padStart(4)}  ${e.keep ? 'keep  ' : apply ? 'DELETED' : 'delete'}  ${rel}  (${e.notes.join('; ')})`);
    }
    const drop = entries.filter((e) => !e.keep).length;
    console.log(`
${entries.length - drop} kept, ${drop} ${apply ? 'deleted' : 'would be deleted — re-run with --yes to delete'} (min rating ${minRating}/10)`);
    return;
  }

  if (cmd === 'run') {
    if (!positional[0]) throw new Error('Give a source, e.g. npm run clip -- twitch.tv/videos/123456789');
    const tw = parseTwitchInput(positional[0]);
    const chPreset = tw?.kind === 'channel' ? findChannelConfig(config, tw.login) : undefined;
    const o = finalizeOptions(mergePipelineOptions(DEFAULT_OPTIONS, config, chPreset, cliOverrides));
    const results = await runPipeline(positional[0], o);
    console.log('');
    for (const r of results) console.log(`  ${r.rank}. ${r.title}${r.file ? `\n     ${r.file}` : ''}${r.sourceLink ? `\n     ${r.sourceLink}` : ''}`);
    return;
  }

  if (cmd === 'watch') {
    const configChannels = normalizeChannels(config);
    const channels: ChannelConfig[] = positional.length
      ? positional.map((raw) => {
        const login = normalizeLogin(raw);
        return findChannelConfig(config, login) ?? { login };
      })
      : configChannels;

    if (!channels.length) {
      throw new Error('Give one or more channels (e.g. npm run watch -- xqc) or add channels to clipsnipe.config.json (npm run init).');
    }

    return cmdWatch(channels, config, cliOverrides, {
      everyMin: num(flags.every, 'every') ?? config.watch?.everyMin ?? 15,
      backlog: num(flags.backlog, 'backlog') ?? config.watch?.backlog ?? 1,
      cooldownMin: num(flags.cooldown, 'cooldown') ?? config.watch?.cooldownMin ?? 20,
      retentionDays: num(flags['retention-days'], 'retention-days') ?? config.watch?.retentionDays ?? 0,
      once: Boolean(flags.once),
    });
  }

  if (cmd === 'live') {
    if (!positional[0]) throw new Error('Give a live Twitch channel, e.g. npm run live -- xqc');
    const login = normalizeLogin(positional[0]);
    const chPreset = findChannelConfig(config, login);
    const o = finalizeOptions(mergePipelineOptions(DEFAULT_OPTIONS, config, chPreset, cliOverrides));
    const session = new LiveSession(login, {
      ...o,
      spikeMultiplier: num(flags.spike, 'spike') ?? 3.0,
      clipCooldownSec: num(flags['clip-cooldown'], 'clip-cooldown') ?? 45,
      triggerWords: typeof flags.triggers === 'string' ? flags.triggers.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      triggerMinUsers: num(flags['trigger-users'], 'trigger-users'),
      minQualityScore: num(flags['min-quality'], 'min-quality'),
      visualTrigger: !flags['no-visual'],
    });
    await session.start();
    log.step(`Live Sniper active on twitch.tv/${login} (Ctrl+C to stop)`);
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        session.stop();
        resolve();
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
    return;
  }

  throw new Error(`Unknown command "${cmd}". Use live, run, watch, prune, init or check.`);
}

main().catch((err) => {
  console.error(`\n✘ ${(err as Error).message}`);
  process.exit(1);
});
