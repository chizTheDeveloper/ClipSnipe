/**
 * Streamer face reaction track from MediaPipe blendshapes (see analyzeExpressions in local-ml.ts).
 *
 * Raw blendshapes → four reaction features per sample:
 *   - laugh:    smile, stronger when the mouth is open too
 *   - surprise: raised brows / wide eyes, plus an open jaw
 *   - shout:    jaw wide open (talking sits around 0.05–0.3, yelling goes past 0.5)
 *   - jolt:     head jerk = face centre / size change between samples, in face widths
 *
 * Every feature is scored against a baseline (the streamer's normal face), not a fixed threshold, so a
 * naturally animated streamer doesn't look like they're always reacting and a calm one still registers.
 * Seconds without a usable face are NaN and simply don't count (no facecam ≠ boring).
 */
import type { FaceSample } from './local-ml.ts';
import { median } from './scoring.ts';

export interface FaceFeatures {
  laugh: number;
  surprise: number;
  shout: number;
  jolt: number;
}

export interface FaceBaseline {
  med: FaceFeatures;
  scale: FaceFeatures;
}

export interface FaceTrack {
  /** share of seconds with a usable face (0..1) */
  coverage: number;
  /** per-second max of each raw feature; NaN where there was no face */
  raw: Array<FaceFeatures & { t: number }>;
  /** per-second reaction vs baseline, 0..1 (1 ≈ 4 deviations over normal); NaN where there was no face */
  reaction: number[];
  /** per second: which feature drove the reaction (null where there was no face) */
  kinds: Array<keyof FaceFeatures | null>;
  peak: number;
  peakSec: number;
  /** mean of the 3 best seconds; steadier than one spike */
  burst: number;
  /** strongest absolute expression in the window (0..1), ignores the baseline */
  peakIntensity: number;
  reasons: string[];
}

const KEYS: Array<keyof FaceFeatures> = ['laugh', 'surprise', 'shout', 'jolt'];
/** smallest deviation unit per feature, so a near-motionless baseline doesn't turn every twitch into a spike */
const MIN_SCALE: FaceFeatures = { laugh: 0.05, surprise: 0.06, shout: 0.06, jolt: 0.08 };
/** how much each feature can drive the reaction; jolts alone are often just leaning in */
const FEATURE_WEIGHT: FaceFeatures = { laugh: 1, surprise: 1, shout: 0.8, jolt: 0.6 };

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const avg = (a = 0, b = 0) => (a + b) / 2;

export function sampleFeatures(s: FaceSample, prev?: FaceSample): FaceFeatures | null {
  const b = s.bs;
  if (!b) return null;
  const jaw = b.jawOpen ?? 0;
  const smile = avg(b.mouthSmileLeft, b.mouthSmileRight);
  const squint = avg(b.cheekSquintLeft, b.cheekSquintRight);
  const brow = Math.max(b.browInnerUp ?? 0, avg(b.browOuterUpLeft, b.browOuterUpRight));
  const eyes = avg(b.eyeWideLeft, b.eyeWideRight);
  let jolt = NaN;
  if (s.box && prev?.box && s.t - prev.t <= 0.6) {
    const [x, y, w, h] = s.box;
    const [px, py, pw, ph] = prev.box;
    const size = Math.max(1e-4, (w + pw) / 2);
    const move = Math.hypot(x + w / 2 - (px + pw / 2), y + h / 2 - (py + ph / 2)) / size;
    const zoom = Math.abs(w - pw) / size;
    jolt = move + zoom;
  }
  return {
    laugh: clamp01(smile * (0.5 + 0.5 * clamp01(jaw * 3)) + 0.3 * squint),
    surprise: clamp01(0.6 * Math.max(brow, clamp01(eyes * 3)) + 0.4 * clamp01(jaw * 2)),
    shout: clamp01(jaw),
    jolt,
  };
}

/** Per-second max of each feature over the samples (seconds counted from the first sample's whole second). */
export function perSecondFeatures(samples: FaceSample[]): Array<FaceFeatures & { t: number }> {
  if (samples.length === 0) return [];
  samples = [...samples].sort((a, b) => a.t - b.t);
  const t0 = Math.floor(samples[0].t);
  const L = Math.floor(samples[samples.length - 1].t) - t0 + 1;
  const out = Array.from({ length: L }, (_, i) => ({ t: t0 + i, laugh: NaN, surprise: NaN, shout: NaN, jolt: NaN }));
  for (let i = 0; i < samples.length; i++) {
    const f = sampleFeatures(samples[i], samples[i - 1]);
    if (!f) continue;
    const row = out[Math.floor(samples[i].t) - t0];
    for (const k of KEYS) {
      if (Number.isFinite(f[k])) row[k] = Number.isFinite(row[k]) ? Math.max(row[k], f[k]) : f[k];
    }
  }
  return out;
}

