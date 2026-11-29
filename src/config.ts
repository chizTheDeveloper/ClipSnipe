/**
 * Declarative config loader (clipsnipe.config.json), per-channel presets,
 * post-stream cooldown checks, game filtering, and retention cleanup.
 */
import type { AutoEnhanceConfig } from './enhance.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { HookConfig } from './hooks.ts';
import type { CaptionStyle } from './captions.ts';
import type { PipelineOptions, SubtitleMode } from './pipeline.ts';
import type { EffectsConfig, EncoderChoice } from './render.ts';
import type { VodInfo } from './twitch.ts';
import { type ClipStyle, STYLE_PRESETS, isClipStyle } from './style.ts';

export interface CamPreset {
  x: number;
  y: number;
  w: number;
}

export interface ChannelConfig {
  login: string;
  enabled?: boolean;
  layout?: 'auto' | 'split' | 'full' | 'blur-bg';
  /** Normalized facecam centre x, y and width — eliminates OpenCV face detection */
  cam?: CamPreset;
  count?: number;
  targetLen?: number;
  minLen?: number;
  maxLen?: number;
  minScore?: number;
  /** minimum 0–10 viral rating to keep a live clip (default 7, 0 = off) */
  minRating?: number;
  ratingFloor?: number;
  topPerHour?: number;
  subtitles?: SubtitleMode;
  captionStyle?: CaptionStyle;
  whisperModel?: string;
  language?: string;
  hook?: boolean;
  header?: boolean;
  detectFacecam?: boolean;
  effects?: EffectsConfig;
  /** clip style preset for this channel ("viral" / "standard"), overrides defaults.style */
  style?: ClipStyle;
  splitRatio?: number;
  /** Only clip VODs in these categories (case-insensitive) */
  allowGames?: string[];
  /** Skip VODs in these categories (case-insensitive) */
  skipGames?: string[];
  /** Minutes to wait after a VOD ends so community clips can accumulate */
  cooldownMin?: number;
}

export interface WatchConfig {
  everyMin?: number;
  backlog?: number;
  cooldownMin?: number;
  retentionDays?: number;
  /** 'clips' = grab top viewer-made Twitch clips for each channel; 'vods' = scan full VODs */
  source?: 'clips' | 'vods';
  /** time window for channel Twitch clips (default LAST_DAY) */
  clipPeriod?: 'LAST_DAY' | 'LAST_WEEK' | 'LAST_MONTH' | 'ALL_TIME';
  /** minimum view count when grabbing channel Twitch clips (default 0) */
  minViews?: number;
}

export interface ClipSnipeConfig {
  defaults?: {
    outDir?: string;
    count?: number;
    targetLen?: number;
    minLen?: number;
    maxLen?: number;
    minScore?: number;
    minRating?: number;
    ratingFloor?: number;
    topPerHour?: number;
    /** live: on no-facecam, quiet-chat streams, keep the stream's biggest gameplay moments (default true) */
    gameplayMode?: boolean;
    layout?: 'auto' | 'split' | 'full' | 'blur-bg';
    cam?: CamPreset;
    subtitles?: SubtitleMode;
    captionStyle?: CaptionStyle;
    whisperModel?: string;
    language?: string;
    hook?: boolean;
    header?: boolean;
    fps?: number;
    detectFacecam?: boolean;
    fullCamGames?: string[];
    encoder?: EncoderChoice;
    concurrency?: number;
    effects?: EffectsConfig;
    /** "viral" = Shorts preset: 50/50 split, 9–20s tight clips, seam captions, clean frame, Shorts titles */
    style?: ClipStyle;
    splitRatio?: number;
    captionWords?: number;
    captionPlacement?: 'auto' | 'seam';
    censor?: boolean;
    titleFormat?: 'transcript' | 'shorts';
    /** live: delete clips under the bar after a grace period unless you downloaded / rated / edited them */
    autoDelete?: { belowRating?: number; afterMin?: number } | false;
  };
  watch?: WatchConfig;
  hooks?: HookConfig;
  /** automatic subtitles / sound effects / music after every render */
  enhance?: AutoEnhanceConfig;
  channels?: Array<string | ChannelConfig>;
}

export const DEFAULT_CONFIG_FILE = 'clipsnipe.config.json';

