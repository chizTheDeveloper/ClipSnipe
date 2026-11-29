/**
 * Real-time Live Stream Sniper (zero API keys, zero AI by default).
 *
 * 1. Connects to the channel's live HLS stream with FFmpeg (`-c copy`) into a ~2-min rolling buffer.
 * 2. Connects anonymously to Twitch IRC WebSocket (`justinfan`) to monitor live chat speed & hype.
 * 3. When chat spikes above baseline (or on manual trigger), grabs the last N seconds from the
 *    rolling buffer and renders a 9:16 short immediately with layout, FX, captions, and hooks.
 */
export type { ChatReaction } from './chat-reaction.ts';
import { type ChatReaction, chatReactionOf } from './chat-reaction.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { FFMPEG, log, probeVideo, run } from './proc.ts';
import { type LiveStreamInfo, getChannelEmotes, getLivePlaylists, getLiveStream, isHypeMessage } from './twitch.ts';
import { type ClipResult, type PipelineOptions } from './pipeline.ts';
import { type Layout, camBoxAroundFace, captionYFor, decideLayout, isFullCamGame, splitPanes, withSplitRatio } from './layout.ts';
import { autoHeader, buildAss, buildSrt, groupLines, maskSlurs, shortsTitle, snapToWords, speechExcitement } from './captions.ts';
import { reactionCue } from './style.ts';
import { type FaceSample, analyzeExpressions, detectFaces, localCapabilities, transcribe, type Word } from './local-ml.ts';
import { MOUTH_CLOSED, faceBaseline, faceNorm, faceReactionTrack, mouthOpenNear, reactionMoment, sliceSamples, summarizeFace, type FaceSummary } from './face.ts';
import { type ReactionKind, cutSeconds, editDuration, isTrivial, mapTime, mapWords, planEdit } from './edit.ts';
import { type CandidateLog, logCandidate, readFeedback, readLabels } from './labels.ts';
import { HEADER_Y, extractFrame, extractWav, hasHeaderLogo, renderClip } from './render.ts';
import { hasHooks, runClipHooks } from './hooks.ts';
import { autoEnhanceClip } from './enhance.ts';
import { loudnessPerSecond, visualActivity } from './loudness.ts';
import { median, quantile, smartTrimFromLoudness, tightWindow } from './scoring.ts';
import {
  DEFAULT_MIN_RATING,
  DEFAULT_RATING_FLOOR,
  DEFAULT_TOP_PER_HOUR,
  FACE_REACTED,
  GAMEPLAY_HISTORY,
  GAMEPLAY_MAX_CHAT_WEIGHT,
  GAMEPLAY_MIN_HISTORY,
  GAMEPLAY_PASS_PCT,
  audienceProfile,
  deleteClipFiles,
  gameIntensity,
  percentileOf,
  rateClip,
  wordsSaidByStreamer,
  rateGameplay,
  startleFrom,
} from './rating.ts';

export interface LiveDetectorOptions {
  /** chat speed multiplier / Z-score sensitivity above rolling baseline to trigger a clip (default 3.0) */
  spikeMultiplier: number;
  /** minimum messages in the last 3 seconds to avoid false triggers on dead chats (default 6) */
  minBurstMsgs: number;
  /** minimum seconds between auto-triggered clips (default 45) */
  clipCooldownSec: number;
  /** warmup seconds before auto-triggering so a baseline can form (default 15) */
  warmupSec: number;
  /** chat trigger words/phrases (case-insensitive) that auto-clip the last 90s when enough viewers say them */
  triggerWords: string[];
  /** minimum unique viewers saying a trigger word within triggerWindowSec to fire (default 2) */
  triggerMinUsers: number;
  /** rolling window in seconds for counting trigger word hits (default 6) */
  triggerWindowSec: number;
  /** standalone live audio spike threshold in dB above rolling baseline (default 11 dB) */
  audioSpikeDb: number;
  /** enable visual motion & scene-change detection from live video frames (default true) */
  visualTrigger: boolean;
  /** seconds without any capture before trigger bars relax ~30% (default 600; quiet streams still get candidates) */
  droughtSec: number;
}

export const DEFAULT_LIVE_DETECTOR: LiveDetectorOptions = {
  spikeMultiplier: 3.0,
  minBurstMsgs: 6,
  clipCooldownSec: 45,
  warmupSec: 15,
  triggerWords: ['clip it', 'clipped', 'clip that', 'clip this'],
  triggerMinUsers: 2,
  triggerWindowSec: 6,
  audioSpikeDb: 11,
  visualTrigger: true,
  droughtSec: 600,
};

const IGNORED_BOTS = new Set(['nightbot', 'streamelements', 'fossabot', 'moobot', 'streamlabs', 'wizebot']);
const COMMON_HYPE_TOKENS = new Set([
  'lul', 'lulw', 'kekw', 'omegalul', 'lmao', 'lmfao', 'icant', 'pog', 'pogu', 'poggers',
  'monkas', 'monkaw', 'clueless', 'aware', 'xdd', 'caught', 'cinema', 'aintnoway', 'catjam', 'w', 'ww', 'www',
]);

interface SecBucket {
  sec: number;
  count: number;
  users: Set<string>;
  hype: number;
  emotes: Map<string, number>;
}

interface TriggerHit {
  sec: number;
  user: string;
  word: string;
}

export interface LiveEvaluation {
  trigger: boolean;
  rate: number;
  uniqueRate: number;
  baseline: number;
  hypeRatio: number;
  topEmote: string;
  emoteConcentration: number;
  audioDeltaDb: number;
  visualMotion: number;
  visualMult: number;
  visualCut: number;
  zScore: number;
  cusum: number;
  reason: string;
  isTriggerWord: boolean;
  /** an automatic trigger that was dropped because it came right after an alert burst (subs, gifts, raid, cheers) */
  alertSkip?: string;
}

/** Deterministic multimodal (unique-chatter Z-Score + CUSUM + 7TV/BTTV emote concentration + live audio + visual motion) detector. */
export type SlotDecision = { keep: true; evict?: ClipResult } | { keep: false; why: string };

/**
 * Best-of-hour slots for a clip rated under the bar. `existing` = clips still on disk. Over the last hour at
 * most `perHour` clips are kept; 7+ and manual clips hold their slots, and a new candidate either takes a
 * free slot or replaces the weakest candidate if it beats it.
 */
export function bestOfHourSlot(
  existing: ClipResult[],
  rating: number,
  o: { floor: number; perHour: number; minRating: number },
  nowMs: number
): SlotDecision {
  if (rating < o.floor) return { keep: false, why: `< floor ${o.floor}` };
  if (o.perHour <= 0) return { keep: false, why: `< ${o.minRating}` };
  const recent = existing.filter((c) => (c.createdAtMs ?? 0) >= nowMs - 3600_000);
  const held = recent.filter((c) => c.candidate).sort((a, b) => (a.rating ?? 0) - (b.rating ?? 0));
  const fixed = recent.length - held.length;
  if (o.perHour - fixed - held.length > 0) return { keep: true };
  const weakest = held[0];
  if (weakest && rating > (weakest.rating ?? 0)) return { keep: true, evict: weakest };
  return {
    keep: false,
    why: weakest ? `this hour's best ${o.perHour} already rate ≥ ${weakest.rating}` : `this hour's ${o.perHour} slots taken by 7+ clips`,
  };
}


/**
 * Stream alerts from chat: Twitch USERNOTICE events (subs, gifts, raids) and cheers, plus alert-bot announcements.
 * Weight ≈ how much chat / sound / on-screen noise the alert makes. null = not an alert.
 */