/**
 * The streamer's "normal face" (ideally from a long stretch of the stream). Pass several separate
 * recordings as an array of segments; their timelines are kept apart.
 */
export function faceBaseline(samples: FaceSample[] | FaceSample[][]): FaceBaseline {
  const segments = (samples.length > 0 && Array.isArray(samples[0]) ? samples : [samples]) as FaceSample[][];
  const rows = segments.flatMap(perSecondFeatures);
  const med = {} as FaceFeatures;
  const scale = {} as FaceFeatures;
  for (const k of KEYS) {
    const xs = rows.map((r) => r[k]).filter(Number.isFinite);
    const m = median(xs);
    const mad = median(xs.map((x) => Math.abs(x - m)));
    med[k] = Number.isFinite(m) ? m : 0;
    scale[k] = Math.max(MIN_SCALE[k], Number.isFinite(mad) ? 1.4826 * mad : 0);
  }
  return { med, scale };
}

/**
 * Reaction track for a window of samples. Pass a baseline built from more of the stream when you have it;
 * otherwise the window is its own baseline (fine for a 90s live capture, weaker for a tight 20s clip).
 */
export function faceReactionTrack(samples: FaceSample[], baseline: FaceBaseline = faceBaseline(samples)): FaceTrack {
  const raw = perSecondFeatures(samples);
  const kinds: Array<keyof FaceFeatures | null> = [];
  const reaction = raw.map((r) => {
    let best = NaN;
    let kind: keyof FaceFeatures | null = null;
    for (const k of KEYS) {
      if (!Number.isFinite(r[k])) continue;
      const z = clamp01((r[k] - baseline.med[k]) / baseline.scale[k] / 4) * FEATURE_WEIGHT[k];
      if (!Number.isFinite(best) || z > best) {
        best = z;
        kind = k;
      }
    }
    kinds.push(kind);
    return best;
  });
  const seen = raw.filter((r) => Number.isFinite(r.laugh)).length;
  let peak = 0;
  let peakIdx = -1;
  reaction.forEach((x, i) => {
    if (Number.isFinite(x) && x > peak) {
      peak = x;
      peakIdx = i;
    }
  });
  const top = reaction.filter(Number.isFinite).sort((a, b) => b - a).slice(0, 3);
  const burst = top.length ? top.reduce((a, b) => a + b, 0) / top.length : 0;
  const peakIntensity = Math.max(0, ...raw.flatMap((r) => [r.laugh, r.surprise, r.shout].filter(Number.isFinite)));

  const reasons: string[] = [];
  const featPeak = (k: keyof FaceFeatures) =>
    Math.max(0, ...raw.map((r) => (Number.isFinite(r[k]) ? clamp01((r[k] - baseline.med[k]) / baseline.scale[k] / 4) : 0)));
  if (featPeak('laugh') > 0.6) reasons.push('streamer laughing');
  if (featPeak('surprise') > 0.6) reasons.push('shocked face');
  if (featPeak('shout') > 0.6) reasons.push('streamer yelling');
  if (featPeak('jolt') > 0.75) reasons.push('jumped / head jerk');

  return {
    coverage: raw.length ? seen / raw.length : 0,
    raw,
    reaction,
    kinds,
    peak: round3(peak),
    peakSec: peakIdx >= 0 ? raw[peakIdx].t : NaN,
    burst: round3(burst),
    peakIntensity: round3(peakIntensity),
    reasons,
  };
}

/** What a clip's face reaction boils down to; stored in clips.json and used by the rating. */
export interface FaceSummary {
  /** 0..1: how hard the streamer visibly reacted (vs their normal face, and in absolute terms) */
  score: number;
  burst: number;
  intensity: number;
  coverage: number;
  /** true when scored as a percentile against the streamer's own rolling footage (faceNorm) */
  normalized?: boolean;
  reasons: string[];
}

/** Below this share of seconds with a face the clip can't be judged by it (no cam, cam cut off, NPC-only). */
export const MIN_FACE_COVERAGE = 0.3;

/**
 * The streamer's typical stretches: burst and peak intensity of every `windowSec` window (every `stepSec`)
 * of their recent footage. A clip is then scored by where it ranks among these, not by fixed numbers.
 */
export interface FaceNorm {
  bursts: number[];
  intensities: number[];
}

