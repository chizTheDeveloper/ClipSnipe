/**
 * Post-render delivery hooks:
 *  - generic JSON webhook (n8n, Make, Zapier, Postiz, custom backend)
 *  - Discord webhook (uploads the rendered MP4 directly if <= 24 MB)
 *  - shell command (e.g. YouTube Shorts uploader script, rclone sync)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { log } from './proc.ts';

export interface HookConfig {
  /** POST JSON payload for each clip and finished VOD batch */
  webhookUrl?: string;
  /** Post rendered clips to a Discord channel webhook (attaches MP4 when <= 24 MB) */
  discordWebhookUrl?: string;
  /** Shell command executed for each rendered clip with CLIPSNIPE_* env vars */
  onClipCommand?: string;
}

export interface ClipHookPayload {
  channel: string;
  game: string;
  outDir: string;
  manifestFile: string;
  clip: {
    rank: number;
    file?: string;
    srtFile?: string;
    txtFile?: string;
    captionText?: string;
    title: string;
    startSec: number;
    endSec: number;
    score: number;
    reasons: string[];
    sourceLink?: string;
    layout?: string;
  };
}

const DISCORD_MAX_BYTES = 24 * 1024 * 1024;

export function buildHookEnv(p: ClipHookPayload): Record<string, string> {
  return {
    CLIPSNIPE_CHANNEL: p.channel,
    CLIPSNIPE_GAME: p.game,
    CLIPSNIPE_OUT_DIR: p.outDir,
    CLIPSNIPE_MANIFEST: p.manifestFile,
    CLIPSNIPE_RANK: String(p.clip.rank),
    CLIPSNIPE_TITLE: p.clip.title,
    CLIPSNIPE_FILE: p.clip.file ?? '',
    CLIPSNIPE_SRT: p.clip.srtFile ?? '',
    CLIPSNIPE_TXT: p.clip.txtFile ?? '',
    CLIPSNIPE_SCORE: String(p.clip.score),
    CLIPSNIPE_START_SEC: String(p.clip.startSec),
    CLIPSNIPE_END_SEC: String(p.clip.endSec),
    CLIPSNIPE_SOURCE_LINK: p.clip.sourceLink ?? '',
  };
}

function runShellCommand(command: string, env: Record<string, string>, cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      env: { ...process.env, ...env },
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (c: Buffer) => {
      err += c.toString();
      if (err.length > 8000) err = err.slice(-4000);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 5 * 60 * 1000);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`on-clip hook exited with code ${code}: ${err.trim().slice(-400)}`));
    });
  });
}

async function postJsonWebhook(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`webhook HTTP ${res.status}`);
}

async function postDiscordWebhook(url: string, p: ClipHookPayload): Promise<void> {
  const summary = [
    `**#${p.clip.rank} — ${p.clip.title}**`,
    `Channel: \`${p.channel}\`${p.game ? ` · ${p.game}` : ''} · Score: \`${p.clip.score}\``,
    p.clip.reasons.length ? `Why: ${p.clip.reasons.join(', ')}` : '',
    p.clip.sourceLink ? `VOD: ${p.clip.sourceLink}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  if (p.clip.file && fs.existsSync(p.clip.file)) {
    const stat = await fs.promises.stat(p.clip.file);
    if (stat.size <= DISCORD_MAX_BYTES) {
      const form = new FormData();
      form.append('payload_json', JSON.stringify({ content: summary }));
      const buf = await fs.promises.readFile(p.clip.file);
      form.append('files[0]', new Blob([buf], { type: 'video/mp4' }), path.basename(p.clip.file));
      const res = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`Discord webhook HTTP ${res.status}`);
      return;
    }
  }

  await postJsonWebhook(url, { content: `${summary}\nFile: \`${p.clip.file ?? 'n/a'}\`` });
}

export function hasHooks(hooks?: HookConfig): boolean {
  return Boolean(hooks?.webhookUrl || hooks?.discordWebhookUrl || hooks?.onClipCommand);
}

export async function runClipHooks(hooks: HookConfig | undefined, payload: ClipHookPayload): Promise<void> {
  if (!hasHooks(hooks)) return;
  if (hooks?.webhookUrl) {
    try {
      await postJsonWebhook(hooks.webhookUrl, { event: 'clip.created', ...payload });
    } catch (err) {
      log.warn(`webhook failed for clip #${payload.clip.rank}: ${(err as Error).message}`);
    }
  }
  if (hooks?.discordWebhookUrl) {
    try {
      await postDiscordWebhook(hooks.discordWebhookUrl, payload);
    } catch (err) {
      log.warn(`Discord webhook failed for clip #${payload.clip.rank}: ${(err as Error).message}`);
    }
  }
  if (hooks?.onClipCommand) {
    try {
      await runShellCommand(hooks.onClipCommand, buildHookEnv(payload), payload.outDir);
    } catch (err) {
      log.warn(`on-clip command failed for clip #${payload.clip.rank}: ${(err as Error).message}`);
    }
  }
}

export async function runBatchHook(
  hooks: HookConfig | undefined,
  summary: { channel: string; game: string; outDir: string; manifestFile: string; clipCount: number }
): Promise<void> {
  if (!hooks?.webhookUrl) return;
  try {
    await postJsonWebhook(hooks.webhookUrl, { event: 'vod.completed', ...summary });
  } catch (err) {
    log.warn(`batch webhook failed: ${(err as Error).message}`);
  }
}
