/**
 * Reaction-aware edit plan for a clip: tighten dead air and hold a freeze frame on a big reaction.
 *
 *   - dead air: a pause between spoken words ≥ 1s where the audio is also quiet (no game action either)
 *     is shortened to ~0.45s. Never near the reaction (a silent laugh is quiet and wordless, but it's the
 *     point of the clip), never more than 30% of the clip, never below 12s.
 *   - freeze: a shocked / scared reaction holds its frame for ~0.35s (audio drops out for the hit sound).
 *
 * All times are seconds from the start of the clip window (render offset). The plan is executed by
 * renderClip (one streaming pass: select + loop, so no frames are buffered) and mapTime() moves captions,
 * the peak and the reaction onto the edited timeline.
 */
import type { Word } from './local-ml.ts';
import { median } from './scoring.ts';

export type ReactionKind = 'laugh' | 'shock' | 'yell' | 'scare';

export interface EditPlan {
  /** source ranges kept, in order */
  keep: Array<[number, number]>;
  /** hold the frame at this source time (must be inside a kept range) */
  freeze?: { atSec: number; durSec: number };
}

export const MIN_GAP_SEC = 1.0;
const KEEP_PAD_SEC = 0.25;
const KEEP_PAD_AFTER_SEC = 0.2;
const MAX_CUT_SHARE = 0.3;
const MIN_OUT_SEC = 12;
export const FREEZE_SEC = 0.35;

/** Clip length after the edit. */
export function editDuration(plan: EditPlan): number {
  return plan.keep.reduce((a, [s, e]) => a + (e - s), 0) + (plan.freeze?.durSec ?? 0);
}

/** Seconds removed by dead-air cuts. */
export function cutSeconds(plan: EditPlan, sourceDur: number): number {
  return Math.max(0, sourceDur - plan.keep.reduce((a, [s, e]) => a + (e - s), 0));
}

/** Source time → edited time. Times inside a cut land on the cut point. */
export function mapTime(plan: EditPlan, t: number): number {
  let out = 0;
  for (const [s, e] of plan.keep) {
    if (t < s) break;
    out += Math.min(t, e) - s;
    if (t <= e) break;
  }
  if (plan.freeze && t > plan.freeze.atSec) out += plan.freeze.durSec;
  return out;
}

export function mapWords(plan: EditPlan, words: Word[]): Word[] {
  return words.map((w) => ({ ...w, s: mapTime(plan, w.s), e: Math.max(mapTime(plan, w.s) + 0.05, mapTime(plan, w.e)) }));
}

export function isTrivial(plan: EditPlan, sourceDur: number): boolean {
  return !plan.freeze && plan.keep.length === 1 && plan.keep[0][0] <= 0.01 && plan.keep[0][1] >= sourceDur - 0.01;
}

/**
 * Dead-air cuts from word timings + per-second loudness (dBFS, index 0 = clip start).
 * `protect` ranges (around the reaction) are never cut.
 */