export function alertFromIrc(line: string): { kind: string; weight: number } | null {
  const tags = line.startsWith('@') ? line.slice(1, line.indexOf(' ')) : '';
  const tag = (k: string) => new RegExp(`(?:^|;)${k}=([^;]*)`).exec(tags)?.[1] ?? '';
  if (/ USERNOTICE #/.test(line)) {
    const id = tag('msg-id');
    if (/^(?:sub|resub|extendsub|primepaidupgrade|giftpaidupgrade|anongiftpaidupgrade)$/.test(id)) return { kind: 'sub', weight: 1 };
    if (/^(?:subgift|anonsubgift)$/.test(id)) return { kind: 'gift', weight: 1 };
    if (id === 'raid') return { kind: 'raid', weight: Math.min(50, 5 + (Number(tag('msg-param-viewerCount')) || 0) / 20) };
    if (/^(?:bitsbadgetier|charitydonation)$/.test(id)) return { kind: 'cheer', weight: 2 };
    return null;
  }
  const bits = Number(tag('bits'));
  if (/ PRIVMSG #/.test(line) && bits > 0) return { kind: 'cheer', weight: Math.min(20, Math.max(0.5, bits / 100)) };
  const m = line.match(/(?:^|\s):([^!\s]+)![^\s]+ PRIVMSG #[^\s]+ :(.+)$/);
  if (m && IGNORED_BOTS.has(m[1].toLowerCase()) && ALERT_BOT_RE.test(m[2])) return { kind: 'bot alert', weight: 1 };
  return null;
}
const ALERT_BOT_RE = /\b(?:just )?(?:re)?subscribed\b|\bgift(?:ed|ing)\b|\braid(?:ed|ing)?\b|\bcheered\b|\bdonat(?:ed|ion)\b|\btipped\b|\bfollow(?:ed|ing)\b/i;

export class LiveChatDetector {
  private buckets = new Map<number, SecBucket>();
  private audioDb = new Map<number, number>();
  private visual = new Map<number, { motion: number; cut: number }>();
  private emotes = new Set<string>(COMMON_HYPE_TOKENS);
  private triggerHits: TriggerHit[] = [];
  /** last ~5 min of chat, for judging how chat reacted *after* a moment */
  private msgLog: Array<{ sec: number; user: string; text: string }> = [];
  private triggerRes: Array<{ word: string; re: RegExp }>;
  private startedSec: number | null = null;
  private lastTriggerSec = -Infinity;
  private cusum = 0;
  private lastEvalSec = -Infinity;
  readonly opts: LiveDetectorOptions;

  constructor(opts: Partial<LiveDetectorOptions> = {}) {
    this.opts = { ...DEFAULT_LIVE_DETECTOR, ...opts };
    this.triggerRes = (this.opts.triggerWords ?? [])
      .map((w) => w.trim())
      .filter(Boolean)
      .map((word) => {
        const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = /^[a-z0-9]/i.test(word) && /[a-z0-9]$/i.test(word) ? new RegExp(`\\b${esc}\\b`, 'i') : new RegExp(esc, 'i');
        return { word, re };
      });
  }

  /** Different people who chatted in the last `windowSec` (default 5 min): the stream's active audience. */
  activeChatters(nowSec: number, windowSec = 300): number {
    return new Set(this.msgLog.filter((m) => m.sec >= nowSec - windowSec && m.sec <= nowSec).map((m) => m.user)).size;
  }

  /**
   * How chat reacted between `fromSec` and `toSec`: unique people laughing / shocked / asking for a clip,
   * compared with how many different people normally chat per second over the 2 minutes before.
   */
  chatReaction(fromSec: number, toSec: number): ChatReaction {
    return chatReactionOf(this.msgLog, fromSec, toSec);
  }


  /** Merge channel + global 7TV/BTTV emotes into the detector's vocabulary. */
  setEmotes(names: Iterable<string>): void {
    for (const n of names) {
      const t = n.trim().toLowerCase();
      if (t.length >= 2) this.emotes.add(t);
    }
  }

  /** Feed live RMS dBFS measured from an incoming 2s HLS segment. */
  recordAudioDb(db: number, nowSec: number): void {
    if (!Number.isFinite(db)) return;
    const s = Math.floor(nowSec);
    if (this.startedSec === null) this.startedSec = s;
    const prev = this.audioDb.get(s);
    this.audioDb.set(s, prev === undefined ? db : Math.max(prev, db));
    // ~20 min of history: the stream's own "loud" level is judged against it
    if (this.audioDb.size > 1300) {
      const cutoff = s - 1200;
      for (const k of this.audioDb.keys()) if (k < cutoff) this.audioDb.delete(k);
    }
  }

  /** Feed live visual motion (mafd) and scene-cut score from an incoming 2s HLS segment. */
  recordVisual(motion: number, peakCut: number, nowSec: number): void {
    if (!Number.isFinite(motion) || !Number.isFinite(peakCut)) return;
    const s = Math.floor(nowSec);
    if (this.startedSec === null) this.startedSec = s;
    const prev = this.visual.get(s);
    this.visual.set(s, {
      motion: prev ? Math.max(prev.motion, motion) : motion,
      cut: prev ? Math.max(prev.cut, peakCut) : peakCut,
    });
    if (this.visual.size > 200) {
      const cutoff = s - 180;
      for (const k of this.visual.keys()) if (k < cutoff) this.visual.delete(k);
    }
  }

  recordMessage(text: string, nowSec: number, username = ''): { matchedTrigger?: string; uniqueCount: number; needed: number } {
    const user = username.trim().toLowerCase();
    if (user && IGNORED_BOTS.has(user)) return { uniqueCount: 0, needed: this.opts.triggerMinUsers };

    const s = Math.floor(nowSec);
    if (this.startedSec === null) this.startedSec = s;

    this.msgLog.push({ sec: nowSec, user: user || `anon-${this.msgLog.length}`, text });
    if (this.msgLog.length > 4000 || (this.msgLog.length > 50 && this.msgLog[0].sec < nowSec - 300)) {
      this.msgLog = this.msgLog.filter((m) => m.sec >= nowSec - 300);
    }

    // Check trigger words first (allows explicit !commands if configured in triggerWords)
    let matchedTrigger: string | undefined;
    for (const { word, re } of this.triggerRes) {
      if (re.test(text)) {
        matchedTrigger = word;
        this.triggerHits.push({ sec: s, user: user || `anon-${this.triggerHits.length}`, word });
        break;
      }
    }
    if (this.triggerHits.length > 100) {
      const cut = s - Math.max(30, this.opts.triggerWindowSec * 2);
      this.triggerHits = this.triggerHits.filter((h) => h.sec >= cut);
    }

    const winStart = s - this.opts.triggerWindowSec;
    const uniqueCount = matchedTrigger
      ? new Set(this.triggerHits.filter((h) => h.sec >= winStart && h.sec <= s).map((h) => h.user)).size
      : 0;

    // Ignore generic !commands from general speed/hype baseline
    if (/^\s*![a-z0-9_]+/i.test(text)) return { matchedTrigger, uniqueCount, needed: Math.max(1, this.opts.triggerMinUsers || 1) };

    const b = this.buckets.get(s) ?? { sec: s, count: 0, users: new Set<string>(), hype: 0, emotes: new Map<string, number>() };
    b.count += 1;
    b.users.add(user || `anon-${b.count}`);

    let hasEmote = false;
    const seenInMsg = new Set<string>();
    for (const rawTok of text.split(/\s+/)) {
      const tok = rawTok.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '').toLowerCase();
      if (tok.length >= 2 && this.emotes.has(tok) && !seenInMsg.has(tok)) {
        seenInMsg.add(tok);
        hasEmote = true;
        b.emotes.set(tok, (b.emotes.get(tok) ?? 0) + 1);
      }
    }
    if (hasEmote || isHypeMessage(text)) b.hype += 1;
    this.buckets.set(s, b);

    if (this.buckets.size > 200) {
      const cutoff = s - 180;
      for (const k of this.buckets.keys()) if (k < cutoff) this.buckets.delete(k);
    }
    return { matchedTrigger, uniqueCount, needed: Math.max(1, this.opts.triggerMinUsers || 1) };
  }

  evaluate(nowSec: number): LiveEvaluation {
    const s = Math.floor(nowSec);
    if (this.startedSec === null) this.startedSec = s;

    // Recent 3-second window: message count, unique chatters, hype, emote concentration
    let recentCount = 0;
    let recentHype = 0;
    const recentUsers = new Set<string>();
    const recentEmotes = new Map<string, number>();
    for (let t = s - 2; t <= s; t++) {
      const b = this.buckets.get(t);
      if (b) {
        recentCount += b.count;
        recentHype += b.hype;
        for (const u of b.users) recentUsers.add(u);
        for (const [em, c] of b.emotes) recentEmotes.set(em, (recentEmotes.get(em) ?? 0) + c);
      }
    }
    const rate = recentCount / 3;
    const uniqueRate = recentUsers.size / 3;
    const hypeRatio = recentCount > 0 ? recentHype / recentCount : 0;

    let topEmote = '';
    let topEmoteCount = 0;
    for (const [em, c] of recentEmotes) {
      if (c > topEmoteCount) {
        topEmoteCount = c;
        topEmote = em;
      }
    }
    const emoteConcentration = recentUsers.size > 0 ? Math.min(1, topEmoteCount / recentUsers.size) : 0;

    // Rolling baseline over [s-120 .. s-4] using unique chatters/sec
    const histUnique: number[] = [];
    const histMsg: number[] = [];
    const spanStart = Math.max(this.startedSec, s - 120);
    for (let t = spanStart; t <= s - 4; t++) {
      const b = this.buckets.get(t);
      histUnique.push(b ? b.users.size : 0);
      histMsg.push(b ? b.count : 0);
    }
    const uMean = histUnique.length ? histUnique.reduce((a, b) => a + b, 0) / histUnique.length : 0;
    const uVar = histUnique.length ? histUnique.reduce((a, b) => a + (b - uMean) ** 2, 0) / histUnique.length : 0;
    const uStd = Math.max(0.5, Math.sqrt(uVar));
    const med = histMsg.length ? median(histMsg) : 0;
    const mean = histMsg.length ? histMsg.reduce((a, b) => a + b, 0) / histMsg.length : 0;
    const baseline = Math.max(0.5, Number.isFinite(med) ? Math.max(med, mean * 0.8) : mean);
    const uBaseline = Math.max(0.5, uMean);

    const zScore = (uniqueRate - uMean) / uStd;
    // Update upper CUSUM once per second to detect sustained hype buildups
    if (s > this.lastEvalSec) {
      this.lastEvalSec = s;
      const slack = 0.5 * uStd;
      this.cusum = Math.max(0, this.cusum + (uniqueRate - uMean - slack));
      if (this.cusum > uStd * 12) this.cusum = uStd * 12;
    }

    // Live audio baseline & delta (if segments have been measured)
    let recentAudioMax = -Infinity;
    for (let t = s - 5; t <= s; t++) {
      const db = this.audioDb.get(t);
      if (db !== undefined && db > recentAudioMax) recentAudioMax = db;
    }
    const audioHist: number[] = [];
    for (let t = spanStart; t <= s - 6; t++) {
      const db = this.audioDb.get(t);
      if (db !== undefined) audioHist.push(db);
    }
    const audioBaseline = audioHist.length >= 4 ? median(audioHist) : NaN;
    const hasAudio = Number.isFinite(recentAudioMax) && Number.isFinite(audioBaseline);
    const audioDeltaDb = hasAudio ? recentAudioMax - audioBaseline : 0;
    // "Normal talking" level: the median is dragged down by quiet stretches, so ordinary chatter
    // reads as +5–10 dB over it. A reaction (yelling, laughing, gunfire) has to beat the 75th percentile.
    const talkLevel = audioHist.length >= 4 ? quantile(audioHist, 0.75) : NaN;
    const overTalkDb = hasAudio && Number.isFinite(talkLevel) ? recentAudioMax - talkLevel : 0;
    // …and stay up for more than one 2s segment (a door slam or one loud word isn't a moment)
    let loudSegs = 0;
    if (Number.isFinite(talkLevel)) for (let t = s - 6; t <= s; t++) if ((this.audioDb.get(t) ?? -Infinity) >= talkLevel + 3) loudSegs++;
    const isSilentAudio = hasAudio && recentAudioMax < -42 && audioDeltaDb < 1.5;

    // Live visual motion & scene-cut baseline (from incoming 2s video segments)
    let recentMotionMax = -Infinity;
    let recentCutMax = -Infinity;
    const recentMotions: number[] = [];
    for (let t = s - 5; t <= s; t++) {
      const v = this.visual.get(t);
      if (v) {
        recentMotions.push(v.motion);
        if (v.motion > recentMotionMax) recentMotionMax = v.motion;
        if (v.cut > recentCutMax) recentCutMax = v.cut;
      }
    }
    const visHist: number[] = [];
    for (let t = spanStart; t <= s - 6; t++) {
      const v = this.visual.get(t);
      if (v) visHist.push(v.motion);
    }
    const visBaseline = visHist.length >= 4 ? median(visHist) : NaN;
    const visFloor = Math.max(1.5, Number.isFinite(visBaseline) ? visBaseline : 0);
    // Sustained action = 2+ recent segments each well above this stream's own normal motion
    // (real 1080p gameplay at 160x90/3fps tops out around mafd 10-15, so absolute thresholds are unreachable)
    const actionSegments = recentMotions.filter((m) => m >= 6 && m / visFloor >= 4).length;
    const hasVisual = Number.isFinite(recentMotionMax) && Number.isFinite(visBaseline);
    const visualMotion = Number.isFinite(recentMotionMax) ? recentMotionMax : 0;
    const visualCut = Number.isFinite(recentCutMax) ? recentCutMax : 0;
    const visualMult = hasVisual ? recentMotionMax / visFloor : 1;
    // Static BRB / Starting Soon / paused menu detector
    const isStaticScreen = hasVisual && recentMotionMax < 0.6 && recentCutMax < 1.5;

    const warmedUp = s - this.startedSec >= this.opts.warmupSec;
    const cooledDown = s - this.lastTriggerSec >= this.opts.clipCooldownSec;
    const mult = uniqueRate / uBaseline;

    // Loudness gates are relative to THIS stream: a quiet mic / low mix never reaches -18 dB, so "loud" also
    // means the top 3% of its own last 20 minutes (once we have ~2 min of history).
    const longHist: number[] = [];
    for (const [t, db] of this.audioDb) if (t >= s - 1200 && t <= s - 6) longHist.push(db);
    const ownLoud = longHist.length >= 60 ? quantile(longHist, 0.97) : Infinity;
    const loudGate = Math.min(-18, ownLoud);
    const actionLoudGate = Math.min(-24, ownLoud - 3);
    // Dry spell: nothing captured for 10 min → relax the bars ~30% until something is. The 0–10 rating and
    // best-of-hour slots still decide what's kept, so a looser trigger only costs a little GPU.
    const drought = warmedUp && s - Math.max(this.lastTriggerSec, this.startedSec) >= this.opts.droughtSec;
    const relax = drought ? 0.7 : 1;

    let trigger = false;
    let isTriggerWord = false;
    let reason = '';

    // 1. Explicit chat trigger words (works immediately once cooled down, no warmup needed)
    if (cooledDown && this.triggerRes.length > 0) {
      const winStart = s - this.opts.triggerWindowSec;
      const recentHits = this.triggerHits.filter((h) => h.sec >= winStart && h.sec <= s);
      const uniqueUsers = new Set(recentHits.map((h) => h.user));
      const minUsers = Math.max(1, this.opts.triggerMinUsers || 1);
      if (uniqueUsers.size >= minUsers) {
        const wordCounts = new Map<string, number>();
        for (const h of recentHits) wordCounts.set(h.word, (wordCounts.get(h.word) ?? 0) + 1);
        const topWord = [...wordCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || recentHits[0].word;
        trigger = true;
        isTriggerWord = true;
        reason = `trigger word "${topWord}" (${uniqueUsers.size} viewer${uniqueUsers.size === 1 ? '' : 's'})`;
        this.triggerHits = [];
      }
    }

    // 2. Multimodal chat (Z-Score + CUSUM + 7TV/BTTV emote storm) — suppressed if audio is dead silent or screen is static BRB
    const minUniqueBurst = Math.max(3, Math.ceil(this.opts.minBurstMsgs * 0.65));
    if (!trigger && warmedUp && cooledDown && !isSilentAudio && !isStaticScreen && recentUsers.size >= minUniqueBurst) {
      if (mult >= this.opts.spikeMultiplier && zScore >= Math.max(2.2, this.opts.spikeMultiplier * 0.85)) {
        trigger = true;
        reason = `live chat ${mult.toFixed(1)}× normal (${recentUsers.size} chatters, z=${zScore.toFixed(1)})`;
      } else if (topEmote && topEmoteCount >= 4 && emoteConcentration >= 0.35 && mult >= 1.6) {
        trigger = true;
        reason = `emote storm "${topEmote}" (${Math.round(emoteConcentration * 100)}% of ${recentUsers.size} chatters)`;
      } else if (this.cusum >= uStd * 4.5 && mult >= 1.5 && hypeRatio >= 0.3) {
        trigger = true;
        reason = `sustained hype buildup (${recentUsers.size} chatters, ${Math.round(hypeRatio * 100)}% hype)`;
      } else if (mult >= this.opts.spikeMultiplier * 0.7 && hypeRatio >= 0.45) {
        trigger = true;
        reason = `live hype burst (${Math.round(hypeRatio * 100)}% hype, ${recentUsers.size} chatters)`;
      }
    }

    // 3. Visual Action + Audio Agreement (watches the actual stream — works even with 0 chat!)
    if (!trigger && this.opts.visualTrigger && warmedUp && cooledDown && hasVisual && !isStaticScreen) {
      // Motion alone is everyday gameplay (driving, camera turns); it only counts when the streamer/game
      // gets clearly louder than normal talking at the same time, for more than a single moment
      if (
        hasAudio &&
        (visualMult >= 1 + 1.5 * relax || visualCut >= 24 * relax) &&
        overTalkDb >= 5 * relax &&
        loudSegs >= 2 &&
        recentAudioMax > actionLoudGate
      ) {
        trigger = true;
        reason = `live action + audio (${visualMult.toFixed(1)}× motion, +${audioDeltaDb.toFixed(0)} dB, +${overTalkDb.toFixed(0)} dB over talk)${drought ? ' [quiet-spell]' : ''}`;
      } else if (actionSegments >= 2 || (visualMotion >= 18 && visualMult >= 3.2) || (visualCut >= 38 && visualMult >= 4 && (!hasAudio || audioDeltaDb >= 6))) {
        trigger = true;
        reason = `live visual action spike (${visualMult.toFixed(1)}× motion, cut ${visualCut.toFixed(0)})`;
      }
    }

    // 4. Standalone live audio scream / laugh trigger (even when chat is slow!)
    if (
      !trigger &&
      warmedUp &&
      cooledDown &&
      hasAudio &&
      !isStaticScreen &&
      audioDeltaDb >= this.opts.audioSpikeDb * relax &&
      recentAudioMax > loudGate
    ) {
      trigger = true;
      reason = `live audio spike (+${audioDeltaDb.toFixed(0)} dB)${drought ? ' [quiet-spell]' : ''}`;
    }

    let alertSkip: string | undefined;
    if (trigger && !isTriggerWord) {
      const a = this.alertBurst(s - 20, s);
      if (a.burst) {
        alertSkip = `${reason} — but it came right after alerts (${a.kinds.join(', ')}), not a stream moment`;
        trigger = false;
        reason = '';
      }
    }
    if (trigger) {
      this.lastTriggerSec = s;
      this.cusum = 0;
    }

    return {
      trigger,
      rate: Number(rate.toFixed(2)),
      uniqueRate: Number(uniqueRate.toFixed(2)),
      baseline: Number(baseline.toFixed(2)),
      hypeRatio: Number(hypeRatio.toFixed(2)),
      topEmote,
      emoteConcentration: Number(emoteConcentration.toFixed(2)),
      audioDeltaDb: Number(audioDeltaDb.toFixed(1)),
      visualMotion: Number(visualMotion.toFixed(2)),
      visualMult: Number(visualMult.toFixed(2)),
      visualCut: Number(visualCut.toFixed(1)),
      zScore: Number(zScore.toFixed(2)),
      cusum: Number(this.cusum.toFixed(2)),
      reason,
      isTriggerWord,
      alertSkip,
    };
  }

  /** Shorten cooldown after a skipped false alarm so a weak blip doesn't lock out a real intense moment right after. */
  relaxCooldown(maxWaitSec = 10, nowSec = Date.now() / 1000): void {
    if (this.lastTriggerSec < 0) return;
    const minTriggerSec = nowSec - Math.max(0, this.opts.clipCooldownSec - maxWaitSec);
    if (this.lastTriggerSec > minTriggerSec) this.lastTriggerSec = minTriggerSec;
  }

  private alerts: Array<{ sec: number; weight: number; kind: string }> = [];

  recordAlert(kind: string, weight: number, nowSec: number): void {
    this.alerts.push({ sec: nowSec, weight, kind });
    if (this.alerts.length > 2000 || this.alerts[0].sec < nowSec - 900) this.alerts = this.alerts.filter((a) => a.sec >= nowSec - 900);
  }

  /**
   * Were alerts (subs, gifts, raid, cheers) going off in [fromSec, toSec], compared with this stream's normal alert
   * rate? On a small stream any alert is a burst; on a giant stream with a resub every few seconds only a gift bomb
   * or raid is. Alerts make chat spam "W", play a sound and flash on screen: none of that is a moment worth clipping.
   */
  alertBurst(fromSec: number, toSec: number): { burst: boolean; weight: number; kinds: string[] } {
    const win = this.alerts.filter((a) => a.sec >= fromSec && a.sec <= toSec);
    const weight = win.reduce((t, a) => t + a.weight, 0);
    const histFrom = Math.max(toSec - 600, this.startedSec ?? toSec);
    const hist = this.alerts.filter((a) => a.sec >= histFrom && a.sec < fromSec).reduce((t, a) => t + a.weight, 0);
    const expected = fromSec > histFrom ? (hist / (fromSec - histFrom)) * (toSec - fromSec) : 0;
    const kinds = [...new Set(win.map((a) => a.kind))];
    return { burst: weight > 0 && weight >= Math.max(1, 4 * expected), weight: Math.round(weight * 10) / 10, kinds };
  }
}

export interface LiveClipQualityInput {
  chatMult: number;
  /** unique chatters in the burst; tiny bursts (a handful of people) are weak evidence in a big chat */
  uniqueChatters?: number;
  /** how many chatters make a "real crowd" on this stream (3 on tiny streams … 10 on big ones; default 10) */
  crowdTarget?: number;
  hypeRatio: number;
  emoteConcentration: number;
  audioPeakOverBaselineDb: number;
  visualMotion?: number;
  visualMult?: number;
  wordCount: number;
  hasTranscript: boolean;
  /** 0..30 from speechExcitement(): laughing, reactions, action words in what was said */
  speechPoints?: number;
  speechNotes?: string[];
  /** 0..1 visible facecam reaction (face.ts summarizeFace); undefined when the face couldn't be read */
  faceScore?: number;
  isManual: boolean;
  isTriggerWord: boolean;
}

/**
 * Deterministic 0–100 post-capture quality score for live clips.
 * Manual snipes always pass; auto-triggered clips must meet `minQualityScore` (default 45)
 * so silent BRB screens, raids, or flat moments are discarded before cluttering Library.
 */
export function scoreLiveClip(
  inp: LiveClipQualityInput,
  minQualityScore = 45
): { score: number; pass: boolean; breakdown: string[] } {
  let score = 0;
  const breakdown: string[] = [];

  // Chat energy (0..35). A "burst" from 4–5 people is noise, so chat + hype scale with head count (full at 10+).
  const crowd = inp.uniqueChatters === undefined ? 1 : Math.max(0.3, Math.min(1, inp.uniqueChatters / (inp.crowdTarget ?? 10)));
  const chatPts = Math.round(Math.min(35, Math.max(0, inp.chatMult - 1) * 12) * crowd);
  score += chatPts;
  if (chatPts >= 12) breakdown.push(`chat ${inp.chatMult.toFixed(1)}×`);

  // Hype + 7TV/BTTV emote concentration (0..25)
  const hypePts = Math.round(Math.min(25, (inp.hypeRatio * 0.6 + inp.emoteConcentration * 0.4) * 35) * crowd);
  score += hypePts;
  if (hypePts >= 8) breakdown.push(`hype ${Math.round(Math.max(inp.hypeRatio, inp.emoteConcentration) * 100)}%`);

  // Audio excitement peak over surrounding baseline (0..30)
  const audioPts = Math.min(30, Math.round(Math.max(0, inp.audioPeakOverBaselineDb) * 2.5));
  score += audioPts;
  if (inp.audioPeakOverBaselineDb >= 4) breakdown.push(`audio +${inp.audioPeakOverBaselineDb.toFixed(0)} dB`);

  // Streamer's face (0..25): a silent laugh or jaw drop on the facecam is a reaction Whisper can't hear
  const face = Math.max(0, Math.min(1, inp.faceScore ?? 0));
  // (percentile of the streamer's own footage: 0.5 = ordinary, so only clearly above-normal reactions count)
  const faceReactPts = face >= 0.6 ? Math.round(Math.min(25, (face - 0.6) * 60 + 4)) : 0;
  score += faceReactPts;
  if (faceReactPts >= 10) breakdown.push(`face ${face.toFixed(2)}`);

  // What was said (0..30): laughing / reactions / action words. Just talking a lot earns nothing —
  // casual chatter while driving is exactly the clip we don't want.
  if (inp.hasTranscript) {
    const sp = Math.max(0, Math.min(30, inp.speechPoints ?? 0));
    score += sp;
    if (sp >= 8) breakdown.push(...(inp.speechNotes?.length ? inp.speechNotes : ['reaction']));
    if (inp.wordCount < 3 && inp.audioPeakOverBaselineDb < 8 && faceReactPts < 10) score -= 15;
    // We heard the clip: if the streamer didn't react (no laugh / hype / event words, no face) and chat
    // didn't either, the motion/loudness was just the game (driving, menus, cutscenes).
    if (sp < 8 && chatPts < 12 && hypePts < 8 && faceReactPts < 10) {
      score -= 25;
      breakdown.push('no reaction');
    }
  } else if (inp.audioPeakOverBaselineDb >= 10) {
    // When Whisper is off, a genuinely loud moment stands in for the missing speech signal
    score += 8;
  }

  // Visual motion (0..25) / static-screen penalty. Moderate motion is normal gameplay, so it only
  // counts when the audio reacts too; a very strong burst (4×+ this stream's normal) counts alone.
  if (inp.visualMult !== undefined && inp.visualMult >= 2.0) {
    const strong = inp.visualMult >= 4;
    const backed = inp.audioPeakOverBaselineDb >= 8;
    const visPts = strong || backed ? Math.min(25, Math.round((inp.visualMult - 1) * 7)) : Math.min(6, Math.round((inp.visualMult - 1) * 3));
    score += visPts;
    if (visPts >= 10) breakdown.push(`action ${inp.visualMult.toFixed(1)}×`);
  } else if (inp.visualMotion !== undefined && inp.visualMotion > 0 && inp.visualMotion < 0.6) {
    score -= 20;
  }

  // Explicit viewer trigger word ("clip it") carries strong human intent (+20)
  if (inp.isTriggerWord) {
    score += 20;
    breakdown.push('trigger word');
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  const pass = inp.isManual || inp.isTriggerWord || clamped >= minQualityScore;
  return { score: clamped, pass, breakdown };
}

export interface LiveSessionOptions extends PipelineOptions {
  spikeMultiplier?: number;
  minBurstMsgs?: number;
  clipCooldownSec?: number;
  /** seconds to keep recording after an auto-spike so the reaction finishes (default 6) */
  tailSec?: number;
  /** analyze the captured window (up to 90s) via audio energy to auto-trim dead air around the peak (default true) */
  smartTrim?: boolean;
  /**
   * read the streamer's facial reactions on the facecam (MediaPipe, `npm run setup:python`) to trim on and rate
   * clips by; only used when the facecam position is known (default true when installed)
   */
  faceReactions?: boolean;
  /** keep rejected captures (un-rendered) in "<session>-rejected" for review in the Library (default false: low clips are never saved) */
  keepRejects?: boolean;
  /**
   * No facecam + a quiet chat: judge the gameplay itself (game audio, motion, stings, commentary) against the
   * stream's own moments instead of rejecting everything for "no reaction" (default true)
   */
  gameplayMode?: boolean;
  /** chat trigger words/phrases that auto-clip the last 90s when enough viewers say them */
  triggerWords?: string[];
  /** minimum unique viewers saying a trigger word within 6s to fire (default 2) */
  triggerMinUsers?: number;
  /** minimum 0–100 post-capture quality score for auto-triggered clips (0 = disabled, default 45) */
  minQualityScore?: number;
  /** enable visual motion & scene-change detection from live video frames (default true) */
  visualTrigger?: boolean;
}

export interface LiveStatus {
  active: boolean;
  channel: string;
  title: string;
  game: string;
  viewers: number;
  startedAt: string;
  currentRate: number;
  baselineRate: number;
  hypeRatio: number;
  bufferSec: number;
  clipsCreated: number;
  rendering: boolean;
  logs: string[];
}

const FONT = process.env.CLIPSNIPE_FONT || (process.platform === 'win32' ? 'Arial Black' : 'DejaVu Sans');
const SEG_WRAP = 100; // ~200 seconds (~3.3 min) rolling buffer so 1m30s captures always fit

function slugify(s: string, max = 50): string {
  return (
    s
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, max)
      .replace(/-+$/, '') || 'live-clip'
  );
}

export interface LiveSegmentEntry {
  url: string;
  durationSec: number;
  isAd: boolean;
  /** fMP4 initialization segment URL (#EXT-X-MAP) if the stream uses fMP4 instead of MPEG-TS */
  mapUrl?: string;
}

/** Parse a Twitch live HLS media playlist, flagging pre-roll / mid-roll ad segments so we skip them. */
export function parseLiveMediaPlaylist(text: string, baseUrl: string): LiveSegmentEntry[] {
  const lines = text.split('\n').map((l) => l.trim());
  const out: LiveSegmentEntry[] = [];
  let currentMap: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      currentMap = undefined;
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = line.match(/URI="([^"]+)"/);
      if (m) currentMap = new URL(m[1], baseUrl).toString();
      continue;
    }
    if (!line.startsWith('#EXTINF:')) continue;
    const rest = line.slice('#EXTINF:'.length);
    const comma = rest.indexOf(',');
    const dur = Number(comma >= 0 ? rest.slice(0, comma) : rest) || 2;
    const title = comma >= 0 ? rest.slice(comma + 1).trim() : '';
    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j] || lines[j].startsWith('#')) continue;
      uri = lines[j];
      i = j;
      break;
    }
    if (!uri) continue;
    const url = new URL(uri, baseUrl).toString();
    const isAd =
      /amazon|stitched|midroll|preroll/i.test(title) ||
      (title.length > 0 && !/^live$/i.test(title));
    out.push({ url, durationSec: dur, isAd, mapUrl: currentMap });
  }
  return out;
}

