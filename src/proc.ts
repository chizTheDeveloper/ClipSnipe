import { spawn } from 'node:child_process';
import path from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

export const FFMPEG = process.env.FFMPEG_PATH || (ffmpegStatic as unknown as string | null) || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE_PATH || ffprobeStatic?.path || 'ffprobe';
export const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

export interface RunOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Stream stdout to this callback instead of buffering it. */
  onStdout?: (chunk: Buffer) => void;
}

export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (c: Buffer) => (opts.onStdout ? opts.onStdout(c) : out.push(c)));
    child.stderr.on('data', (c: Buffer) => {
      err += c.toString();
      if (err.length > 40000) err = err.slice(-20000);
    });
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : null;
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: err });
      else reject(new Error(`${path.basename(cmd)} exited with code ${code}:\n${err.trim().slice(-1500)}`));
    });
  });
}

export async function commandWorks(cmd: string, args: string[] = ['--version']): Promise<boolean> {
  try {
    await run(cmd, args, { timeoutMs: 20000 });
    return true;
  } catch {
    return false;
  }
}

export async function probeVideo(file: string): Promise<{ width: number; height: number; hasAudio: boolean; durationSec: number }> {
  const { stdout } = await run(FFPROBE, [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,width,height:format=duration',
    '-of', 'json',
    file,
  ]);
  const j = JSON.parse(stdout) as {
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    format?: { duration?: string };
  };
  const v = j.streams?.find((s) => s.codec_type === 'video');
  return {
    width: v?.width || 1920,
    height: v?.height || 1080,
    hasAudio: Boolean(j.streams?.some((s) => s.codec_type === 'audio')),
    durationSec: Number(j.format?.duration) || 0,
  };
}

type LogListener = (level: 'step' | 'info' | 'warn', msg: string) => void;
const logListeners = new Set<LogListener>();

export function addLogListener(fn: LogListener): () => void {
  logListeners.add(fn);
  return () => logListeners.delete(fn);
}

export const log = {
  step(msg: string) {
    console.log(`\n▸ ${msg}`);
    for (const fn of logListeners) fn('step', msg);
  },
  info(msg: string) {
    console.log(`  ${msg}`);
    for (const fn of logListeners) fn('info', msg);
  },
  warn(msg: string) {
    console.warn(`  ! ${msg}`);
    for (const fn of logListeners) fn('warn', msg);
  },
};
