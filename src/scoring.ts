/**
 * Highlight detection from measurable signals. Deterministic: same inputs → same clips.
 *
 *  - community clips: viewers clipped this exact part of the VOD (weighted by views)
 *  - chat rate:       messages/sec spike vs the stream's normal level
 *  - chat hype:       share of laugh / hype / "clip it" messages
 *  - loudness:        streamer/game audio louder than the surrounding few minutes
 */
import type { ChatSample, CommunityClip } from './twitch.ts';

export interface Signals {
  /** timeline origin in source seconds */
  startSec: number;
  /** timeline length in seconds */
  length: number;
  communityClips: CommunityClip[];
  chat: ChatSample[];
  /** dBFS per second relative to startSec; NaN where not measured */
  loudness: number[];
}

export interface PickOptions {
  count: number;
  targetLen: number;
  minLen: number;
  maxLen: number;
  /** chat reacts after the moment happens; shift chat earlier by this much */
  chatDelaySec: number;
  /** minimum combined score (0..1) required to keep a moment */
  minScore?: number;
  /**
   * at most `max` moments per `windowSec` stretch, and no "much weaker than the best" cutoff: a candidate pool for
   * judging should cover the whole range, not 20 picks from one burst of chat spam
   */
  spread?: { windowSec: number; max: number };
}

export interface Moment {
  startSec: number;
  endSec: number;
  peakSec: number;
  score: number;
  reasons: string[];
  /** title of the most-viewed community clip covering this moment, if any */
  viewerTitle?: string;
}

export const DEFAULT_PICK: PickOptions = { count: 5, targetLen: 30, minLen: 15, maxLen: 60, chatDelaySec: 6 };

const WEIGHTS = { clips: 0.45, chat: 0.25, hype: 0.15, loud: 0.15 };

export function median(xs: number[]): number {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (v.length === 0) return NaN;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** q-th quantile (0..1) with linear interpolation; NaN for empty input. */
export function quantile(xs: number[], q: number): number {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (v.length === 0) return NaN;
  const pos = Math.min(1, Math.max(0, q)) * (v.length - 1);
  const lo = Math.floor(pos);
  return v[lo] + (v[Math.min(v.length - 1, lo + 1)] - v[lo]) * (pos - lo);
}

/** Robust z-score (median/MAD) scaled into 0..1 where 1 ≈ 4 deviations above normal. NaN → 0. */
export function spikeScore(xs: number[]): number[] {
  const med = median(xs);
  const mad = median(xs.map((x) => Math.abs(x - med)));
  const scale = 1.4826 * (Number.isFinite(mad) ? mad : 0) + 1e-6;
  // when most values are identical (MAD≈0) fall back to std-dev so spikes still register
  const finite = xs.filter(Number.isFinite);
  const mean = finite.reduce((a, b) => a + b, 0) / Math.max(1, finite.length);
  const sd = Math.sqrt(finite.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, finite.length)) + 1e-6;
  const s = mad > 1e-6 ? scale : sd;
  return xs.map((x) => (Number.isFinite(x) ? Math.max(0, Math.min(1, (x - med) / s / 4)) : 0));
}

export function movingAverage(xs: number[], radius: number): number[] {
  const n = xs.length;
  const sum = new Float64Array(n + 1);
  const cnt = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const ok = Number.isFinite(xs[i]);
    sum[i + 1] = sum[i] + (ok ? xs[i] : 0);
    cnt[i + 1] = cnt[i] + (ok ? 1 : 0);
  }
  return xs.map((_, i) => {
    const a = Math.max(0, i - radius);
    const b = Math.min(n, i + radius + 1);
    const c = cnt[b] - cnt[a];
    return c > 0 ? (sum[b] - sum[a]) / c : NaN;
  });
}

function interpolate(samples: ChatSample[], key: 'rate' | 'hype', t: number): number {
  if (samples.length === 0) return NaN;
  if (t <= samples[0].t) return samples[0][key];
  const last = samples[samples.length - 1];
  if (t >= last.t) return last[key];
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const f = (t - a.t) / Math.max(1e-6, b.t - a.t);
  return a[key] + (b[key] - a[key]) * f;
}

interface Tracks {
  clips: number[];
  chat: number[];
  hype: number[];
  loud: number[];
  loudResidual: number[];
  chatRate: number[];
  chatHype: number[];
  combined: number[];
}

