import { FFMPEG, run } from './proc.ts';

const SAMPLE_RATE = 8000;

/**
 * Per-second RMS loudness in dBFS (-90 = silence) of a file's audio track, decoded by ffmpeg
 * and streamed so multi-hour inputs don't need to fit in memory.
 */
export async function loudnessPerSecond(input: string, opts: { seekSec?: number; durationSec?: number } = {}): Promise<number[]> {
  const args = ['-v', 'error'];
  if (opts.seekSec && opts.seekSec > 0) args.push('-ss', opts.seekSec.toFixed(3));
  if (opts.durationSec && opts.durationSec > 0) args.push('-t', opts.durationSec.toFixed(3));
  args.push('-i', input, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', '-');

  const out: number[] = [];
  let sumSq = 0;
  let n = 0;
  let carry: Buffer | null = null;

  await run(FFMPEG, args, {
    timeoutMs: 60 * 60 * 1000,
    onStdout: (chunk) => {
      let buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      carry = usable < buf.length ? buf.subarray(usable) : null;
      for (let i = 0; i < usable; i += 2) {
        const s = buf.readInt16LE(i) / 32768;
        sumSq += s * s;
        if (++n === SAMPLE_RATE) {
          out.push(toDb(sumSq / n));
          sumSq = 0;
          n = 0;
        }
      }
      buf = Buffer.alloc(0);
    },
  });
  if (n > SAMPLE_RATE / 4) out.push(toDb(sumSq / n));
  return out;
}

function toDb(meanSq: number): number {
  return meanSq > 1e-9 ? Math.max(-90, 10 * Math.log10(meanSq)) : -90;
}

/** Parses FFmpeg `scdet` + `metadata=mode=print` stderr output into motion (mafd) and peak scene-cut score. */
export function parseScdetOutput(stderr: string): { motion: number; peakCut: number } {
  const mafds: number[] = [];
  const scores: number[] = [];
  for (const m of stderr.matchAll(/lavfi\.scd\.mafd=([0-9.]+)/g)) {
    const v = Number(m[1]);
    if (Number.isFinite(v)) mafds.push(v);
  }
  for (const m of stderr.matchAll(/lavfi\.scd\.score=([0-9.]+)/g)) {
    const v = Number(m[1]);
    if (Number.isFinite(v)) scores.push(v);
  }
  // Drop the very first frame (always 0.000 since there is no previous frame to diff against)
  const validMafd = mafds.length > 1 ? mafds.slice(1) : mafds;
  const validScore = scores.length > 1 ? scores.slice(1) : scores;
  const motion = validMafd.length ? validMafd.reduce((a, b) => a + b, 0) / validMafd.length : 0;
  const peakCut = validScore.length ? Math.max(...validScore) : 0;
  return { motion: Number(motion.toFixed(2)), peakCut: Number(peakCut.toFixed(2)) };
}

/**
 * Fast zero-AI visual motion & scene-change measurement on a short clip/segment (~25ms on a 2s chunk).
 * Downscales to 160x90 @ 3fps and runs FFmpeg's `scdet` filter.
 */
export async function visualActivity(input: string): Promise<{ motion: number; peakCut: number }> {
  const { stderr } = await run(
    FFMPEG,
    ['-hide_banner', '-i', input, '-an', '-vf', 'fps=3,scale=160:90,scdet=t=5,metadata=mode=print', '-f', 'null', '-'],
    { timeoutMs: 15000 }
  );
  return parseScdetOutput(stderr);
}
