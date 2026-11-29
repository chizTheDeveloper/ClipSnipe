/** 1080x1920 H.264/AAC render with ffmpeg: layout crop, burned-in captions, loudness-normalized audio. */
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, probeVideo, run } from './proc.ts';
import { clamp, splitPanes, type Layout } from './layout.ts';
import { type EditPlan, type ReactionKind, buildEditFilters, editDuration, isTrivial } from './edit.ts';

export type EncoderChoice = 'auto' | 'cpu' | 'nvenc' | 'qsv' | 'amf' | 'videotoolbox';

export interface EffectsConfig {
  /** Subtle saturation & contrast punch */
  vibrance?: boolean;
  /** Cinematic edge darkening */
  vignette?: boolean;
  /** Smooth 0.35s video + audio fade-in and fade-out */
  fade?: boolean;
  /** Smooth punch-in zoom centered on the clip's peak moment */
  peakZoom?: boolean;
  /** Energetic micro-camera shake on the clip's peak moment */
  peakShake?: boolean;
  /** Animated progress bar along the bottom edge (rendered via ASS) */
  progressBar?: boolean;
  /**
   * Reaction edits (default on): punch into the facecam (or the frame) on the streamer's reaction, freeze on
   * a shocked face, shake on a scare. Needs a detected reaction (live sniper + face reactions).
   */
  reactionEdits?: boolean;
  /** Shorten silent pauses (no speech, quiet audio) inside the clip (default on; live sniper with a transcript) */
  cutDeadAir?: boolean;
  /** Corner watermark text, e.g. "@xqc" (rendered via ASS) */
  watermark?: string;
  /** Optional local background music file (.mp3/.wav) looped softly under clip audio */
  musicPath?: string;
  /** Background music relative volume 0.02..0.5 (default 0.14) */
  musicVolume?: number;
  /** Optional local logo image (.png with transparency works best) pinned at the top; replaces the text header */
  headerLogo?: string;
}

/** Top of the frame where the header sits: centre Y for text, top edge for a logo image. */
export const HEADER_Y = 150;
export const HEADER_LOGO_TOP = 50;

export function hasHeaderLogo(fx: EffectsConfig | undefined): boolean {
  return Boolean(fx?.headerLogo && fs.existsSync(fx.headerLogo));
}

export interface RenderJob {
  input: string;
  /** seconds into `input` where the clip starts */
  offsetSec: number;
  durationSec: number;
  /** seconds into the rendered clip where the highlight peaks (for peakZoom / peakShake) */
  peakOffsetSec?: number;
  layout: Layout;
  /** ASS file to burn in (ffmpeg runs in its directory so the filter path needs no escaping) */
  assFile?: string;
  output: string;
  fps: number;
  /** split layout: zoom into the gameplay pane (1 = full height) */
  gameZoom?: number;
  /** video encoder preference (default auto = GPU if working, else libx264) */
  encoder?: EncoderChoice;
  /** optional deterministic FFmpeg visual & audio effects */
  effects?: EffectsConfig;
  /** dead-air cuts / freeze frame (times relative to offsetSec); peakOffsetSec and reaction are on the edited timeline */
  edit?: EditPlan;
  /** the streamer's visible reaction, seconds into the rendered (edited) clip */
  reaction?: { atSec: number; kind: ReactionKind };
}

interface EncoderSpec {
  id: Exclude<EncoderChoice, 'auto'>;
  codec: string;
  args: string[];
}

const ENCODERS: EncoderSpec[] = [
  { id: 'nvenc', codec: 'h264_nvenc', args: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '22', '-b:v', '0', '-pix_fmt', 'yuv420p'] },
  { id: 'qsv', codec: 'h264_qsv', args: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '22', '-pix_fmt', 'yuv420p'] },
  { id: 'amf', codec: 'h264_amf', args: ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '22', '-qp_p', '22', '-pix_fmt', 'yuv420p'] },
  { id: 'videotoolbox', codec: 'h264_videotoolbox', args: ['-c:v', 'h264_videotoolbox', '-q:v', '65', '-pix_fmt', 'yuv420p'] },
  { id: 'cpu', codec: 'libx264', args: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-profile:v', 'high', '-pix_fmt', 'yuv420p'] },
];

let detectedEncoder: Promise<EncoderSpec> | null = null;

