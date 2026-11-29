/** Thin wrapper around scripts/helper.py (faster-whisper + OpenCV), both optional. */
import { fileURLToPath } from 'node:url';
import { PYTHON, run } from './proc.ts';

const HELPER = fileURLToPath(new URL('../scripts/helper.py', import.meta.url));

export interface Word {
  s: number;
  e: number;
  w: string;
  p?: number;
}

export interface LocalCaps {
  whisper: boolean;
  opencv: boolean;
  /** MediaPipe installed → facial-expression analysis available */
  face?: boolean;
}

let capsCache: Promise<LocalCaps> | null = null;

export function localCapabilities(): Promise<LocalCaps> {
  capsCache ??= run(PYTHON, [HELPER, 'check'], { timeoutMs: 60000 })
    .then((r) => JSON.parse(r.stdout) as LocalCaps)
    .catch(() => ({ whisper: false, opencv: false, face: false }));
  return capsCache;
}

export async function transcribe(wavPath: string, model: string, language?: string): Promise<{ language: string; words: Word[] }> {
  const args = [HELPER, 'transcribe', wavPath, '--model', model];
  if (language) args.push('--language', language);
  const { stdout } = await run(PYTHON, args, { timeoutMs: 20 * 60 * 1000 });
  return JSON.parse(stdout) as { language: string; words: Word[] };
}

/** One sampled frame of the streamer's face: box is normalized [x, y, w, h]; bs = reaction blendshapes (0..1). */
export interface FaceSample {
  t: number;
  box?: [number, number, number, number];
  bs?: Record<string, number>;
}

/** Streamer's facial blendshapes over a video (MediaPipe). `cam` = normalized facecam box to search in. */
export async function analyzeExpressions(
  videoPath: string,
  opts: { fps?: number; cam?: { x: number; y: number; w: number; h: number }; startSec?: number; endSec?: number } = {}
): Promise<{ fps: number; duration: number | null; samples: FaceSample[] }> {
  const args = [HELPER, 'expressions', videoPath, '--fps', String(opts.fps ?? 5)];
  if (opts.cam) args.push('--cam', [opts.cam.x, opts.cam.y, opts.cam.w, opts.cam.h].join(','));
  if (opts.startSec !== undefined) args.push('--start', String(opts.startSec));
  if (opts.endSec !== undefined) args.push('--end', String(opts.endSec));
  const { stdout } = await run(PYTHON, args, { timeoutMs: 10 * 60 * 1000 });
  return JSON.parse(stdout);
}

/** Each frame → list of faces as normalized [x, y, w, h]. */
export async function detectFaces(framePaths: string[]): Promise<number[][][]> {
  const { stdout } = await run(PYTHON, [HELPER, 'faces', ...framePaths], { timeoutMs: 5 * 60 * 1000 });
  return (JSON.parse(stdout) as { frames: number[][][] }).frames;
}

/** One sampled frame of text-line detection: caption-shaped lines as normalized [x, y, w, h]. */
export interface TextBandSample {
  t: number;
  boxes: number[][];
}

/** Caption-shaped text lines in the lower part of a video's frames (OpenCV), sampled at `fps`. */
export async function detectTextBands(videoPath: string, fps = 2): Promise<TextBandSample[]> {
  const { stdout } = await run(PYTHON, [HELPER, 'textbands', videoPath, '--fps', String(fps)], { timeoutMs: 5 * 60 * 1000 });
  return (JSON.parse(stdout) as { samples: TextBandSample[] }).samples;
}