export function normalizeLogin(raw: string): string {
  return raw.replace(/^.*twitch\.tv\//i, '').replace(/^@/, '').replace(/\/.*$/, '').trim().toLowerCase();
}

export function loadConfig(configPath?: string): { config: ClipSnipeConfig; filePath?: string } {
  const target = configPath ? path.resolve(configPath) : path.resolve(DEFAULT_CONFIG_FILE);
  if (!fs.existsSync(target)) {
    if (configPath) throw new Error(`Config file not found: ${target}`);
    return { config: {} };
  }
  const raw = fs.readFileSync(target, 'utf8');
  const parsed = JSON.parse(raw) as ClipSnipeConfig;
  return { config: parsed, filePath: target };
}

export function normalizeChannels(config: ClipSnipeConfig): ChannelConfig[] {
  return (config.channels ?? [])
    .map((entry) => (typeof entry === 'string' ? { login: normalizeLogin(entry) } : { ...entry, login: normalizeLogin(entry.login) }))
    .filter((c) => c.login.length > 0 && c.enabled !== false);
}

/** Per-channel framing/style preset, including channels that are not auto-watched (enabled: false). */
export function findChannelPreset(config: ClipSnipeConfig, login: string): ChannelConfig | undefined {
  const norm = normalizeLogin(login);
  return (config.channels ?? [])
    .map((entry) => (typeof entry === 'string' ? { login: normalizeLogin(entry) } : { ...entry, login: normalizeLogin(entry.login) }))
    .find((c) => c.login === norm);
}

export function findChannelConfig(config: ClipSnipeConfig, login: string): ChannelConfig | undefined {
  const norm = normalizeLogin(login);
  return normalizeChannels(config).find((c) => c.login === norm);
}

/** Merge global defaults → config.defaults → channel preset → explicit CLI overrides. */
export function mergePipelineOptions(
  base: PipelineOptions,
  config: ClipSnipeConfig,
  channel?: ChannelConfig,
  cliOverrides: Partial<PipelineOptions> = {}
): PipelineOptions {
  const d = config.defaults ?? {};
  // style preset = a layer of defaults under your own settings
  const style = cliOverrides.style ?? channel?.style ?? d.style ?? base.style ?? 'standard';
  const { effects: presetEffects, ...preset } = STYLE_PRESETS[isClipStyle(style) ? style : 'standard'];
  base = { ...base, ...preset, style, effects: { ...(base.effects ?? {}), ...(presetEffects ?? {}) } };
  const mergedHooks: HookConfig = {
    ...(base.hooks ?? {}),
    ...(config.hooks ?? {}),
    ...(cliOverrides.hooks ?? {}),
  };
  const mergedEffects: EffectsConfig = {
    ...(base.effects ?? {}),
    ...(d.effects ?? {}),
    ...(channel?.effects ?? {}),
    ...(cliOverrides.effects ?? {}),
  };
  return {
    ...base,
    ...stripUndefined(d),
    ...(channel ? stripUndefined({
      layout: channel.layout,
      cam: channel.cam,
      count: channel.count,
      targetLen: channel.targetLen,
      minLen: channel.minLen,
      maxLen: channel.maxLen,
      minScore: channel.minScore,
      minRating: channel.minRating,
      ratingFloor: channel.ratingFloor,
      topPerHour: channel.topPerHour,
      subtitles: channel.subtitles,
      captionStyle: channel.captionStyle,
      whisperModel: channel.whisperModel,
      language: channel.language,
      hook: channel.hook,
      header: channel.header,
      detectFacecam: channel.detectFacecam,
      splitRatio: channel.splitRatio,
    }) : {}),
    ...stripUndefined(cliOverrides),
    style,
    effects: mergedEffects,
    hooks: mergedHooks,
    autoEnhance: cliOverrides.autoEnhance ?? config.enhance,
  };
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** Returns true if a VOD passes the channel's allowGames / skipGames filters. */
export function matchesGameFilter(game: string, channel?: Pick<ChannelConfig, 'allowGames' | 'skipGames'>): boolean {
  const g = game.trim().toLowerCase();
  if (channel?.allowGames?.length) {
    const allowed = channel.allowGames.map((x) => x.trim().toLowerCase());
    if (!allowed.includes(g)) return false;
  }
  if (channel?.skipGames?.length) {
    const skipped = channel.skipGames.map((x) => x.trim().toLowerCase());
    if (skipped.includes(g)) return false;
  }
  return true;
}

/**
 * Checks whether a finished VOD has waited past the post-stream cooldown window
 * so community clips have time to accumulate before scoring.
 */
export function isVodReady(vod: Pick<VodInfo, 'createdAt' | 'lengthSec' | 'status'>, cooldownMin: number, nowMs = Date.now()): { ready: boolean; waitMin: number } {
  if (vod.status === 'RECORDING') return { ready: false, waitMin: cooldownMin };
  if (cooldownMin <= 0) return { ready: true, waitMin: 0 };
  const startedMs = Date.parse(vod.createdAt);
  if (!Number.isFinite(startedMs)) return { ready: true, waitMin: 0 };
  const endedMs = startedMs + Math.max(0, vod.lengthSec) * 1000;
  const readyAt = endedMs + cooldownMin * 60_000;
  if (nowMs >= readyAt) return { ready: true, waitMin: 0 };
  return { ready: false, waitMin: Math.ceil((readyAt - nowMs) / 60_000) };
}

/**
 * Deletes rendered clip directories older than `retentionDays` inside `outDir`.
 * Expects the standard `<outDir>/<channel>/<vod-or-name>/` layout.
 */
export async function pruneOldClips(outDir: string, retentionDays: number, nowMs = Date.now()): Promise<string[]> {
  if (retentionDays <= 0) return [];
  const root = path.resolve(outDir);
  if (!fs.existsSync(root)) return [];

  const cutoffMs = nowMs - retentionDays * 86_400_000;
  const removed: string[] = [];
  const channels = await fs.promises.readdir(root, { withFileTypes: true });
  for (const ch of channels) {
    if (!ch.isDirectory() || ch.name.startsWith('.')) continue;
    const chDir = path.join(root, ch.name);
    const items = await fs.promises.readdir(chDir, { withFileTypes: true });
    for (const item of items) {
      if (!item.isDirectory()) continue;
      const itemDir = path.join(chDir, item.name);
      const manifestPath = path.join(itemDir, 'clips.json');
      let tsMs = (await fs.promises.stat(itemDir)).mtimeMs;
      if (fs.existsSync(manifestPath)) {
        try {
          const parsed = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as { createdAt?: string };
          const parsedTs = parsed.createdAt ? Date.parse(parsed.createdAt) : NaN;
          if (Number.isFinite(parsedTs)) tsMs = parsedTs;
        } catch {
          // fall back to directory mtime
        }
      }
      if (tsMs < cutoffMs) {
        await fs.promises.rm(itemDir, { recursive: true, force: true });
        removed.push(itemDir);
      }
    }
    const remaining = await fs.promises.readdir(chDir);
    if (remaining.length === 0) await fs.promises.rmdir(chDir).catch(() => undefined);
  }
  return removed;
}