async function testEncoder(codec: string): Promise<boolean> {
  try {
    await run(
      FFMPEG,
      ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1', '-frames:v', '1', '-c:v', codec, '-f', 'null', '-'],
      { timeoutMs: 10000 }
    );
    return true;
  } catch {
    return false;
  }
}

/** Detect the fastest working H.264 encoder (GPU if available, else libx264). Cached per process. */
export function detectVideoEncoder(): Promise<EncoderSpec> {
  detectedEncoder ??= (async () => {
    const cpu = ENCODERS[ENCODERS.length - 1];
    try {
      const { stdout } = await run(FFMPEG, ['-hide_banner', '-encoders'], { timeoutMs: 15000 });
      for (const spec of ENCODERS) {
        if (spec.id === 'cpu') return spec;
        if (!new RegExp(`\\b${spec.codec}\\b`).test(stdout)) continue;
        if (await testEncoder(spec.codec)) return spec;
      }
    } catch {
      // fall back to cpu
    }
    return cpu;
  })();
  return detectedEncoder;
}

async function resolveEncoder(choice: EncoderChoice = 'auto'): Promise<EncoderSpec> {
  if (choice === 'auto') return detectVideoEncoder();
  return ENCODERS.find((e) => e.id === choice) ?? ENCODERS[ENCODERS.length - 1];
}

const even = (n: number, max: number) => Math.max(2, Math.min(max - (max % 2), Math.floor(n / 2) * 2));

/** Bell-curve zoom factor peaking at `at` seconds (ffmpeg expression over t). */
const bell = (at: number, amount: number, width: number) => `(1+${amount}*exp(-pow((t-${at.toFixed(2)})/${width},2)))`;

export function buildVideoFilter(
  srcW: number,
  srcH: number,
  layout: Layout,
  gameZoom = 1,
  opts: { input?: string; camPunchAt?: number } = {}
): string {
  const input = opts.input ?? '[0:v]';
  if (layout.mode === 'split' && layout.cam) {
    const c = layout.cam;
    const cw = even(c.w * srcW, srcW);
    const ch = even(c.h * srcH, srcH);
    const cx = Math.round(clamp(c.x * srcW, 0, srcW - cw));
    const cy = Math.round(clamp(c.y * srcH, 0, srcH - ch));

    const { camH, gameH } = splitPanes(layout);
    const gameAspect = 1080 / gameH;
    let gh = srcH / Math.max(1, gameZoom);
    let gw = gh * gameAspect;
    if (gw > srcW) {
      gw = srcW;
      gh = gw / gameAspect;
    }
    const gW = even(gw, srcW);
    const gH = even(gh, srcH);
    // focusX pans the gameplay pane horizontally (0.5 = centred)
    const gx = Math.round(clamp((layout.focusX ?? 0.5) * srcW - gW / 2, 0, srcW - gW));
    const gy = Math.round((srcH - gH) / 2);
    // reaction punch-in: the cam pane alone zooms ~22% into the streamer's face
    const punch =
      opts.camPunchAt !== undefined
        ? `,scale=w='trunc(1080*${bell(opts.camPunchAt, 0.22, 0.9)}/2)*2':h='trunc(${camH}*${bell(opts.camPunchAt, 0.22, 0.9)}/2)*2':eval=frame,crop=1080:${camH}`
        : '';
    return [
      // both panes share the reset clock so the zoom expression's t matches the clip
      `${input}${opts.camPunchAt !== undefined ? 'setpts=PTS-STARTPTS,' : ''}split=2[cam_in][game_in]`,
      `[cam_in]crop=${cw}:${ch}:${cx}:${cy},scale=1080:${camH}:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:${camH}${punch},setsar=1[cam]`,
      `[game_in]crop=${gW}:${gH}:${gx}:${gy},scale=1080:${gameH}:flags=lanczos,setsar=1[game]`,
      '[cam][game]vstack=inputs=2[vbase]',
    ].join(';');
  }
  if (layout.mode === 'blur-bg') {
    return [
      `${input}split=2[bg_in][fg_in]`,
      '[bg_in]scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920,boxblur=24:4,eq=brightness=-0.12:saturation=0.9,setsar=1[bg]',
      '[fg_in]scale=1080:-2:flags=lanczos,setsar=1[fg]',
      '[bg][fg]overlay=(W-w)/2:(H-h)/2[vbase]',
    ].join(';');
  }
  const aspect = 9 / 16;
  let h = srcH;
  let w = h * aspect;
  if (w > srcW) {
    w = srcW;
    h = w / aspect;
  }
  const W = even(w, srcW);
  const H = even(h, srcH);
  const x = Math.round(clamp(layout.focusX * srcW - W / 2, 0, srcW - W));
  const y = Math.round((srcH - H) / 2);
  return `${input}crop=${W}:${H}:${x}:${y},scale=1080:1920:flags=lanczos,setsar=1[vbase]`;
}

