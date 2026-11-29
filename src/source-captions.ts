/**
 * Is the video already captioned? Game cutscene subtitles (GTA's own) and a streamer's live-caption overlay are
 * baked into the stream; burning our captions on top stacks two or three lines of the same words. This finds the
 * stretches where the source already shows captions, so our captions stay off there.
 *
 * Per frame, scripts/helper.py (textbands) finds caption-shaped text lines in the lower half. What makes a caption
 * a caption is that it keeps coming back on the same row: one-off scene text (a sign, a shirt, a HUD prompt) lands
 * at a different height each time, so only rows seen in several samples count.
 */
import { type TextBandSample, detectTextBands, localCapabilities } from './local-ml.ts';

export type Span = [number, number];

/** Rows within this (normalized y of the line's centre) are the same caption row */
const ROW_TOL = 0.03;

export function captionSpansFromSamples(
  samples: TextBandSample[],
  opts: { minHits?: number; minShare?: number; gapSec?: number; padSec?: number } = {}
): Span[] {
  if (!samples.length) return [];
  const minHits = Math.max(opts.minHits ?? 3, Math.ceil(samples.length * (opts.minShare ?? 0.12)));
  const gap = opts.gapSec ?? 1.2;
  const pad = opts.padSec ?? 0.4;

  // cluster line centres into rows
  const rows: Array<{ y: number; n: number; ts: Set<number> }> = [];
  const lines = samples.flatMap((s) => s.boxes.map((b) => ({ t: s.t, y: b[1] + b[3] / 2 })));
  for (const l of [...lines].sort((a, b) => a.y - b.y)) {
    const r = rows.find((k) => Math.abs(k.y - l.y) <= ROW_TOL);
    if (r) {
      r.y = (r.y * r.n + l.y) / (r.n + 1);
      r.n++;
      r.ts.add(l.t);
    } else rows.push({ y: l.y, n: 1, ts: new Set([l.t]) });
  }
  const captionRows = rows.filter((r) => r.ts.size >= minHits);
  if (!captionRows.length) return [];

  const hitTimes = samples
    .filter((s) => s.boxes.some((b) => captionRows.some((r) => Math.abs(b[1] + b[3] / 2 - r.y) <= ROW_TOL)))
    .map((s) => s.t)
    .sort((a, b) => a - b);
  const step = samples.length > 1 ? (samples[samples.length - 1].t - samples[0].t) / (samples.length - 1) : 0.5;
  const spans: Span[] = [];
  for (const t of hitTimes) {
    const last = spans[spans.length - 1];
    if (last && t - last[1] <= gap) last[1] = t + step;
    else spans.push([t, t + step]);
  }
  return spans.map(([s, e]) => [Math.max(0, round2(s - pad)), round2(e + pad)] as Span);
}

/** Share of [start, end] covered by spans */
export function coveredShare(spans: Span[], start: number, end: number): number {
  const len = end - start;
  if (len <= 0) return spans.some(([s, e]) => start >= s && start <= e) ? 1 : 0;
  let covered = 0;
  for (const [s, e] of spans) covered += Math.max(0, Math.min(e, end) - Math.max(s, start));
  return Math.min(1, covered / len);
}

/** Stretches of `video` that already show captions; [] when OpenCV isn't installed or detection fails. */
export async function sourceCaptionSpans(video: string): Promise<Span[]> {
  if (!(await localCapabilities()).opencv) return [];
  try {
    return captionSpansFromSamples(await detectTextBands(video, 2));
  } catch {
    return [];
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