interface BufferedSeg {
  /** increasing sequence number (used as the local HLS media sequence) */
  seq: number;
  file: string;
  durationSec: number;
  mapFile?: string;
}

/** Shared 1-at-a-time GPU queue so up to 5 live streams can snapshot buffers simultaneously without VRAM OOM. */
let gpuQueue: Promise<unknown> = Promise.resolve();
function withGpuSlot<T>(task: () => Promise<T>): Promise<T> {
  const next = gpuQueue.then(task, task);
  gpuQueue = next.catch(() => undefined);
  return next;
}

export class LiveSession {
  readonly login: string;
  readonly opts: LiveSessionOptions;
  private streamInfo: LiveStreamInfo | null = null;
  private detector: LiveChatDetector;
  private workDir: string;
  private outDir: string;
  /** this session's clip folder (the library auto-delete sweep leaves it to the session) */
  get sessionDir(): string {
    return this.outDir;
  }
  private variantUrl = '';
  private seenUrls = new Set<string>();
  private mapFiles = new Map<string, string>();
  private buffer: BufferedSeg[] = [];
  private segCounter = 0;
  private adLogged = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private pollErrors = 0;
  private offlineStreak = 0;
  private ws: WebSocket | null = null;
  private evalTimer: NodeJS.Timeout | null = null;
  private active = false;
  private rendering = false;
  private startedAt = '';
  private clipIndex = 0;
  private results: ClipResult[] = [];
  private logs: string[] = [];
  private lastStats = { rate: 0, baseline: 0, hypeRatio: 0, emoteConcentration: 0, audioDeltaDb: 0, visualMotion: 0, visualMult: 1, topEmote: '' };