export function buildTracks(sig: Signals, opts: PickOptions): Tracks {
  const L = Math.max(1, Math.floor(sig.length));
  const clipsRaw = new Array<number>(L).fill(0);
  for (const c of sig.communityClips) {
    const w = Math.log1p(Math.max(0, c.views)) + 1;
    const a = Math.max(0, Math.floor(c.offsetSec - sig.startSec));
    const b = Math.min(L, Math.ceil(c.offsetSec - sig.startSec + c.durationSec));
    for (let t = a; t < b; t++) clipsRaw[t] += w;
  }
  const clipMax = Math.max(0, ...clipsRaw);
  const clips = clipsRaw.map((x) => (clipMax > 0 ? x / clipMax : 0));

  const chatRate = new Array<number>(L);
  const chatHype = new Array<number>(L);
  for (let i = 0; i < L; i++) {
    const t = sig.startSec + i + opts.chatDelaySec;
    chatRate[i] = interpolate(sig.chat, 'rate', t);
    chatHype[i] = interpolate(sig.chat, 'hype', t) * chatRate[i];
  }
  const hasChat = sig.chat.filter((s) => s.rate > 0).length >= 5;
  const chat = hasChat ? spikeScore(chatRate) : new Array<number>(L).fill(0);
  const hype = hasChat ? spikeScore(chatHype) : new Array<number>(L).fill(0);

  const loudIn = Array.from({ length: L }, (_, i) => (i < sig.loudness.length ? sig.loudness[i] : NaN));
  const local = movingAverage(loudIn, 90);
  const loudResidual = loudIn.map((x, i) => (Number.isFinite(x) && Number.isFinite(local[i]) ? x - local[i] : NaN));
  const hasLoud = loudResidual.some(Number.isFinite);
  const loud = hasLoud ? spikeScore(loudResidual) : new Array<number>(L).fill(0);

  const present = {
    clips: clipMax > 0,
    chat: hasChat,
    hype: hasChat,
    loud: hasLoud,
  };
  const wSum = (Object.keys(WEIGHTS) as Array<keyof typeof WEIGHTS>).reduce((a, k) => a + (present[k] ? WEIGHTS[k] : 0), 0) || 1;
  const raw = clips.map(
    (_, i) =>
      ((present.clips ? WEIGHTS.clips * clips[i] : 0) +
        (present.chat ? WEIGHTS.chat * chat[i] : 0) +
        (present.hype ? WEIGHTS.hype * hype[i] : 0) +
        (present.loud ? WEIGHTS.loud * loud[i] : 0)) /
      wSum
  );
  const combined = movingAverage(raw, 3).map((x) => (Number.isFinite(x) ? x : 0));
  return { clips, chat, hype, loud, loudResidual, chatRate, chatHype, combined };
}

function argminLoud(loud: number[], from: number, to: number, fallback: number): number {
  let best = fallback;
  let bestVal = Infinity;
  for (let t = Math.max(0, Math.round(from)); t <= Math.min(loud.length - 1, Math.round(to)); t++) {
    if (Number.isFinite(loud[t]) && loud[t] < bestVal) {
      bestVal = loud[t];
      best = t;
    }
  }
  return best;
}