export function faceNorm(segments: FaceSample[][], base: FaceBaseline, windowSec = 18, stepSec = 3): FaceNorm {
  const bursts: number[] = [];
  const intensities: number[] = [];
  for (const seg of segments) {
    const tr = faceReactionTrack(seg, base);
    const n = tr.raw.length;
    for (let a = 0; a < n; a += stepSec) {
      const b = Math.min(n, a + windowSec);
      const finite = tr.reaction.slice(a, b).filter(Number.isFinite);
      if (finite.length >= (b - a) * MIN_FACE_COVERAGE && b - a >= Math.min(windowSec, n) * 0.6) {
        const top = finite.sort((x, y) => y - x).slice(0, 3);
        bursts.push(top.reduce((s, x) => s + x, 0) / top.length);
        intensities.push(Math.max(0, ...tr.raw.slice(a, b).flatMap((r) => [r.laugh, r.surprise, r.shout].filter(Number.isFinite))));
      }
      if (b >= n) break;
    }
  }
  return { bursts: bursts.sort((x, y) => x - y), intensities: intensities.sort((x, y) => x - y) };
}

/** Share of `sorted` below x (ties count half): 0.5 = a typical stretch, 0.95 = top 5% */
function percentile(sorted: number[], x: number): number {
  let below = 0;
  let equal = 0;
  for (const v of sorted) {
    if (v < x) below++;
    else if (v === x) equal++;
  }
  return (below + equal / 2) / sorted.length;
}

/** Fewer typical windows than this and the percentile isn't meaningful yet */
export const MIN_NORM_WINDOWS = 6;

/**
 * 0..1 face score. With the streamer's norm: how this clip ranks among their own stretches (burst and raw
 * intensity, half each), so an always-animated streamer's ordinary moments land around 0.5 and only their
 * real reactions near 1. Without one: absolute burst + intensity (full at 0.7), which over-rates expressive
 * streamers (justmaliyah scored ≥0.6 on 23 of 23 captures that way).
 */
export function summarizeFace(tr: FaceTrack, norm?: FaceNorm): FaceSummary | null {
  if (tr.coverage < MIN_FACE_COVERAGE) return null;
  const normalized = Boolean(norm && norm.bursts.length >= MIN_NORM_WINDOWS);
  const score = normalized
    ? 0.5 * percentile(norm!.bursts, tr.burst) + 0.5 * percentile(norm!.intensities, tr.peakIntensity)
    : 0.5 * tr.burst + 0.5 * Math.min(1, tr.peakIntensity / 0.7);
  return { score: round3(score), burst: tr.burst, intensity: tr.peakIntensity, coverage: round3(tr.coverage), normalized, reasons: tr.reasons };
}

/**
 * Widest the streamer's mouth opened within ±radius seconds of `sec` (jawOpen 0..1), or null when the face
 * wasn't readable then. Screaming opens the jaw well past talking (~0.05–0.3); a closed or casually talking
 * mouth during a loudness spike means the spike was the game.
 */
export function mouthOpenNear(samples: FaceSample[], sec: number, radius = 1.5): number | null {
  const near = samples.filter((s) => s.bs && Math.abs(s.t - sec) <= radius);
  if (near.length < 2) return null;
  return Math.max(...near.map((s) => s.bs!.jawOpen ?? 0));
}

/** jawOpen below this around a loud spike = the streamer wasn't screaming (closed or casual talking) */
export const MOUTH_CLOSED = 0.28;

/**
 * The clip's reaction moment for editing (zoom / freeze / sound effect): the strongest second if it's a clear
 * reaction, and what kind. A jolt alone reads as shock. Seconds are on the samples' timeline.
 */
export function reactionMoment(tr: FaceTrack, minPeak = 0.6): { atSec: number; kind: 'laugh' | 'shock' | 'yell' } | null {
  if (!(tr.peak >= minPeak) || !Number.isFinite(tr.peakSec)) return null;
  const i = tr.raw.findIndex((r) => r.t === tr.peakSec);
  const k = i >= 0 ? tr.kinds[i] : null;
  // start of the reaction = first second of the run leading up to the peak that's already reacting
  let start = i;
  while (start > 0 && (tr.reaction[start - 1] ?? 0) >= tr.peak * 0.6) start--;
  const atSec = start >= 0 ? tr.raw[start].t + 0.3 : tr.peakSec;
  return { atSec, kind: k === 'laugh' ? 'laugh' : k === 'shout' ? 'yell' : 'shock' };
}

/** Samples inside [fromSec, fromSec+durSec), re-timed to start at 0. */
export function sliceSamples(samples: FaceSample[], fromSec: number, durSec: number): FaceSample[] {
  return samples.filter((s) => s.t >= fromSec && s.t < fromSec + durSec).map((s) => ({ ...s, t: s.t - fromSec }));
}

function round3(x: number) {
  return Math.round(x * 1000) / 1000;
}