  constructor(login: string, opts: LiveSessionOptions) {
    this.login = login.replace(/^.*twitch\.tv\//i, '').replace(/^@/, '').replace(/\/.*$/, '').toLowerCase();
    this.opts = opts;
    this.detector = new LiveChatDetector({
      spikeMultiplier: opts.spikeMultiplier ?? 3.0,
      minBurstMsgs: opts.minBurstMsgs ?? 6,
      clipCooldownSec: opts.clipCooldownSec ?? 45,
      triggerWords: opts.triggerWords ?? DEFAULT_LIVE_DETECTOR.triggerWords,
      triggerMinUsers: opts.triggerMinUsers ?? DEFAULT_LIVE_DETECTOR.triggerMinUsers,
      visualTrigger: opts.visualTrigger ?? true,
    });
    this.workDir = path.join(os.tmpdir(), 'clipsnipe-live', `${this.login}-${crypto.randomUUID().slice(0, 6)}`);
    const day = new Date().toISOString().slice(0, 10);
    this.outDir = path.resolve(opts.outDir, slugify(this.login, 40), `live-${day}`);
  }

  private pushLog(msg: string, warn = false) {
    const line = `${new Date().toLocaleTimeString()} ${warn ? '! ' : ''}${msg}`;
    this.logs.push(line);
    if (this.logs.length > 200) this.logs.shift();
    if (warn) log.warn(`[live:${this.login}] ${msg}`);
    else log.info(`[live:${this.login}] ${msg}`);
  }

  async start(): Promise<LiveStatus> {
    if (this.active) return this.getStatus();
    const info = await getLiveStream(this.login);
    if (!info) throw new Error(`${this.login} is currently offline.`);
    const playlists = await getLivePlaylists(this.login);
    const variant = playlists.videos.find((v) => v.height > 0 && v.height <= 1080) || playlists.videos[0];
    if (!variant) throw new Error(`No live video stream found for ${this.login}.`);

    this.streamInfo = info;
    this.startedAt = new Date().toISOString();
    this.active = true;
    await fs.promises.mkdir(this.workDir, { recursive: true });
    await fs.promises.mkdir(this.outDir, { recursive: true });

    // Resume clip numbering if we already sniped clips today
    const manifestPath = path.join(this.outDir, 'clips.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const existing = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8')) as { clips?: ClipResult[] };
        const all = existing.clips ?? [];
        // Keep numbering past every clip ever made here, but forget ones deleted (pruned / ✕ in Library)
        this.clipIndex = all.reduce((m, c) => Math.max(m, c.rank || 0), all.length);
        this.results = all.filter((c) => c.file && fs.existsSync(path.join(this.outDir, c.file)));
      } catch {
        this.results = [];
      }
    }

    this.variantUrl = variant.url;
    this.pushLog(`Connected to LIVE stream "${info.title}" (${info.game || 'no category'}, ${info.viewers} viewers, ${variant.height || '?'}p)`);
    // Sync channel + global 7TV/BTTV emotes in background (no API key)
    void getChannelEmotes(info.broadcasterId).then((set) => {
      if (!this.active || set.size === 0) return;
      this.detector.setEmotes(set);
      this.pushLog(`Synced ${set.size} 7TV/BTTV emotes for hype & emote-storm detection`);
    });
    this.startBufferPoller();
    this.connectChat();

    this.evalTimer = setInterval(() => {
      if (!this.active) return;
      const res = this.detector.evaluate(Date.now() / 1000);
      this.lastStats = {
        rate: res.rate,
        baseline: res.baseline,
        hypeRatio: res.hypeRatio,
        emoteConcentration: res.emoteConcentration,
        audioDeltaDb: res.audioDeltaDb,
        visualMotion: res.visualMotion,
        visualMult: res.visualMult,
        topEmote: res.topEmote,
      };
      if (res.alertSkip && Date.now() - this.lastAlertSkipLog > 30000) {
        this.lastAlertSkipLog = Date.now();
        this.pushLog(`Ignored: ${res.alertSkip}`);
      }
      if (res.trigger && this.rendering) {
        // still processing the last capture: hold on to this moment (it stays in the buffer) instead of losing it.
        // One slot; a newer moment replaces an older one, which would have aged out of reach anyway.
        if (!this.pendingTrigger) this.pushLog(`SPIKE DETECTED while busy: ${res.reason} — will capture it next`);
        this.pendingTrigger = { reason: res.reason, firedAtSec: Date.now() / 1000, isTriggerWord: res.isTriggerWord, stats: { ...this.lastStats } };
      }
      if (res.trigger && !this.rendering) {
        const tail = this.opts.tailSec ?? 10;
        this.pushLog(`SPIKE DETECTED: ${res.reason} — capturing in ${tail}s…`);
        // Snapshot stats now: by the time the tail finishes the action has usually settled
        this.snipeNow(res.reason, tail, { isManual: false, isTriggerWord: res.isTriggerWord, stats: { ...this.lastStats } }).catch((err) => {
          this.pushLog(`Capture failed: ${(err as Error).message.split('\n')[0]}`, true);
        });
      }
    }, 1000);

    return this.getStatus();
  }

  private startBufferPoller() {
    const tick = async () => {
      if (!this.active || this.polling) return;
      if (Date.now() - this.lastAutoDeleteMs > 60_000) {
        this.lastAutoDeleteMs = Date.now();
        this.autoDeleteLow().catch(() => undefined);
      }
      this.polling = true;
      try {
        const res = await fetch(this.variantUrl, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`HLS HTTP ${res.status}`);
        const text = await res.text();
        this.pollErrors = 0;
        this.offlineStreak = 0;
        const entries = parseLiveMediaPlaylist(text, this.variantUrl);
        const liveEntries = entries.filter((e) => !e.isAd);

        if (entries.length > 0 && liveEntries.length === 0) {
          if (!this.adLogged) {
            this.adLogged = true;
            this.pushLog('Skipping Twitch pre-roll/mid-roll ad — waiting for live stream segments…');
          }
          return;
        }
        if (this.adLogged && liveEntries.length > 0) {
          this.adLogged = false;
          this.pushLog('Live stream segments resumed — filling DVR buffer…');
        }

        for (const seg of liveEntries) {
          if (!this.active || this.seenUrls.has(seg.url)) continue;
          this.seenUrls.add(seg.url);
          if (this.seenUrls.size > 400) {
            const first = this.seenUrls.values().next().value;
            if (first) this.seenUrls.delete(first);
          }
          try {
            let mapFile: string | undefined;
            if (seg.mapUrl) {
              mapFile = this.mapFiles.get(seg.mapUrl);
              if (!mapFile) {
                const mr = await fetch(seg.mapUrl, { signal: AbortSignal.timeout(10000) });
                if (mr.ok) {
                  const mbuf = Buffer.from(await mr.arrayBuffer());
                  if (mbuf.length > 0) {
                    mapFile = path.join(this.workDir, `init-${this.mapFiles.size + 1}.mp4`);
                    await fs.promises.writeFile(mapFile, mbuf);
                    this.mapFiles.set(seg.mapUrl, mapFile);
                  }
                }
              }
            }
            const r = await fetch(seg.url, { signal: AbortSignal.timeout(10000) });
            if (!r.ok) continue;
            const buf = Buffer.from(await r.arrayBuffer());
            if (!this.active || buf.length === 0) continue;
            const ext = mapFile ? '.m4s' : '.ts';
            const file = path.join(this.workDir, `seg-${String(++this.segCounter).padStart(6, '0')}${ext}`);
            await fs.promises.writeFile(file, buf);
            this.buffer.push({ seq: this.segCounter, file, durationSec: seg.durationSec, mapFile });
            // Live audio energy measurement on each incoming 2s segment (~10-15ms) for multimodal detection
            void this.measureSegmentAudio(file, mapFile);
            while (this.buffer.length > SEG_WRAP) {
              const old = this.buffer.shift();
              if (old) await fs.promises.unlink(old.file).catch(() => undefined);
            }
          } catch {
            // skip single dropped segment
          }
        }
      } catch (err) {
        this.pollErrors++;
        if (this.pollErrors >= 3) {
          this.pollErrors = 0;
          try {
            const refreshed = await getLivePlaylists(this.login);
            const v = refreshed.videos.find((x) => x.height > 0 && x.height <= 1080) || refreshed.videos[0];
            if (v) {
              this.variantUrl = v.url;
              this.pushLog('Refreshed live HLS playlist URL');
            }
          } catch (re) {
            const msg = (re as Error).message;
            this.pushLog(`Playlist refresh failed: ${msg}`, true);
            if (/offline/i.test(msg)) {
              this.offlineStreak++;
              if (this.offlineStreak >= 3) {
                this.pushLog(`Channel "${this.login}" went offline — stopping session cleanly.`);
                this.stop();
                return;
              }
            }
          }
        } else {
          this.pushLog(`HLS poll hiccup: ${(err as Error).message}`, true);
        }
      } finally {
        this.polling = false;
      }
    };

    void tick();
    this.pollTimer = setInterval(() => void tick(), 1500);
  }

  private connectChat() {
    const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
    this.ws = ws;
    ws.addEventListener('open', () => {
      const nick = `justinfan${Math.floor(10000 + Math.random() * 89999)}`;
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK ${nick}`);
      // tags/commands: sub, gift, raid and cheer events arrive too (read-only), so alert spam can be told apart
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send(`JOIN #${this.login}`);
      this.pushLog(`Listening to live chat #${this.login} (anonymous IRC, zero API keys)`);
    });
    ws.addEventListener('message', (ev) => {
      const raw = String(ev.data ?? '');
      for (const line of raw.split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) {
          ws.send(line.replace('PING', 'PONG'));
          continue;
        }
        const alert = alertFromIrc(line);
        if (alert) this.detector.recordAlert(alert.kind, alert.weight, Date.now() / 1000);
        const m = line.match(/(?:^|\s):([^!\s]+)![^\s]+ PRIVMSG #[^\s]+ :(.+)$/);
        if (m) {
          const hit = this.detector.recordMessage(m[2], Date.now() / 1000, m[1]);
          if (hit.matchedTrigger) {
            this.pushLog(`Trigger word "${hit.matchedTrigger}" from @${m[1]} (${hit.uniqueCount}/${hit.needed} viewers)`);
          }
        }
      }
    });
    ws.addEventListener('close', () => {
      if (this.active) {
        this.pushLog('chat WebSocket disconnected — reconnecting in 3s…', true);
        setTimeout(() => {
          if (this.active) this.connectChat();
        }, 3000);
      }
    });
    ws.addEventListener('error', () => {
      // handled by close event
    });
  }

  /**
   * Local HLS playlist of the newest buffered segments, so the dashboard can show the stream
   * (ad-free, a few seconds behind live — exactly what a snipe would capture).
   */
  previewPlaylist(windowSegs = 8): string | null {
    if (!this.active || this.buffer.length < 2) return null;
    const segs = this.buffer.slice(-windowSegs);
    const target = Math.ceil(Math.max(...segs.map((s) => s.durationSec), 2));
    const lines = ['#EXTM3U', '#EXT-X-VERSION:6', `#EXT-X-TARGETDURATION:${target}`, `#EXT-X-MEDIA-SEQUENCE:${segs[0].seq}`];
    let map: string | undefined;
    for (const [i, s] of segs.entries()) {
      if (s.mapFile !== map) {
        if (i > 0) lines.push('#EXT-X-DISCONTINUITY');
        if (s.mapFile) lines.push(`#EXT-X-MAP:URI="seg/${path.basename(s.mapFile)}"`);
        map = s.mapFile;
      }
      lines.push(`#EXTINF:${s.durationSec.toFixed(3)},`, `seg/${path.basename(s.file)}`);
    }
    return `${lines.join('\n')}\n`;
  }

  /** Resolves a file name from previewPlaylist() to a buffered segment / init file on disk. */
  previewFile(name: string): string | null {
    const base = path.basename(name);
    const hit = this.buffer.find((s) => path.basename(s.file) === base)?.file ?? [...this.mapFiles.values()].find((f) => path.basename(f) === base);
    return hit && fs.existsSync(hit) ? hit : null;
  }

  private async measureSegmentAudio(segFile: string, mapFile?: string): Promise<void> {
    if (!this.active) return;
    let target = segFile;
    let tmp: string | undefined;
    try {
      if (mapFile && fs.existsSync(mapFile)) {
        tmp = path.join(this.workDir, `aprobe-${this.segCounter}.mp4`);
        const [mb, sb] = await Promise.all([fs.promises.readFile(mapFile), fs.promises.readFile(segFile)]);
        await fs.promises.writeFile(tmp, Buffer.concat([mb, sb]));
        target = tmp;
      }
      const [dbs, vis] = await Promise.all([
        loudnessPerSecond(target).catch(() => [] as number[]),
        this.opts.visualTrigger !== false ? visualActivity(target).catch(() => null) : Promise.resolve(null),
      ]);
      const nowSec = Date.now() / 1000;
      if (dbs.length && this.active) {
        const peakDb = Math.max(...dbs.filter(Number.isFinite));
        if (Number.isFinite(peakDb)) this.detector.recordAudioDb(peakDb, nowSec);
      }
      if (vis && this.active) {
        this.detector.recordVisual(vis.motion, vis.peakCut, nowSec);
      }
    } catch {
      // ignore occasional malformed live chunk
    } finally {
      if (tmp) await fs.promises.unlink(tmp).catch(() => undefined);
    }
  }

  private pickBufferedSegments(targetLen: number): BufferedSeg[] {
    const picked: BufferedSeg[] = [];
    let total = 0;
    for (let i = this.buffer.length - 1; i >= 0; i--) {
      picked.unshift(this.buffer[i]);
      total += this.buffer[i].durationSec;
      if (total >= targetLen) break;
    }
    return picked;
  }

  async snipeNow(
    reason = 'manual live snipe',
    tailSec = 0,
    meta: { isManual?: boolean; isTriggerWord?: boolean; stats?: LiveSession['lastStats']; firedAtSec?: number } = { isManual: true }
  ): Promise<ClipResult | null> {
    if (!this.active) throw new Error('Live sniper is not running.');
    if (this.rendering) throw new Error('Already rendering a live clip — wait a few seconds.');
    // Wall-clock moment the clip was asked for (or the trigger fired, when catching up on a queued moment);
    // chat's reaction is read from just before this until judging
    const calledAtSec = Math.min(Date.now() / 1000, meta.firedAtSec ?? Infinity);
    this.rendering = true;
    const isManual = meta.isManual ?? reason === 'manual live snipe';
    const isTriggerWord = Boolean(meta.isTriggerWord);
    // Strongest of trigger-time vs. post-tail stats, so the quality gate judges the moment that fired
    const at = meta.stats;
    const cur = () => this.lastStats;
    const peakStats = () => {
      const c = cur();
      if (!at) return c;
      return {
        ...c,
        rate: Math.max(at.rate, c.rate),
        baseline: at.baseline,
        hypeRatio: Math.max(at.hypeRatio, c.hypeRatio),
        emoteConcentration: Math.max(at.emoteConcentration, c.emoteConcentration),
        audioDeltaDb: Math.max(at.audioDeltaDb, c.audioDeltaDb),
        visualMotion: Math.max(at.visualMotion, c.visualMotion),
        visualMult: Math.max(at.visualMult, c.visualMult),
      };
    };
    try {
      // wait out the rest of the tail (a queued moment may already be past it)
      const waitSec = tailSec - (Date.now() / 1000 - calledAtSec);
      if (waitSec > 0) await new Promise((r) => setTimeout(r, waitSec * 1000));
      if (!this.active) return null;
      // how long ago the moment fired = how far back from the live edge to look for it
      const lagSec = Math.max(tailSec, Date.now() / 1000 - calledAtSec);

      // live: targetLen is how much of the buffer to capture. A tight Shorts cut still needs a wide capture to
      // find the setup and the reaction in, so it captures at least 45s and trims down to minLen–maxLen.
      const baseLen = this.opts.tightTrim ? Math.max(45, this.opts.targetLen || 0) : this.opts.targetLen || 30;
      const targetLen = lagSec > tailSec + 2 ? Math.max(baseLen, Math.min(190, lagSec + 35)) : baseLen;
      const picked = this.pickBufferedSegments(targetLen);
      if (picked.length < 2) {
        this.pushLog(
          this.adLogged
            ? 'Still skipping Twitch pre-roll ad (~15–30s) — live buffer will fill right after.'
            : 'Buffer still warming up (< 4s recorded). Try again in a few seconds.',
          true
        );
        return null;
      }

      const rank = ++this.clipIndex;
      const lastMap = picked[picked.length - 1].mapFile;
      const sameFormat = lastMap ? picked.filter((p) => p.mapFile === lastMap) : picked.filter((p) => !p.mapFile);
      const rawTs = path.join(this.workDir, `snipe-${rank}${lastMap ? '.mp4' : '.ts'}`);
      const parts: Buffer[] = [];
      if (lastMap && fs.existsSync(lastMap)) parts.push(await fs.promises.readFile(lastMap));
      for (const p of sameFormat) parts.push(await fs.promises.readFile(p.file));
      await fs.promises.writeFile(rawTs, Buffer.concat(parts));

      // Fast lossless remux to 0-based timestamps (~0.15s) so smart-trim, Whisper, and seeking are exact
      const normFile = path.join(this.workDir, `snipe-${rank}-norm.mp4`);
      try {
        await run(FFMPEG, ['-y', '-v', 'error', '-fflags', '+genpts', '-i', rawTs, '-c', 'copy', '-avoid_negative_ts', 'make_zero', normFile], {
          timeoutMs: 60000,
        });
      } catch {
        // fallback to rawTs directly if remux fails
      }
      const sourceFile = fs.existsSync(normFile) && fs.statSync(normFile).size > 1024 ? normFile : rawTs;

      // Serialize GPU-heavy work (face scan, Whisper, NVENC render) across concurrent live streams
      return await withGpuSlot(async () => {
      const probe = await probeVideo(sourceFile);
      const pickedSec = sameFormat.reduce((acc, s) => acc + s.durationSec, 0);
      const totalSec = probe.durationSec > 0 && probe.durationSec < pickedSec + 15 ? probe.durationSec : pickedSec;

      // Layout first: the facecam position tells us where to read the streamer's face
      const aspect = probe.width / probe.height;
      const game = this.streamInfo?.game || '';
      await this.learnFacecam(sourceFile, totalSec, aspect, game);
      const layout = withSplitRatio(this.resolveLayout(aspect, game), this.opts.splitRatio);
      const faceSamples = await this.readFace(sourceFile, layout, game);
      // compared against the streamer's normal face over recent captures (and this one)
      const faceBase = faceSamples ? faceBaseline([...this.faceHistory, faceSamples]) : null;
      if (faceSamples) this.faceHistory = [...this.faceHistory, faceSamples].slice(-12);
      // every ~18s stretch of that footage: a clip's face score is where it ranks among them, so an
      // always-animated streamer's ordinary moments don't all count as reactions
      const faceNormNow = faceBase ? faceNorm(this.faceHistory, faceBase) : null;
      const faceIn = (from: number, dur: number): FaceSummary | null =>
        faceSamples && faceBase ? summarizeFace(faceReactionTrack(sliceSamples(faceSamples, from, dur), faceBase), faceNormNow ?? undefined) : null;
      let offset = 0;
      let finalDur = Math.min(targetLen, Math.max(4, totalSec));
      let peakOffsetSec = Math.max(1, finalDur - (lagSec || 6));
      const extraReasons: string[] = [];

      // Smart Auto-Trim with temporal chat-to-audio alignment (chat lags live stream by ~8s)
      const ps = peakStats();
      let audioPeakOverBaselineDb = Math.max(0, ps.audioDeltaDb);
      let loud: number[] = [];
      if (this.opts.smartTrim !== false && totalSec > 24 && sourceFile === normFile) {
        this.pushLog(`Analyzing ${Math.round(totalSec)}s live capture (aligned audio peaks + dead-air trim)…`);
        loud = await loudnessPerSecond(sourceFile).catch(() => [] as number[]);
        if (loud.length >= 20) {
          const medDb = median(loud);
          // Audio/visual triggers fire live (no chat lag); chat triggers lag the stream by ~6–8s.
          // Searching too far back (old -8s + -18s) grabbed random earlier moments instead of the actual trigger!
          const isStreamSignal = /^live (?:audio|action|visual)/i.test(reason);
          let anchorSec = isManual
            ? Math.max(0, loud.length - (lagSec || 0) - 3)
            : isStreamSignal
              ? Math.max(0, loud.length - (lagSec || 6) - 2)
              : Math.max(0, loud.length - (lagSec || 6) - 7);
          // The streamer's visible reaction pins the moment better than the lag guess (silent laughs
          // have no loudness peak). Keep search tight around the trigger so we don't drift to unrelated moments.
          const ft = faceSamples && faceBase ? faceReactionTrack(faceSamples, faceBase) : null;
          const faceNear = Boolean(ft && ft.peak >= 0.6 && ft.peakSec >= anchorSec - 10 && ft.peakSec <= anchorSec + 6);
          if (ft && faceNear) {
            this.pushLog(`Face reaction at ${ft.peakSec}s (${ft.reasons.join(', ') || 'reacting'}) — trimming around it`);
            anchorSec = ft.peakSec;
          }
          const tight = Boolean(this.opts.tightTrim);
          const minLen = tight ? Math.max(6, this.opts.minLen ?? 9) : 20;
          const trimmed = smartTrimFromLoudness(loud, { minLen, maxLen: tight ? Math.max(minLen, this.opts.maxLen ?? 20) : targetLen, anchorSec });
          offset = trimmed.startSec;
          finalDur = Math.max(tight ? minLen : 15, trimmed.endSec - trimmed.startSec);
          peakOffsetSec = Math.max(0.5, trimmed.peakSec - offset);
          if (tight) {
            // Shorts cut: ~5s of setup, then hold only while the streamer is still reacting
            const moment = ft && faceNear ? reactionMoment(ft) : null;
            const peak = moment?.atSec ?? trimmed.peakSec;
            const perSec: number[] = [];
            ft?.raw.forEach((r, i) => (perSec[r.t] = ft.reaction[i]));
            const tw = tightWindow({ peakSec: peak, loud, reaction: perSec, totalSec, minLen, maxLen: this.opts.maxLen ?? 20 });
            offset = tw.startSec;
            finalDur = tw.endSec - tw.startSec;
            peakOffsetSec = Math.max(0.5, peak - offset);
            this.pushLog(`Tight trim: ${offset.toFixed(1)}s → ${tw.endSec.toFixed(1)}s (${finalDur.toFixed(1)}s, moment at ${peakOffsetSec.toFixed(1)}s)`);
          }
          const peakDb = loud[Math.min(loud.length - 1, Math.max(0, Math.round(trimmed.peakSec)))];
          if (Number.isFinite(medDb) && Number.isFinite(peakDb)) {
            audioPeakOverBaselineDb = Math.max(audioPeakOverBaselineDb, peakDb - medDb);
          }
          if (trimmed.trimmed) {
            this.pushLog(`Smart trim: ${offset.toFixed(1)}s → ${(offset + finalDur).toFixed(1)}s (${finalDur.toFixed(1)}s, peak at ${peakOffsetSec.toFixed(1)}s, +${audioPeakOverBaselineDb.toFixed(0)} dB)`);
            extraReasons.push(`smart-trimmed from ${Math.round(totalSec)}s`);
          }
        }
      }

      let words: Word[] = [];
      let hasTranscript = false;
      if (this.opts.subtitles === 'whisper') {
        const caps = await localCapabilities();
        if (caps.whisper) {
          hasTranscript = true;
          const pre = Math.min(1.5, offset);
          const wav = path.join(this.workDir, `snipe-${rank}.wav`);
          await extractWav(sourceFile, offset - pre, finalDur + pre + 2.5, wav);
          this.pushLog(`Transcribing live clip #${rank} with Whisper (${this.opts.whisperModel})…`);
          const t = await transcribe(wav, this.opts.whisperModel, this.opts.language).catch((e) => {
            this.pushLog(`Whisper failed: ${(e as Error).message.split('\n')[0]}`, true);
            return { language: '', words: [] as Word[] };
          });
          const rel = t.words.map((w) => ({ ...w, s: w.s - pre, e: w.e - pre }));
          const [ns, ne] = snapToWords(rel, 0, finalDur);
          const shift = Math.max(-pre, ns);
          offset += shift;
          finalDur = Math.max(4, ne - shift);
          peakOffsetSec = Math.max(0.5, peakOffsetSec - shift);
          words = rel.map((w) => ({ ...w, s: w.s - shift, e: w.e - shift })).filter((w) => w.e > 0 && w.s < finalDur);
          this.pushLog(`Added ${words.length} synced subtitle words${t.language ? ` (${t.language})` : ''}`);
          await fs.promises.unlink(wav).catch(() => undefined);
        } else {
          this.pushLog('Whisper not installed — skipping subtitles (run npm run setup:python)', true);
        }
      }

      // Judge what was said even when subtitles aren't burned in (auto clips only; manual always pass)
      let scoreWords: Word[] = words;
      let scoredSpeech = hasTranscript;
      if (!hasTranscript && !isManual && !isTriggerWord && (await localCapabilities()).whisper) {
        const wav = path.join(this.workDir, `snipe-${rank}-score.wav`);
        try {
          await extractWav(sourceFile, offset, finalDur, wav);
          this.pushLog(`Listening to live clip #${rank} to judge it…`);
          scoreWords = (await transcribe(wav, this.opts.whisperModel, this.opts.language)).words;
          scoredSpeech = true;
        } catch (e) {
          this.pushLog(`Whisper failed: ${(e as Error).message.split('\n')[0]}`, true);
        } finally {
          await fs.promises.unlink(wav).catch(() => undefined);
        }
      }
      const speech = speechExcitement(scoreWords);

      // How big is this stream's chat right now? Tiny streams can't produce chat signals, so judge them on the
      // streamer: chatWeight 0 (≤3 active chatters) … 1 (30+), and a "crowd" is relative to the audience.
      const aud = audienceProfile(this.detector.activeChatters(Date.now() / 1000));

      // Post-capture 0–100 quality gate (manual snipes always pass). Small chats can't earn the chat/hype
      // points, so the bar drops with them (40 → 24 on a silent chat).
      const minQ = Math.round((this.opts.minQualityScore ?? 40) * (0.6 + 0.4 * aud.chatWeight));
      const chatMult = ps.rate / Math.max(0.5, ps.baseline);
      const faceNow = faceIn(offset, finalDur);
      const quality = scoreLiveClip(
        {
          chatMult,
          crowdTarget: aud.crowdTarget,
          uniqueChatters: (() => {
            const m = reason.match(/(\d+) (?:chatters|viewers?)\b/);
            return m ? Number(m[1]) : undefined;
          })(),
          hypeRatio: ps.hypeRatio,
          emoteConcentration: ps.emoteConcentration,
          audioPeakOverBaselineDb,
          visualMotion: ps.visualMotion,
          visualMult: ps.visualMult,
          wordCount: scoreWords.length,
          hasTranscript: scoredSpeech,
          speechPoints: speech.points,
          speechNotes: speech.notes,
          faceScore: faceNow?.normalized === false ? Math.min(0.7, faceNow.score) : faceNow?.score,
          isManual,
          isTriggerWord,
        },
        minQ
      );
      // Gameplay mode: no facecam and a chat too quiet to vouch for anything — "no reaction" means nothing here,
      // so rank the game moment itself against this stream's own moments (only its standouts get through)
      const gameplay = !isManual && !isTriggerWord && this.opts.gameplayMode !== false && layout.mode !== 'split' && aud.chatWeight < GAMEPLAY_MAX_CHAT_WEIGHT;
      let gp: { intensity: number; pct: number; n: number } | undefined;
      if (gameplay) {
        await this.seedGameHistory();
        const loudBase = loud.length ? median(loud.filter(Number.isFinite)) : 0;
        const loudSecs = loud.length
          ? loud.slice(Math.floor(offset), Math.ceil(offset + finalDur)).filter((x) => Number.isFinite(x) && x >= loudBase + 6).length
          : 0;
        const intensity = gameIntensity({
          audioPeakDb: audioPeakOverBaselineDb,
          visualMult: ps.visualMult,
          startleDb: loud.length ? startleFrom(loud, offset, finalDur).db : 0,
          speechPoints: speech.points,
          loudSecs,
        });
        gp = { intensity, pct: percentileOf(this.gameHistory, intensity), n: this.gameHistory.length };
        this.gameHistory = [...this.gameHistory, intensity].slice(-GAMEPLAY_HISTORY);
      }
      const gpPass = Boolean(gp && gp.n >= GAMEPLAY_MIN_HISTORY && gp.pct >= GAMEPLAY_PASS_PCT);
      // Every capture (kept or skipped) is logged with its signals, so the rating can later be tuned against
      // your Library ratings, including what it threw away.
      const logCapture = (stage: CandidateLog['stage'], extra: Partial<CandidateLog> = {}) => {
        const f = faceIn(offset, finalDur);
        return logCandidate(this.outDir, {
          at: new Date().toISOString(),
          kept: stage === 'kept',
          stage,
          trigger: reason,
          manual: isManual || undefined,
          triggerWord: isTriggerWord || undefined,
          durationSec: Number(finalDur.toFixed(1)),
          quality: quality.score,
          qualityNotes: quality.breakdown,
          speechPoints: speech.points,
          face: f ? { score: f.score, burst: f.burst, intensity: f.intensity, coverage: f.coverage, normalized: f.normalized } : undefined,
          chatWeight: Number(aud.chatWeight.toFixed(2)),
          chatMult: Number(chatMult.toFixed(2)),
          audioPeakDb: Number(audioPeakOverBaselineDb.toFixed(1)),
          visualMult: ps.visualMult,
          gameIntensity: gp?.intensity,
          gamePct: gp ? Number(gp.pct.toFixed(2)) : undefined,
          ...extra,
        }).catch(() => undefined);
      };
      if (!quality.pass && !gpPass) {
        await logCapture('quality');
        await this.saveReject(sourceFile, offset, finalDur, { stage: 'quality', trigger: reason, quality: quality.score, notes: quality.breakdown, game });
        if (gp) {
          this.pushLog(
            gp.n < GAMEPLAY_MIN_HISTORY
              ? `Gameplay mode (no facecam, quiet chat): learning this stream's moments (${gp.n + 1}/${GAMEPLAY_MIN_HISTORY}) — skipped`
              : `Skipped gameplay moment (intensity ${gp.intensity}, beats ${Math.round(gp.pct * 100)}% of this stream's moments; top ${Math.round((1 - GAMEPLAY_PASS_PCT) * 100)}% needed)`
          );
        } else this.pushLog(`Skipped weak auto-clip (quality ${quality.score}/100 < ${minQ}: ${quality.breakdown.join(', ') || 'low energy'})`);
        this.detector.relaxCooldown(10);
        this.clipIndex = Math.max(0, this.clipIndex - 1);
        await fs.promises.unlink(rawTs).catch(() => undefined);
        await fs.promises.unlink(normFile).catch(() => undefined);
        return null;
      }
      extraReasons.push(`quality ${quality.score}/100`);
      if (gpPass && gp) {
        extraReasons.push(`gameplay standout (beats ${Math.round(gp.pct * 100)}% of this stream's moments)`);
        this.pushLog(`Gameplay mode: intensity ${gp.intensity} beats ${Math.round(gp.pct * 100)}% of this stream's moments — rating it`);
      }

      // End on a finished sentence instead of mid-thought (whisper-subtitle clips are already snapped)
      if (!hasTranscript && scoredSpeech && scoreWords.length) {
        const lastFull = [...scoreWords].reverse().find((w) => /[.!?]["')]*$/.test(w.w.trim()) && w.e < finalDur - 0.2);
        const newDur = lastFull ? lastFull.e + 0.6 : finalDur;
        if (newDur >= Math.min(12, this.opts.minLen ?? 12) && finalDur - newDur >= 1) {
          finalDur = newDur;
          peakOffsetSec = Math.min(peakOffsetSec, Math.max(0.5, finalDur - 1));
          scoreWords = scoreWords.filter((w) => w.s < finalDur);
          extraReasons.push('ends on sentence');
        }
      }
      // Title / hook / header come from what was actually said, even when subtitles aren't burned in
      let textWords = words.length ? words : scoreWords;

      const timeTag = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
      const spokenLine = textWords
        .map((w) => w.w)
        .join(' ')
        .trim()
        .split(/(?<=[.!?])\s+/)
        .find((s) => s.split(' ').length >= 3);
      let title = spokenLine ? maskSlurs(spokenLine.replace(/^[^a-z0-9]+/i, '').slice(0, 65).trim()) : `${this.login} live ${timeTag}`;
      let hookText = this.opts.hook && spokenLine ? spokenLine.replace(/\s+/g, ' ').trim().slice(0, 46) : undefined;
      let base = `${String(rank).padStart(2, '0')}-${slugify(title)}`;
      const fx = this.opts.effects ?? {};
      const watermark = fx.watermark === 'auto' ? `@${this.login}` : fx.watermark;
      const lineOpts = { maxWords: this.opts.captionWords };
      let lines = groupLines(words, lineOpts);
      const logo = hasHeaderLogo(fx);
      // Sudden loudness jump (scream / scare sting) — a reaction even with no words to transcribe
      const startle = loud.length ? startleFrom(loud, offset, finalDur) : { db: 0, atSec: NaN };
      let startleDb = startle.db;
      // Was it the streamer? A scream opens the mouth; if the face is readable and the mouth stayed shut,
      // the jump was game audio (explosion, jumpscare sting, NPC yelling) and doesn't count as a reaction.
      let gameStartleDb: number | undefined;
      if (startleDb >= 12 && faceSamples && Number.isFinite(startle.atSec)) {
        const mouth = mouthOpenNear(faceSamples, startle.atSec);
        if (mouth !== null && mouth < MOUTH_CLOSED) {
          gameStartleDb = startleDb;
          startleDb = 0;
          this.pushLog(`Loud +${Math.round(gameStartleDb)} dB at ${startle.atSec}s was the game (streamer's mouth closed) — not counted`);
        }
      }
      if (startleDb >= 12) extraReasons.push(`startle +${Math.round(startleDb)} dB`);
      const face = faceIn(offset, finalDur);
      if (face && face.score >= 0.4) extraReasons.push(`face ${face.reasons.join(' + ') || 'reacting'} (${face.score.toFixed(2)})`);

      // ── Reaction-aware edit: find the reaction, tighten dead air around it, freeze on a shocked face.
      // Everything after this (captions, header, rating, render) is on the edited timeline.
      const winTrack = faceSamples && faceBase ? faceReactionTrack(sliceSamples(faceSamples, offset, finalDur), faceBase) : null;
      const moment = winTrack && face && face.score >= FACE_REACTED ? reactionMoment(winTrack) : null;
      let reaction: { atSec: number; kind: ReactionKind } | undefined = moment ? { ...moment } : undefined;
      // the streamer screamed (a real startle: mouth open) right at a shocked face → scare
      if (reaction && reaction.kind !== 'laugh' && startleDb >= 12 && Math.abs(startle.atSec - offset - reaction.atSec) <= 2) reaction.kind = 'scare';
      const loudWin = Array.from({ length: Math.ceil(finalDur) }, (_, k) => loud[Math.floor(offset + k)] ?? NaN);
      const protect: Array<[number, number]> = [[peakOffsetSec - 1.5, peakOffsetSec + 1.5]];
      if (reaction) protect.push([reaction.atSec - 2, reaction.atSec + 3]);
      // a silent laugh is quiet and wordless, but it's the point: never cut where the face is reacting
      winTrack?.reaction.forEach((x, i) => {
        if (x >= 0.5) protect.push([winTrack.raw[i].t - 0.5, winTrack.raw[i].t + 1.5]);
      });
      const plan = planEdit({
        durSec: finalDur,
        words: textWords,
        loud: loudWin,
        protect,
        cutDeadAir: fx.cutDeadAir !== false && textWords.length > 0 && loud.length > 0,
        minOutSec: Math.min(12, this.opts.minLen ?? 12),
        freezeAt: fx.reactionEdits !== false && reaction && (reaction.kind === 'shock' || reaction.kind === 'scare') ? reaction.atSec : undefined,
      });
      const edited = !isTrivial(plan, finalDur);
      const outDur = edited ? editDuration(plan) : finalDur;
      if (edited) {
        words = mapWords(plan, words);
        scoreWords = mapWords(plan, scoreWords);
        textWords = words.length ? words : scoreWords;
        lines = groupLines(words, lineOpts);
        peakOffsetSec = mapTime(plan, peakOffsetSec);
        if (reaction) reaction = { ...reaction, atSec: mapTime(plan, reaction.atSec) };
        const cut = cutSeconds(plan, finalDur);
        if (cut >= 0.5) extraReasons.push(`cut ${cut.toFixed(1)}s of dead air`);
        if (plan.freeze) extraReasons.push(`freeze on ${reaction?.kind}`);
        this.pushLog(`Edit: ${cut >= 0.5 ? `cut ${cut.toFixed(1)}s of pauses` : 'no pauses cut'}${plan.freeze ? `, freeze-frame on the ${reaction?.kind}` : ''} → ${outDur.toFixed(1)}s`);
      }
      if (reaction) this.pushLog(`Reaction edit: ${reaction.kind} at ${reaction.atSec.toFixed(1)}s (punch-in${reaction.kind === 'scare' ? ' + shake' : ''})`);
      // the streamer's jaw on the edited clip's timeline (same as the words), to tell their lines from NPC dialogue
      const jaw = faceSamples
        ? sliceSamples(faceSamples, offset, finalDur)
          .filter((s) => s.bs)
          .map((s) => ({ t: edited ? mapTime(plan, s.t) : s.t, v: s.bs!.jawOpen ?? 0 }))
        : undefined;
      if (this.opts.titleFormat === 'shorts') {
        // "Agent00: "You F*cked Your Son" In GTA 6! 😱💀" — ready to paste as the Shorts title
        title = shortsTitle({
          streamer: this.streamInfo?.displayName || this.login,
          // only what the streamer said (mouth moving): a cutscene NPC line never becomes the title
          words: wordsSaidByStreamer(textWords, jaw) ?? textWords,
          peakSec: peakOffsetSec,
          game,
          streamTitle: this.streamInfo?.title,
          reaction: reaction?.kind,
        });
        base = `${String(rank).padStart(2, '0')}-${slugify(title)}`;
      }
      const cueText = reaction && this.opts.reactionCues ? reactionCue(reaction.kind) : undefined;
      const headerText =
        this.opts.header !== false && !logo
          ? autoHeader(game, this.streamInfo?.title, {
            reasons: [reason, ...extraReasons],
            words: textWords,
            peakSec: peakOffsetSec,
            channel: this.login,
          })
          : undefined;
      // The header already quotes what was said; a second box with the first sentence is just clutter
      if (headerText && textWords.length) hookText = undefined;
      // 0–10 viral rating gate: only clips worth posting get rendered (manual snipes always pass)
      const minRating = this.opts.minRating ?? DEFAULT_MIN_RATING;
      // Chat reacts a few seconds after viewers see it; everything until now (tail + analysis) counts
      let chat = { ...this.detector.chatReaction(calledAtSec - 10, Date.now() / 1000), crowdTarget: aud.crowdTarget };
      // chat flooding "W" / "TY" for a gift bomb or raid is reacting to the alert, not to the stream
      const alertsDuring = this.detector.alertBurst(calledAtSec - 30, Date.now() / 1000);
      if (alertsDuring.burst && !isManual) {
        chat = { ...chat, reactors: 0, laughers: 0, shocked: 0, clipCalls: 0, lift: 0 };
        extraReasons.push(`chat ignored: alerts going off (${alertsDuring.kinds.join(', ')})`);
      }
      let viral = rateClip({
        jaw,
        chat,
        startleDb,
        face: face ?? undefined,
        chatWeight: aud.chatWeight,
        qualityScore: quality.score,
        words: scoredSpeech || hasTranscript ? textWords : null,
        durationSec: outDur,
        hasFacecam: layout.mode === 'split',
        peakSec: peakOffsetSec,
        visualMult: ps.visualMult,
        audioPeakDb: audioPeakOverBaselineDb,
      });
      // Gameplay mode: the game moment's own rank can carry the clip (a real reaction still wins if it rates higher)
      if (gp) {
        const g = rateGameplay({
          pct: gp.pct,
          historyLen: gp.n,
          words: scoredSpeech || hasTranscript ? textWords : null,
          durationSec: outDur,
          peakSec: peakOffsetSec,
          chat,
          audioPeakDb: audioPeakOverBaselineDb,
          visualMult: ps.visualMult,
          startleDb: startle.db,
        });
        if (g.rating > viral.rating) viral = g;
      }

      // Keep 7+ always. Below that, the stream's best moments still get through: up to `topPerHour` clips per
      // rolling hour (counting the 7+ ones), and a better candidate replaces the weakest one holding a slot.
      const slot = isManual || minRating <= 0 || viral.rating >= minRating
        ? { keep: true as const, evict: undefined }
        : this.bestOfHourSlot(viral.rating);
      const ratingLog = {
        rating: viral.rating,
        ratingNotes: viral.notes,
        startleDb: startleDb || undefined,
        gameStartleDb,
        chat: { reactors: chat.reactors, laughers: chat.laughers, shocked: chat.shocked, clipCalls: chat.clipCalls, lift: Number(chat.lift.toFixed(2)) },
      };
      if (!slot.keep) {
        await logCapture('rating', ratingLog);
        await this.saveReject(sourceFile, offset, finalDur, { stage: 'rating', trigger: reason, quality: quality.score, rating: viral.rating, notes: viral.notes, game });
        this.pushLog(`Skipped clip rated ${viral.rating}/10 (${slot.why}: ${viral.notes.join(', ')})`);
        this.detector.relaxCooldown(10);
        this.clipIndex = Math.max(0, this.clipIndex - 1);
        await fs.promises.unlink(rawTs).catch(() => undefined);
        await fs.promises.unlink(normFile).catch(() => undefined);
        return null;
      }
      const isCandidate = !isManual && minRating > 0 && viral.rating < minRating;
      extraReasons.push(isCandidate ? `rating ${viral.rating}/10 (best of this hour)` : `rating ${viral.rating}/10`);
      if (aud.chatWeight < 1) extraReasons.push(`small chat (${aud.active} active) — judged mostly on the streamer`);

      const deferHeader = Boolean(this.opts.autoEnhance?.auto && headerText && !logo);
      const burnHeader = deferHeader ? undefined : headerText;
      const hasOverlay = lines.length > 0 || Boolean(hookText) || Boolean(burnHeader) || Boolean(fx.progressBar) || Boolean(watermark);

      let assFile: string | undefined;
      if (hasOverlay) {
        assFile = path.join(this.workDir, `${base}.ass`);
        await fs.promises.writeFile(
          assFile,
          buildAss(lines, {
            font: FONT,
            style: this.opts.captionStyle,
            captionY: captionYFor(layout, this.opts.captionPlacement),
            censor: this.opts.censor,
            cues: cueText && reaction ? [{ atSec: reaction.atSec, text: cueText }] : undefined,
            hook: hookText ? { text: hookText, y: layout.mode === 'split' ? splitPanes(layout).camH : logo ? 420 : 300, durationSec: 2.8 } : undefined,
            header: burnHeader ? { text: burnHeader, y: HEADER_Y, durationSec: outDur } : undefined,
            watermark,
            progressBar: fx.progressBar ? { durationSec: outDur } : undefined,
          }),
          'utf8'
        );
      }

      // Ensure output dir still exists (in case the folder was deleted from Library while this session ran)
      await fs.promises.mkdir(this.outDir, { recursive: true });
      const outFile = path.join(this.outDir, `${base}.mp4`);
      this.pushLog(`rendering ${path.basename(outFile)} (${outDur.toFixed(1)}s, ${layout.mode})…`);
      await renderClip({
        input: sourceFile,
        offsetSec: offset,
        durationSec: finalDur,
        edit: edited ? plan : undefined,
        reaction,
        peakOffsetSec,
        layout,
        assFile,
        output: outFile,
        fps: this.opts.fps,
        encoder: this.opts.encoder,
        effects: fx,
      });

      const srtFile = lines.length ? path.join(this.outDir, `${base}.srt`) : undefined;
      if (srtFile) await fs.promises.writeFile(srtFile, buildSrt(lines), 'utf8');

      const tag = (s: string) => `#${s.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
      const tags = [...new Set([tag(this.login), game ? tag(game) : '', '#twitch', '#live', '#clips', '#fyp'].filter((t) => t.length > 1))];
      const captionText = `${title}\n\n🎥 twitch.tv/${this.login}\n${tags.join(' ')}\n`;
      const txtFile = path.join(this.outDir, `${base}.txt`);
      await fs.promises.writeFile(txtFile, captionText, 'utf8');

      if (this.opts.autoEnhance?.auto) {
        try {
          this.pushLog('auto-enhancing (header / subtitles / sound effects / music)…');
          const notes = await autoEnhanceClip(
            outFile,
            {
              whisperModel: this.opts.whisperModel,
              language: this.opts.language,
              captionStyle: this.opts.captionStyle,
              captionWords: this.opts.captionWords,
              captionY: captionYFor(layout, this.opts.captionPlacement),
              censor: this.opts.censor,
              skipCoverDetect: deferHeader,
              ...this.opts.autoEnhance,
            },
            layout.note,
            deferHeader ? headerText : undefined,
            reaction
          );
          notes.forEach((n) => this.pushLog(n));
        } catch (err) {
          this.pushLog(`auto-enhance failed: ${(err as Error).message.split('\n')[0]}`, true);
        }
      }

      const result: ClipResult = {
        rank,
        file: path.basename(outFile),
        title,
        startSec: Number(offset.toFixed(1)),
        endSec: Number((offset + finalDur).toFixed(1)),
        score: Number(Math.min(1, this.lastStats.rate / Math.max(1, this.lastStats.baseline * 4)).toFixed(3)),
        reasons: [reason, ...extraReasons],
        sourceLink: `https://www.twitch.tv/${this.login}`,
        layout: layout.note,
        chatReaction: {
          reactors: chat.reactors,
          laughers: chat.laughers,
          shocked: chat.shocked,
          clipCalls: chat.clipCalls,
          lift: Number(chat.lift.toFixed(2)),
          crowdTarget: aud.crowdTarget,
        },
        chatWeight: Number(aud.chatWeight.toFixed(2)),
        startleDb: startleDb || undefined,
        face: face ?? undefined,
        reaction,
        edit: edited ? { cutSec: Number(cutSeconds(plan, finalDur).toFixed(1)), freezeAtSec: plan.freeze ? Number(mapTime(plan, plan.freeze.atSec).toFixed(2)) : undefined } : undefined,
        rating: viral.rating,
        ratingNotes: viral.notes,
        candidate: isCandidate || undefined,
        manual: isManual || undefined,
        createdAtMs: Date.now(),
      };
      this.results.push(result);
      await logCapture('kept', { ...ratingLog, file: result.file });
      if (slot.evict) {
        await deleteClipFiles(this.outDir, slot.evict.file!);
        this.results = this.results.filter((c) => c !== slot.evict);
        this.pushLog(`Replaced weaker clip ${slot.evict.file} (${slot.evict.rating}/10) with this one (${viral.rating}/10)`);
      }

      const manifestFile = path.join(this.outDir, 'clips.json');
      await fs.promises.writeFile(
        manifestFile,
        JSON.stringify(
          {
            createdAt: new Date().toISOString(),
            source: { type: 'twitch-live', login: this.login, title: this.streamInfo?.title || title, game },
            // drop clips deleted while the session ran (Library ✕ or npm run prune)
            clips: (this.results = this.results.filter((c) => c.file && fs.existsSync(path.join(this.outDir, c.file)))),
          },
          null,
          2
        ),
        'utf8'
      );

      if (hasHooks(this.opts.hooks)) {
        await runClipHooks(this.opts.hooks, {
          channel: this.login,
          game,
          outDir: this.outDir,
          manifestFile,
          clip: { ...result, file: outFile, srtFile, txtFile, captionText },
        });
      }

      await fs.promises.unlink(rawTs).catch(() => undefined);
      await fs.promises.unlink(normFile).catch(() => undefined);
      if (assFile) await fs.promises.unlink(assFile).catch(() => undefined);
      this.pushLog(`✔ Saved ${path.basename(outFile)} → ${this.outDir}`);
      return result;
      });
    } finally {
      this.rendering = false;
      this.runPendingTrigger();
    }
  }

  /** A moment that fired while the previous capture was still processing (it's still in the ~200s buffer). */
  private pendingTrigger: { reason: string; firedAtSec: number; isTriggerWord: boolean; stats: LiveSession['lastStats'] } | null = null;

  private runPendingTrigger(): void {
    const p = this.pendingTrigger;
    this.pendingTrigger = null;
    if (!p || !this.active) return;
    const age = Date.now() / 1000 - p.firedAtSec;
    // the capture reaches back age + ~35s; keep well inside the rolling buffer
    if (age > 120) return;
    this.pushLog(`Catching up on a moment from ${Math.round(age)}s ago that fired while busy: ${p.reason}`);
    setTimeout(() => {
      this.snipeNow(p.reason, this.opts.tailSec ?? 10, { isManual: false, isTriggerWord: p.isTriggerWord, stats: p.stats, firedAtSec: p.firedAtSec }).catch((err) => {
        this.pushLog(`Capture failed: ${(err as Error).message.split('\n')[0]}`, true);
      });
    }, 0);
  }

  /**
   * Best-of-hour slots for clips under the 7/10 bar. Over the last 60 minutes at most `topPerHour` clips are
   * kept in total; 7+ and manual clips take slots first. A new candidate fills a free slot or replaces the
   * weakest candidate holding one, if it beats it.
   */
  private bestOfHourSlot(rating: number): SlotDecision {
    return bestOfHourSlot(
      this.results.filter((c) => c.file && fs.existsSync(path.join(this.outDir, c.file))),
      rating,
      {
        floor: this.opts.ratingFloor ?? DEFAULT_RATING_FLOOR,
        perHour: this.opts.topPerHour ?? DEFAULT_TOP_PER_HOUR,
        minRating: this.opts.minRating ?? DEFAULT_MIN_RATING,
      },
      Date.now()
    );
  }

  /** facecam expression samples of recent captures: the streamer's normal face to compare reactions against */
  private faceHistory: FaceSample[][] = [];
  /** gameplay-mode intensities of this channel's recent captures (seeded from earlier sessions' candidates.jsonl) */
  private gameHistory: number[] = [];
  private gameHistorySeeded = false;

  /** Rank against this channel's earlier sessions too, so a restart or a new stream doesn't start from zero. */
  private async seedGameHistory(): Promise<void> {
    if (this.gameHistorySeeded) return;
    this.gameHistorySeeded = true;
    try {
      const channelDir = path.dirname(this.outDir);
      const dirs = (await fs.promises.readdir(channelDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && d.name.startsWith('live-') && !d.name.endsWith('-rejected'))
        .map((d) => d.name)
        .sort();
      const seen: number[] = [];
      for (const d of dirs) {
        const raw = await fs.promises.readFile(path.join(channelDir, d, 'candidates.jsonl'), 'utf8').catch(() => '');
        for (const line of raw.split('\n')) {
          try {
            const v = JSON.parse(line) as { gameIntensity?: number; manual?: boolean; audioPeakDb?: number; visualMult?: number; startleDb?: number; gameStartleDb?: number; speechPoints?: number };
            if (!v || v.manual) continue;
            if (typeof v.gameIntensity === 'number') seen.push(v.gameIntensity);
            // captures logged before gameplay mode existed: rebuild the score from what was logged (loud seconds
            // weren't logged; assume a typical 3 so new moments aren't ranked against a deflated history)
            else if (typeof v.audioPeakDb === 'number')
              seen.push(gameIntensity({ audioPeakDb: v.audioPeakDb, visualMult: v.visualMult, startleDb: v.gameStartleDb ?? v.startleDb ?? 0, speechPoints: v.speechPoints ?? 0, loudSecs: 3 }));
          } catch {
            // blank / partial line
          }
        }
      }
      this.gameHistory = [...seen, ...this.gameHistory].slice(-GAMEPLAY_HISTORY);
      if (seen.length) this.pushLog(`Gameplay mode: ranking against ${Math.min(seen.length, GAMEPLAY_HISTORY)} earlier moments from this channel`);
    } catch {
      // no earlier sessions
    }
  }
  private faceUnavailableLogged = false;
  private lastAutoDeleteMs = 0;

  /**
   * autoDelete: clips this session saved under the bar (best-of-hour picks) are removed once the grace period is
   * over, unless you showed you want them: downloaded, rated at/above the bar, edited by hand (saved 5+ min after
   * the clip was made) or a manual snipe. Clips from before this session are never touched. These deletions are
   * the system's, so they don't count as your "bad pick" feedback.
   */
  private async autoDeleteLow(): Promise<void> {
    const ad = this.opts.autoDelete;
    if (!ad || this.rendering) return;
    const bar = ad.belowRating ?? this.opts.minRating ?? DEFAULT_MIN_RATING;
    const graceMs = (ad.afterMin ?? 30) * 60_000;
    const sessionStart = Date.parse(this.startedAt) || Date.now();
    const root = path.resolve(this.opts.outDir);
    const labels = readLabels(root);
    const feedback = readFeedback(root);
    const now = Date.now();
    const doomed: ClipResult[] = [];
    for (const c of this.results) {
      if (!c.file || c.manual || typeof c.rating !== 'number' || c.rating >= bar) continue;
      if (!c.createdAtMs || c.createdAtMs < sessionStart || now - c.createdAtMs < graceMs) continue;
      const key = path.relative(root, path.join(this.outDir, c.file)).split(path.sep).join('/');
      const mine = labels[key];
      if (typeof mine === 'number' && mine >= bar) continue;
      if (feedback[key]?.downloaded) continue;
      try {
        const st = JSON.parse(fs.readFileSync(path.join(this.outDir, '.originals', c.file.replace(/\.mp4$/i, '.edit.json')), 'utf8')) as { updatedAt?: string };
        if (st.updatedAt && Date.parse(st.updatedAt) - c.createdAtMs > 5 * 60_000) continue;
      } catch {
        // never edited
      }
      doomed.push(c);
    }
    if (!doomed.length) return;
    for (const c of doomed) {
      await deleteClipFiles(this.outDir, c.file!);
      this.pushLog(`Auto-deleted ${c.file} (rated ${c.rating}/10 < ${bar}; not downloaded, rated or edited within ${ad.afterMin ?? 30} min)`);
    }
    this.results = this.results.filter((c) => !doomed.includes(c));
    const manifestFile = path.join(this.outDir, 'clips.json');
    try {
      const m = JSON.parse(await fs.promises.readFile(manifestFile, 'utf8')) as { clips?: ClipResult[] };
      m.clips = (m.clips ?? []).filter((c) => !doomed.some((d) => d.file === c.file));
      await fs.promises.writeFile(manifestFile, JSON.stringify(m, null, 2), 'utf8');
    } catch {
      // manifest rewritten on the next save anyway
    }
  }

  /**
   * Keep a quick (stream-copied, not rendered) cut of a rejected capture in "<session>-rejected", shown in the
   * Library as its own group. Download one = it was good and we missed it; delete = correctly rejected. Only the
   * newest MAX_REJECTS are kept. Off by default; opt in with keepRejects: true.
   */
  private async saveReject(
    src: string,
    offsetSec: number,
    durSec: number,
    info: { stage: 'quality' | 'rating'; trigger: string; quality: number; rating?: number; notes: string[]; game: string }
  ): Promise<void> {
    if (this.opts.keepRejects !== true || durSec <= 1) return;
    const MAX_REJECTS = 30;
    try {
      const dir = `${this.outDir}-rejected`;
      await fs.promises.mkdir(dir, { recursive: true });
      const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
      const file = `${stamp}-${info.stage}-${info.rating ?? `q${info.quality}`}.mp4`.replace(/[^\w.-]/g, '_');
      await run(
        FFMPEG,
        ['-y', '-v', 'error', '-ss', Math.max(0, offsetSec).toFixed(2), '-t', durSec.toFixed(2), '-i', src, '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', path.join(dir, file)],
        { timeoutMs: 60000 }
      );
      const manifestPath = path.join(dir, 'clips.json');
      let manifest: { createdAt: string; source: Record<string, string>; clips: Array<Record<string, unknown>> };
      try {
        manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
      } catch {
        manifest = {
          createdAt: new Date().toISOString(),
          source: { type: 'twitch-live', login: this.login, title: `Rejected — review (${this.login})`, game: info.game },
          clips: [],
        };
      }
      manifest.clips.push({
        rank: manifest.clips.length + 1,
        file,
        title: `${info.stage === 'quality' ? 'Failed quality' : `Rated ${info.rating}/10`} · ${info.trigger}`.slice(0, 90),
        startSec: Number(offsetSec.toFixed(1)),
        endSec: Number((offsetSec + durSec).toFixed(1)),
        score: 0,
        reasons: [`REJECTED (${info.stage}, quality ${info.quality}/100${info.rating !== undefined ? `, rating ${info.rating}/10` : ''})`, info.trigger, ...info.notes],
        layout: 'raw capture (not rendered)',
        // the rating it was rejected with, so the Library badge matches the title instead of re-rating it
        ...(info.rating !== undefined ? { rating: info.rating, ratingNotes: info.notes } : {}),
        createdAtMs: Date.now(),
      });
      // keep only the newest ones
      while (manifest.clips.length > MAX_REJECTS) {
        const old = manifest.clips.shift();
        if (old?.file) await fs.promises.rm(path.join(dir, String(old.file)), { force: true });
      }
      await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    } catch (err) {
      this.pushLog(`Couldn't keep the rejected capture for review: ${(err as Error).message.split('\n')[0]}`, true);
    }
  }

  /**
   * Expression samples of the whole capture, read only where we know the streamer's face is: the facecam
   * pane of a split layout, or the full frame on camera-only categories (Just Chatting / IRL). Elsewhere the
   * only faces on screen may be game characters, so no face signal is better than a wrong one.
   */
  private async readFace(file: string, layout: Layout, game: string): Promise<FaceSample[] | null> {
    if (this.opts.faceReactions === false) return null;
    const fullCam = layout.mode !== 'split' && this.opts.layout !== 'full' && isFullCamGame(game, this.opts.fullCamGames);
    if (!(layout.mode === 'split' && layout.cam) && !fullCam) return null;
    if (!(await localCapabilities()).face) {
      if (!this.faceUnavailableLogged) this.pushLog('Face reactions need MediaPipe (npm run setup:python) — skipping', true);
      this.faceUnavailableLogged = true;
      return null;
    }
    this.pushLog("Reading the streamer's face…");
    try {
      const { samples } = await analyzeExpressions(file, { fps: 4, cam: layout.mode === 'split' ? layout.cam : undefined });
      return samples;
    } catch (e) {
      this.pushLog(`Face analysis failed: ${(e as Error).message.split('\n').slice(-1)[0]}`, true);
      return null;
    }
  }

  /** face boxes per sampled frame, accumulated across captures (most recent 32 frames) */
  private camFrames: number[][][] = [];
  private autoCam: Layout | null = null;
  private camNoOpenCvLogged = false;
  private lastAlertSkipLog = 0;

  /**
   * Find the streamer's facecam automatically: sample 8 frames across this capture, detect faces, and keep a
   * running history across captures. A face that sits in the same spot in most frames is the facecam (game
   * characters move); decideLayout turns it into a split layout. Skipped when a cam preset / fixed layout is set.
   */
  private async learnFacecam(file: string, durSec: number, aspect: number, game: string): Promise<void> {
    if (this.opts.cam || this.opts.layout === 'full' || this.opts.layout === 'blur-bg') return;
    if (this.opts.layout === 'auto' && isFullCamGame(game, this.opts.fullCamGames)) return;
    this.loadFacecamHistory(aspect);
    if (!(await localCapabilities()).opencv) {
      if (!this.camNoOpenCvLogged) this.pushLog('Facecam auto-detect needs OpenCV (npm run setup:python) — using centre crop', true);
      this.camNoOpenCvLogged = true;
      return;
    }
    const jpgs: string[] = [];
    for (let k = 0; k < 8; k++) {
      const jpg = path.join(this.workDir, `cam-${k}.jpg`);
      try {
        await extractFrame(file, Math.max(0.2, (durSec * (k + 0.5)) / 8), jpg);
        jpgs.push(jpg);
      } catch {
        // unreadable frame
      }
    }
    if (!jpgs.length) return;
    const faces = await detectFaces(jpgs).catch(() => [] as number[][][]);
    await Promise.all(jpgs.map((j) => fs.promises.unlink(j).catch(() => undefined)));
    // Once a facecam is known, frames with no face at all (dark scenes, fullscreen cutscenes, cam briefly hidden)
    // say nothing about where it is. Counting them let a few dark captures flip a known facecam back to a centre
    // crop that cut the streamer off at the frame edge. A real layout change still wins: the old spot stops
    // showing up in frames that do have faces. Before a cam is found, empty frames still count (no bogus cams).
    const seen = this.autoCam ? faces.filter((f) => f.length > 0) : faces;
    this.camFrames = [...this.camFrames, ...seen].slice(-32);
    if (faces.some((f) => f.length > 0)) this.saveFacecamHistory();
    const decided = decideLayout(this.camFrames, aspect);
    const had = this.autoCam;
    this.autoCam = decided.mode === 'split' ? decided : null;
    if (this.autoCam && (!had || had.note !== this.autoCam.note)) this.pushLog(`Facecam found: ${this.autoCam.note}`);
    else if (!this.autoCam && had) this.pushLog(`Facecam no longer found (${decided.note}) — back to centre crop`);
  }

  private camHistoryLoaded = false;

  /** Where this channel's facecam was found last session: <outDir>/<channel>/facecam.json (face boxes per frame). */
  private facecamFile(): string {
    return path.join(path.dirname(this.outDir), 'facecam.json');
  }

  /** Start from the facecam spot learned in earlier sessions, so the first clips of a stream aren't centre crops. */
  private loadFacecamHistory(aspect: number): void {
    if (this.camHistoryLoaded) return;
    this.camHistoryLoaded = true;
    try {
      const saved = JSON.parse(fs.readFileSync(this.facecamFile(), 'utf8')) as { frames?: number[][][] };
      const frames = (saved.frames ?? []).filter((f) => Array.isArray(f) && f.length > 0);
      if (!frames.length) return;
      this.camFrames = [...frames, ...this.camFrames].slice(-32);
      const decided = decideLayout(this.camFrames, aspect);
      if (decided.mode === 'split') {
        this.autoCam = decided;
        this.pushLog(`Facecam remembered from last stream: ${decided.note}`);
      }
    } catch {
      // first time on this channel
    }
  }

  private saveFacecamHistory(): void {
    const file = this.facecamFile();
    fs.promises
      .mkdir(path.dirname(file), { recursive: true })
      .then(() => fs.promises.writeFile(file, JSON.stringify({ updatedAt: new Date().toISOString(), frames: this.camFrames }) + '\n', 'utf8'))
      .catch(() => undefined);
  }

  private resolveLayout(aspect: number, game: string): Layout {
    if (!this.opts.cam && this.autoCam && this.opts.layout !== 'full' && this.opts.layout !== 'blur-bg') {
      return { ...this.autoCam, note: `auto-detected ${this.autoCam.note}` };
    }
    if (this.opts.cam) {
      return {
        mode: 'split',
        cam: camBoxAroundFace(this.opts.cam.x, this.opts.cam.y, this.opts.cam.w / 3.4, aspect),
        focusX: 0.5,
        source: 'manual',
        note: 'preset facecam position (--cam / config)',
      };
    }
    if (this.opts.layout === 'blur-bg') {
      return { mode: 'blur-bg', focusX: 0.5, source: 'manual', note: 'full 16:9 over blurred background' };
    }
    if (this.opts.layout === 'full' || (this.opts.layout === 'auto' && isFullCamGame(game, this.opts.fullCamGames))) {
      return { mode: 'full', focusX: 0.5, source: 'default', note: 'full centre crop' };
    }
    if (this.opts.layout === 'split') {
      return {
        mode: 'split',
        cam: camBoxAroundFace(0.12, 0.8, 0.06, aspect),
        focusX: 0.5,
        source: 'manual',
        note: 'split layout with default corner cam',
      };
    }
    return { mode: 'full', focusX: 0.5, source: 'default', note: 'centre crop' };
  }

  getStatus(): LiveStatus {
    const bufferSec = Math.round(this.buffer.reduce((acc, s) => acc + s.durationSec, 0));
    return {
      active: this.active,
      channel: this.login,
      title: this.streamInfo?.title || '',
      game: this.streamInfo?.game || '',
      viewers: this.streamInfo?.viewers || 0,
      startedAt: this.startedAt,
      currentRate: this.lastStats.rate,
      baselineRate: this.lastStats.baseline,
      hypeRatio: this.lastStats.hypeRatio,
      bufferSec,
      clipsCreated: this.results.length,
      rendering: this.rendering,
      logs: [...this.logs],
    };
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.evalTimer) clearInterval(this.evalTimer);
    this.evalTimer = null;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    this.buffer = [];
    this.seenUrls.clear();
    this.mapFiles.clear();
    fs.promises.rm(this.workDir, { recursive: true, force: true }).catch(() => undefined);
    this.pushLog('Live sniper stopped.');
  }
}