export function pickMoments(sig: Signals, opts: PickOptions = DEFAULT_PICK): Moment[] {
  const L = Math.max(1, Math.floor(sig.length));
  const tr = buildTracks(sig, opts);
  const score = [...tr.combined];
  const chatMedian = median(tr.chatRate);
  const moments: Moment[] = [];
  let best = 0;

  for (let guard = 0; moments.length < opts.count && guard < opts.count * 20; guard++) {
    const k = moments.length;
    let peak = -1;
    let peakVal = 0;
    for (let i = 0; i < L; i++) {
      if (score[i] > peakVal) {
        peakVal = score[i];
        peak = i;
      }
    }
    // a judging pool ignores minScore: audio alone tops out at 0.15 of the combined score, and the judge filters anyway
    const floor = opts.spread ? 0.02 : Math.max(0.02, opts.minScore ?? 0);
    if (peak < 0 || peakVal <= floor) break;
    if (k === 0) best = peakVal;
    else if (!opts.spread && peakVal < best * 0.25) break;

    const peakAbs = sig.startSec + peak;
    const covering = sig.communityClips
      .filter((c) => c.offsetSec <= peakAbs && peakAbs < c.offsetSec + c.durationSec)
      .sort((a, b) => b.views - a.views)[0];

    let s: number;
    let e: number;
    if (covering) {
      s = covering.offsetSec - sig.startSec;
      e = s + covering.durationSec;
    } else {
      s = peak - 0.6 * opts.targetLen;
      e = peak + 0.4 * opts.targetLen;
    }
    if (e - s < opts.minLen) {
      const need = opts.minLen - (e - s);
      s -= need * 0.6;
      e += need * 0.4;
    }
    if (e - s > opts.maxLen) {
      s = Math.max(s, peak - 0.6 * opts.maxLen);
      e = s + opts.maxLen;
    }
    if (s < 0) {
      e -= s;
      s = 0;
    }
    if (e > L) {
      s = Math.max(0, s - (e - L));
      e = L;
    }

    // start/end on the quietest nearby second so we don't cut into the middle of a shout
    s = argminLoud(sig.loudness, s - 3, s + 2, s);
    e = argminLoud(sig.loudness, e - 2, e + 4, e);
    if (e - s < opts.minLen * 0.8) e = Math.min(L, s + opts.minLen);

    const absS = sig.startSec + s;
    const absE = sig.startSec + e;
    if (moments.some((m) => absS < m.endSec && absE > m.startSec)) {
      // this peak sits right next to a moment we already have — drop it and look elsewhere
      for (let i = Math.max(0, peak - 5); i < Math.min(L, peak + 6); i++) score[i] = 0;
      continue;
    }

    const a = Math.max(0, Math.floor(s));
    const b = Math.min(L, Math.ceil(e));
    const reasons: string[] = [];
    const inWin = sig.communityClips.filter((c) => c.offsetSec < sig.startSec + b && c.offsetSec + c.durationSec > sig.startSec + a);
    if (inWin.length) {
      const views = inWin.reduce((acc, c) => acc + c.views, 0);
      reasons.push(`${inWin.length} viewer clip${inWin.length > 1 ? 's' : ''} (${formatCount(views)} views)`);
    }
    const winRate = Math.max(...tr.chatRate.slice(a, b).filter(Number.isFinite), 0);
    if (Number.isFinite(chatMedian) && chatMedian > 0 && winRate > chatMedian * 1.5) {
      reasons.push(`chat ${(winRate / chatMedian).toFixed(1)}× normal speed`);
    }
    if (Math.max(...tr.hype.slice(a, b), 0) > 0.3) reasons.push('laugh/hype spam in chat');
    const loudPeak = Math.max(...tr.loudResidual.slice(a, b).filter(Number.isFinite), -Infinity);
    if (loudPeak > 4) reasons.push(`audio +${loudPeak.toFixed(0)} dB over surroundings`);

    moments.push({
      startSec: round1(sig.startSec + s),
      endSec: round1(sig.startSec + e),
      peakSec: peakAbs,
      score: Number(peakVal.toFixed(3)),
      reasons,
      viewerTitle: covering?.title,
    });
    if (opts.spread) {
      // this stretch has its share: look elsewhere for the next candidates
      const half = opts.spread.windowSec / 2;
      const near = moments.filter((m) => Math.abs(m.peakSec - peakAbs) < half).length;
      if (near >= opts.spread.max) for (let i = Math.max(0, Math.floor(peak - half)); i < Math.min(L, Math.ceil(peak + half)); i++) score[i] = 0;
    }

    const pad = opts.targetLen / 2;
    for (let i = Math.max(0, Math.floor(s - pad)); i < Math.min(L, Math.ceil(e + pad)); i++) score[i] = 0;
  }
  return moments;
}

function round1(x: number) {
  return Math.round(x * 10) / 10;
}

export function formatCount(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}

/** Merge [a,b] ranges that overlap or touch. */
export function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

/**
 * Deterministic smart-trim for a long raw capture (e.g. 90s live DVR window):
 * finds the highest-energy reaction peak, trims dead air/quiet buildup before and after,
 * and snaps edges to natural quiet pauses.
 */