export async function renderClip(job: RenderJob): Promise<void> {
  const probe = await probeVideo(job.input);
  const fx = job.effects ?? {};
  const filters: string[] = [];
  const edit = job.edit && !isTrivial(job.edit, job.durationSec) ? job.edit : undefined;
  // output length: the source window, or what's left of it after cuts + freeze
  const outDur = edit ? editDuration(edit) : job.durationSec;
  if (edit) filters.push(...buildEditFilters(edit, job.fps, probe.hasAudio));
  // reaction moment (edited timeline); a freeze frame is centred in the punch-in
  const react = fx.reactionEdits !== false && job.reaction && job.reaction.atSec > 0.3 && job.reaction.atSec < outDur - 0.3 ? job.reaction : undefined;
  const reactAt = react ? react.atSec + (edit?.freeze ? edit.freeze.durSec / 2 : 0) : undefined;
  const camPunch = react && job.layout.mode === 'split' && job.layout.cam ? reactAt : undefined;
  filters.push(buildVideoFilter(probe.width, probe.height, job.layout, job.gameZoom, { input: edit ? '[vcut]' : '[0:v]', camPunchAt: camPunch }));
  let v = 'vbase';
  // Reset PTS to 0 so live MPEG-TS segments (whose PTS can be hours into the stream) work with fade/ASS/FX
  filters.push(`[${v}]setpts=PTS-STARTPTS,fps=${job.fps}[vfps]`);
  v = 'vfps';

  const peakT = clamp(job.peakOffsetSec ?? outDur * 0.5, 0.5, Math.max(0.6, outDur - 0.5));
  if (react && reactAt !== undefined && camPunch === undefined) {
    // no facecam pane: punch into the whole frame on the reaction instead
    const z = bell(reactAt, 0.15, 0.9);
    filters.push(`[${v}]scale=w='trunc(1080*${z}/2)*2':h='trunc(1920*${z}/2)*2':eval=frame,crop=1080:1920[vreact]`);
    v = 'vreact';
  }
  if (react?.kind === 'scare' && reactAt !== undefined && !fx.peakShake) {
    const env = `exp(-4*abs(t-${reactAt.toFixed(2)}))*between(t,${Math.max(0, reactAt - 0.1).toFixed(2)},${(reactAt + 0.65).toFixed(2)})`;
    filters.push(`[${v}]scale=1112:1952:flags=bilinear,crop=1080:1920:x='16+12*sin(t*45)*${env}':y='16+12*cos(t*53)*${env}'[vscare]`);
    v = 'vscare';
  }
  if (fx.peakZoom) {
    // Smooth 1.0x -> 1.12x -> 1.0x bell-curve zoom centered on peakT
    const p = peakT.toFixed(2);
    const z = `(1+0.12*exp(-pow((t-${p})/1.2,2)))`;
    filters.push(`[${v}]scale=w='trunc(1080*${z}/2)*2':h='trunc(1920*${z}/2)*2':eval=frame,crop=1080:1920[vzoom]`);
    v = 'vzoom';
  }
  if (fx.peakShake) {
    // Damped micro-shake (±10px) for ~0.7s around peakT
    const p = peakT.toFixed(2);
    const env = `exp(-4*abs(t-${p}))*between(t,${Math.max(0, peakT - 0.1).toFixed(2)},${(peakT + 0.65).toFixed(2)})`;
    filters.push(
      `[${v}]scale=1112:1952:flags=bilinear,crop=1080:1920:x='16+10*sin(t*45)*${env}':y='16+10*cos(t*53)*${env}'[vshake]`
    );
    v = 'vshake';
  }
  if (fx.vibrance) {
    filters.push(`[${v}]eq=saturation=1.18:contrast=1.05:brightness=0.01[vvib]`);
    v = 'vvib';
  }
  if (fx.vignette) {
    filters.push(`[${v}]vignette=PI/5[vvig]`);
    v = 'vvig';
  }
  if (job.assFile) {
    // relative name + cwd avoids ffmpeg filter-path escaping problems on Windows drive letters
    filters.push(`[${v}]ass=${path.basename(job.assFile)}[vsub]`);
    v = 'vsub';
  }
  const hasMusic = Boolean(fx.musicPath && fs.existsSync(fx.musicPath));
  const hasLogo = hasHeaderLogo(fx);
  const logoIdx = hasMusic ? 2 : 1;
  if (hasLogo) {
    filters.push(`[${logoIdx}:v]scale=820:300:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba[logo]`);
    filters.push(`[${v}][logo]overlay=(W-w)/2:${HEADER_LOGO_TOP}:format=auto[vlogo]`);
    v = 'vlogo';
  }
  if (fx.fade && outDur > 1.2) {
    const fadeOutAt = Math.max(0.4, outDur - 0.35).toFixed(2);
    filters.push(`[${v}]fade=t=in:st=0:d=0.35,fade=t=out:st=${fadeOutAt}:d=0.35[vfade]`);
    v = 'vfade';
  }
  filters.push(`[${v}]format=yuv420p[vout]`);

  const args = ['-y', '-v', 'error'];
  if (job.offsetSec > 0.01) args.push('-ss', job.offsetSec.toFixed(3));
  args.push('-t', job.durationSec.toFixed(3), '-i', job.input);

  if (hasMusic && fx.musicPath) {
    args.push('-stream_loop', '-1', '-t', outDur.toFixed(3), '-i', path.resolve(fx.musicPath));
  }
  if (hasLogo && fx.headerLogo) args.push('-i', path.resolve(fx.headerLogo));

  let a = 'abase';
  if (edit) {
    filters.push(`[acut]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[${a}]`);
  } else if (probe.hasAudio) {
    // -14 LUFS is what TikTok/Reels/Shorts normalize to
    filters.push(`[0:a]asetpts=PTS-STARTPTS,aresample=48000,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[${a}]`);
  } else {
    filters.push(`anullsrc=r=48000:cl=stereo:d=${outDur.toFixed(3)}[${a}]`);
  }
  if (hasMusic) {
    const vol = clamp(fx.musicVolume ?? 0.14, 0.02, 0.5).toFixed(2);
    filters.push(`[1:a]aresample=48000,volume=${vol}[amusic]`);
    filters.push(`[${a}][amusic]amix=inputs=2:duration=first:normalize=0[amix]`);
    a = 'amix';
  }
  if (fx.fade && outDur > 1.2) {
    const fadeOutAt = Math.max(0.4, outDur - 0.35).toFixed(2);
    filters.push(`[${a}]afade=t=in:st=0:d=0.35,afade=t=out:st=${fadeOutAt}:d=0.35[aout]`);
  } else {
    filters.push(`[${a}]anull[aout]`);
  }

  const enc = await resolveEncoder(job.encoder);
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[vout]', '-map', '[aout]',
    ...enc.args,
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
    '-shortest', '-movflags', '+faststart',
    path.resolve(job.output)
  );
  const cwd = job.assFile ? path.dirname(path.resolve(job.assFile)) : undefined;
  await run(FFMPEG, args.map((a) => (a === job.input ? path.resolve(a) : a)), { cwd, timeoutMs: 15 * 60 * 1000 });
}

/** Grab single frames (for facecam detection). */
export async function extractFrame(input: string, atSec: number, outJpg: string): Promise<void> {
  await run(FFMPEG, ['-y', '-v', 'error', '-ss', atSec.toFixed(2), '-i', input, '-frames:v', '1', '-vf', 'scale=960:-2', '-q:v', '3', outJpg], {
    timeoutMs: 60000,
  });
}

export async function extractWav(input: string, fromSec: number, durationSec: number, outWav: string): Promise<void> {
  await run(FFMPEG, ['-y', '-v', 'error', '-ss', Math.max(0, fromSec).toFixed(3), '-t', durationSec.toFixed(3), '-i', input, '-vn', '-ac', '1', '-ar', '16000', outWav], {
    timeoutMs: 5 * 60 * 1000,
  });
}