export function planEdit(opts: {
  durSec: number;
  words: Word[];
  loud: number[];
  protect?: Array<[number, number]>;
  freezeAt?: number;
  cutDeadAir?: boolean;
  /** never cut the clip below this (default 12s; Shorts-style clips go down to ~9s) */
  minOutSec?: number;
}): EditPlan {
  const { durSec, loud } = opts;
  const words = [...opts.words].filter((w) => w.e > 0 && w.s < durSec).sort((a, b) => a.s - b.s);
  const protect = opts.protect ?? [];
  const med = median(loud.slice(0, Math.ceil(durSec)));
  const cuts: Array<[number, number]> = [];

  if (opts.cutDeadAir !== false && words.length >= 2 && Number.isFinite(med)) {
    const gaps: Array<{ s: number; e: number; len: number }> = [];
    for (let i = 0; i + 1 < words.length; i++) {
      const s = words[i].e;
      const e = words[i + 1].s;
      if (e - s < MIN_GAP_SEC) continue;
      // loudness of the seconds fully inside the gap (or the one holding its middle when it's short)
      let secs: number[] = [];
      for (let k = Math.ceil(s); k + 1 <= Math.floor(e); k++) secs.push(loud[k]);
      if (!secs.length) secs = [loud[Math.floor((s + e) / 2)]];
      secs = secs.filter(Number.isFinite);
      if (!secs.length || Math.max(...secs) > med - 3) continue; // game was doing something: keep
      const cs = s + KEEP_PAD_SEC;
      const ce = e - KEEP_PAD_AFTER_SEC;
      if (ce - cs < 0.3) continue;
      if (protect.some(([a, b]) => cs < b && ce > a)) continue;
      gaps.push({ s: cs, e: ce, len: ce - cs });
    }
    // biggest pauses first, within the budget
    const budget = Math.min(durSec * MAX_CUT_SHARE, Math.max(0, durSec - (opts.minOutSec ?? MIN_OUT_SEC)));
    let used = 0;
    for (const g of gaps.sort((a, b) => b.len - a.len)) {
      if (used + g.len > budget) continue;
      cuts.push([g.s, g.e]);
      used += g.len;
    }
    cuts.sort((a, b) => a[0] - b[0]);
  }

  const keep: Array<[number, number]> = [];
  let t = 0;
  for (const [s, e] of cuts) {
    if (s > t) keep.push([round3(t), round3(s)]);
    t = e;
  }
  if (t < durSec) keep.push([round3(t), round3(durSec)]);

  const plan: EditPlan = { keep };
  const f = opts.freezeAt;
  if (f !== undefined && Number.isFinite(f) && f > 0.5 && f < durSec - 0.5 && keep.some(([s, e]) => f >= s && f <= e)) {
    plan.freeze = { atSec: round3(f), durSec: FREEZE_SEC };
  }
  return plan;
}

/**
 * ffmpeg filters that apply the plan to input 0, producing [vcut] and [acut] at `fps` / 48 kHz stereo.
 * Video streams through select + loop (nothing is buffered); audio is small, so the freeze's silence is
 * spliced in with asplit/concat.
 */
export function buildEditFilters(plan: EditPlan, fps: number, hasAudio: boolean): string[] {
  const between = (v: string) => plan.keep.map(([s, e]) => `between(${v},${s.toFixed(3)},${e.toFixed(3)})`).join('+');
  const out: string[] = [];
  let v = `[0:v]setpts=PTS-STARTPTS,fps=${fps},select='${between('t')}',setpts=N/(${fps}*TB)`;
  if (plan.freeze) {
    const idx = Math.max(0, Math.round(mapTime(plan, plan.freeze.atSec) * fps));
    const frames = Math.max(1, Math.round(plan.freeze.durSec * fps));
    v += `,loop=loop=${frames}:size=1:start=${idx},setpts=N/(${fps}*TB)`;
  }
  out.push(`${v}[vcut]`);

  const fmt = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';
  const outDur = editDuration(plan);
  const a = hasAudio
    ? `[0:a]asetpts=PTS-STARTPTS,aresample=48000,${fmt},aselect='${between('t')}',asetpts=N/SR/TB`
    : `anullsrc=r=48000:cl=stereo,atrim=duration=${(outDur - (plan.freeze?.durSec ?? 0)).toFixed(3)},${fmt}`;
  if (!plan.freeze) {
    out.push(`${a}[acut]`);
  } else {
    const at = mapTime(plan, plan.freeze.atSec).toFixed(3);
    out.push(`${a},asplit=2[acut_a][acut_b]`);
    out.push(`[acut_a]atrim=end=${at}[acut_1]`);
    out.push(`[acut_b]atrim=start=${at},asetpts=PTS-STARTPTS[acut_2]`);
    out.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${plan.freeze.durSec.toFixed(3)},${fmt}[acut_z]`);
    out.push('[acut_1][acut_z][acut_2]concat=n=3:v=0:a=1[acut]');
  }
  return out;
}

function round3(x: number) {
  return Math.round(x * 1000) / 1000;
}