export function smartTrimFromLoudness(
  loudness: number[],
  opts: { minLen?: number; maxLen?: number; targetLen?: number; /** expected event time (e.g. chat trigger - 8s lag) to focus peak search */ anchorSec?: number } = {}
): { startSec: number; endSec: number; peakSec: number; trimmed: boolean } {
  const L = loudness.length;
  if (L === 0) return { startSec: 0, endSec: 0, peakSec: 0, trimmed: false };
  const minLen = Math.min(L, opts.minLen ?? 20);
  const maxLen = Math.min(L, opts.maxLen ?? 90);
  if (L <= minLen) return { startSec: 0, endSec: L, peakSec: Math.floor(L / 2), trimmed: false };

  const smooth = movingAverage(loudness, 1);
  // If an anchor timestamp is given (temporal chat-to-audio alignment), search within [anchor-18 .. anchor+12] first
  const searchFrom = opts.anchorSec !== undefined ? Math.max(0, Math.floor(opts.anchorSec - 18)) : 0;
  const searchTo = opts.anchorSec !== undefined ? Math.min(L - 1, Math.ceil(opts.anchorSec + 12)) : L - 1;
  let peakSec = opts.anchorSec !== undefined ? Math.max(0, Math.min(L - 1, Math.round(opts.anchorSec))) : Math.floor(L / 2);
  let peakVal = -Infinity;
  for (let i = searchFrom; i <= searchTo; i++) {
    const v = Number.isFinite(smooth[i]) ? smooth[i] : loudness[i];
    if (Number.isFinite(v) && v > peakVal) {
      peakVal = v;
      peakSec = i;
    }
  }

  const med = median(loudness);
  const floor = Number.isFinite(med) ? med : -35;
  const activeThresh = floor + Math.max(2.0, (peakVal - floor) * 0.22);

  // Walk backward from peak while energy stays active (allow up to 3s natural pauses)
  let s = Math.max(0, peakSec - 8);
  let quietRun = 0;
  for (let t = s; t >= 0; t--) {
    if (peakSec - t > maxLen * 0.65) break;
    const v = loudness[t];
    if (Number.isFinite(v) && v >= activeThresh) {
      s = t;
      quietRun = 0;
    } else if (++quietRun > 3) {
      break;
    }
  }

  // Walk forward from peak while energy stays active (allow up to 3s natural pauses)
  let e = Math.min(L, peakSec + 6);
  quietRun = 0;
  for (let t = e; t < L; t++) {
    if (t - s > maxLen) break;
    const v = loudness[t];
    if (Number.isFinite(v) && v >= activeThresh) {
      e = t + 1;
      quietRun = 0;
    } else if (++quietRun > 3) {
      break;
    }
  }

  // Add slight breathing room, enforce [minLen, maxLen]
  s = Math.max(0, s - 2);
  e = Math.min(L, e + 2);
  if (e - s < minLen) {
    const need = minLen - (e - s);
    s = Math.max(0, s - Math.ceil(need * 0.6));
    e = Math.min(L, s + minLen);
    if (e - s < minLen) s = Math.max(0, e - minLen);
  }
  if (e - s > maxLen) {
    s = Math.max(0, Math.min(s, peakSec - Math.floor(maxLen * 0.6)));
    e = Math.min(L, s + maxLen);
  }

  // Snap edges to nearest quiet moment so we don't cut mid-shout
  s = argminLoud(loudness, Math.max(0, s - 2), Math.min(L - 1, s + 2), s);
  e = argminLoud(loudness, Math.max(0, e - 2), Math.min(L - 1, e + 2), e);
  if (e - s < minLen * 0.8) e = Math.min(L, s + minLen);

  return {
    startSec: round1(s),
    endSec: round1(e),
    peakSec,
    trimmed: s > 1 || e < L - 1,
  };
}

/**
 * Shorts-style tight window around a moment: a short setup before it, then hold while the streamer is still
 * reacting (face, or audio well over this capture's normal level) and cut ~1s after it stops. Zero buildup,
 * zero outro: these loop better and keep average view duration high.
 *
 * `reaction` = per-second face reaction (0..1, NaN = no face) on the same timeline as `loud`.
 */
export function tightWindow(o: {
  peakSec: number;
  loud: number[];
  reaction?: number[];
  totalSec: number;
  minLen: number;
  maxLen: number;
  leadSec?: number;
}): { startSec: number; endSec: number } {
  const total = Math.max(1, o.totalSec);
  const peak = Math.max(0, Math.min(total - 1, o.peakSec));
  const lead = o.leadSec ?? 5;
  let s = Math.max(0, peak - lead);
  const med = median(o.loud);
  const active = (t: number) =>
    (o.reaction?.[t] ?? 0) >= 0.35 || (Number.isFinite(med) && Number.isFinite(o.loud[t]) && o.loud[t] >= med + 3);
  // Story moments build up ("WHO ARE THE OPPS": the text, then the fire, then the reaction). If the stretch before
  // the lead-in was already going, start where that build-up began (1-second dips allowed), up to half of maxLen
  // of setup, so the payoff still lands in the first half. A calm lead-in keeps the plain 5s.
  const maxLead = Math.max(lead, o.maxLen / 2);
  let gap = 0;
  for (let t = Math.floor(s) - 1; t >= 0 && peak - t <= maxLead; t--) {
    if (active(t)) {
      s = t;
      gap = 0;
    } else if (++gap > 1) break;
  }
  let e = Math.min(total, peak + 1.5);
  let quiet = 0;
  for (let t = Math.ceil(peak); t < Math.min(total, o.loud.length); t++) {
    if (t + 1 - s > o.maxLen) break;
    if (active(t)) {
      e = t + 1;
      quiet = 0;
    } else if (++quiet > 1) break;
  }
  e = Math.min(total, e + 1); // let the reaction land
  if (e - s < o.minLen) {
    // too short: more setup first (context), then more tail
    s = Math.max(0, e - o.minLen);
    if (e - s < o.minLen) e = Math.min(total, s + o.minLen);
  }
  if (e - s > o.maxLen) e = s + o.maxLen;
  return { startSec: round1(s), endSec: round1(e) };
}
