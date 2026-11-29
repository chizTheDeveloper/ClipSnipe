/**
 * Post clips to YouTube (Shorts), the way Canva's "Share → YouTube" works: connect a channel once, then post or
 * schedule each clip from a review panel.
 *
 * - Sign-in: Google OAuth for installed apps (loopback redirect to this local server + PKCE). The OAuth client comes
 *   from youtube.client.json (Google Cloud console → Credentials → OAuth client ID → Desktop app → Download JSON).
 * - Tokens: refresh token per Rovekt account in .rovekt/youtube/<uid>.json, never sent anywhere but Google.
 * - Upload: resumable videos.insert. A vertical clip up to 3 minutes becomes a Short automatically.
 * - Scheduling: uploaded as private with status.publishAt, so YouTube publishes it on time even if this PC is off.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const CLIENT_FILE = path.resolve(process.env.ROVEKT_YOUTUBE_CLIENT || 'youtube.client.json');
const TOKEN_DIR = path.resolve('.rovekt', 'youtube');
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];

export type Privacy = 'public' | 'unlisted' | 'private';

interface Client {
  id: string;
  /** set in a developer setup (.env); the installed app has none and uses `broker` instead */
  secret?: string;
  /** Rovekt's token broker (Firebase function holding the secret): the installer never contains the secret */
  broker?: string;
}
export interface YouTubeChannel {
  id: string;
  title: string;
  thumbnail?: string;
}
interface Stored {
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
  channel?: YouTubeChannel;
  connectedAt: string;
}

const ENV_FILE = path.resolve('.env');

/** KEY=value pairs from .env (re-read when it changes, so pasting the ID and secret needs no restart). */
let envCache: { mtimeMs: number; vars: Record<string, string> } | null = null;
export function readEnvFile(file = ENV_FILE): Record<string, string> {
  try {
    const st = fs.statSync(file);
    if (envCache && envCache.mtimeMs === st.mtimeMs && file === ENV_FILE) return envCache.vars;
    const vars: Record<string, string> = {};
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][\w.]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || line.trim().startsWith('#')) continue;
      let v = m[2];
      if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
      else v = v.replace(/\s+#.*$/, '');
      vars[m[1]] = v;
    }
    if (file === ENV_FILE) envCache = { mtimeMs: st.mtimeMs, vars };
    return vars;
  } catch {
    return {};
  }
}

/**
 * OAuth client: YOUTUBE_CLIENT_ID + YOUTUBE_CLIENT_SECRET from .env (or the real environment), else
 * youtube.client.json (the Desktop app JSON downloaded from Google Cloud). null = YouTube posting not set up yet.
 * The installed app gets YOUTUBE_CLIENT_ID + YOUTUBE_TOKEN_BROKER instead: the secret stays on Rovekt's server.
 */
export function youtubeClient(): Client | null {
  const env = { ...readEnvFile(), ...process.env };
  const id = (env.YOUTUBE_CLIENT_ID || '').trim();
  const secret = (env.YOUTUBE_CLIENT_SECRET || '').trim();
  const broker = (env.YOUTUBE_TOKEN_BROKER || '').trim();
  if (id && secret) return { id, secret };
  if (id && /^https:\/\//.test(broker)) return { id, broker };
  try {
    const raw = JSON.parse(fs.readFileSync(CLIENT_FILE, 'utf8')) as Record<string, any>;
    const c = raw.installed ?? raw.web ?? raw;
    return c?.client_id && c?.client_secret ? { id: String(c.client_id), secret: String(c.client_secret) } : null;
  } catch {
    return null;
  }
}

export function youtubeClientPath(): string {
  return CLIENT_FILE;
}

const tokenFile = (uid: string) => path.join(TOKEN_DIR, `${uid.replace(/[^\w-]/g, '_') || 'local'}.json`);

function readStored(uid: string): Stored | null {
  try {
    return JSON.parse(fs.readFileSync(tokenFile(uid), 'utf8')) as Stored;
  } catch {
    return null;
  }
}

function writeStored(uid: string, s: Stored): void {
  fs.mkdirSync(TOKEN_DIR, { recursive: true });
  fs.writeFileSync(tokenFile(uid), JSON.stringify(s, null, 2), { mode: 0o600 });
}

export function youtubeStatus(uid: string): { configured: boolean; connected: boolean; channel?: YouTubeChannel } {
  const s = readStored(uid);
  return { configured: youtubeClient() !== null, connected: Boolean(s?.refreshToken), channel: s?.channel };
}

// ── connect (OAuth) ──────────────────────────────────────────────────────────────────────────────

const pending = new Map<string, { uid: string; verifier: string; redirectUri: string; at: number }>();

/** Google sign-in URL for connecting a channel. `redirectUri` must be this server's /api/youtube/callback. */
export function connectUrl(uid: string, redirectUri: string): string {
  const client = youtubeClient();
  if (!client) throw new Error('YouTube posting is not set up yet (youtube.client.json missing).');
  for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60_000) pending.delete(k);
  const state = crypto.randomBytes(18).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  pending.set(state, { uid, verifier, redirectUri, at: Date.now() });
  const q = new URLSearchParams({
    client_id: client.id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent select_account',
    include_granted_scopes: 'true',
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

/** Token call to Google: directly with the secret, or through the broker, which adds the secret on its side. */
async function tokenRequest(client: Client, params: Record<string, string>): Promise<{ access_token: string; expires_in: number; refresh_token?: string }> {
  const res = client.secret
    ? await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...params, client_id: client.id, client_secret: client.secret }),
      })
    : await fetch(client.broker!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      }).catch(() => {
        throw new Error('Could not reach Rovekt to finish YouTube sign-in. Check your internet connection');
      });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) throw new Error(`Google sign-in failed: ${body.error_description || body.error || `HTTP ${res.status}`}`);
  return body as { access_token: string; expires_in: number; refresh_token?: string };
}

/** Finish the Google redirect: swap the code for tokens and remember the channel. Returns the channel. */
export async function finishConnect(state: string, code: string): Promise<YouTubeChannel> {
  const p = pending.get(state);
  pending.delete(state);
  if (!p) throw new Error('This sign-in link expired or was already used. Click Connect YouTube again.');
  const client = youtubeClient();
  if (!client) throw new Error('youtube.client.json is missing.');
  const t = await tokenRequest(client, { code, redirect_uri: p.redirectUri, grant_type: 'authorization_code', code_verifier: p.verifier });
  if (!t.refresh_token) throw new Error('Google did not grant offline access. Remove Rovekt under myaccount.google.com → Security → Third-party access, then connect again.');
  const stored: Stored = { refreshToken: t.refresh_token, accessToken: t.access_token, expiresAt: Date.now() + (t.expires_in - 60) * 1000, connectedAt: new Date().toISOString() };
  stored.channel = await myChannel(t.access_token);
  writeStored(p.uid, stored);
  return stored.channel;
}

async function myChannel(accessToken: string): Promise<YouTubeChannel> {
  const res = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { headers: { Authorization: `Bearer ${accessToken}` } });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) throw new Error(apiError(body, res.status));
  const ch = body.items?.[0];
  if (!ch) throw new Error('This Google account has no YouTube channel yet. Create one on youtube.com first.');
  return { id: ch.id, title: ch.snippet?.title || 'YouTube channel', thumbnail: ch.snippet?.thumbnails?.default?.url };
}

async function accessToken(uid: string): Promise<string> {
  const s = readStored(uid);
  if (!s?.refreshToken) throw new Error('Connect your YouTube channel first (Settings → Delivery).');
  if (s.accessToken && s.expiresAt && Date.now() < s.expiresAt) return s.accessToken;
  const client = youtubeClient();
  if (!client) throw new Error('youtube.client.json is missing.');
  const t = await tokenRequest(client, { refresh_token: s.refreshToken, grant_type: 'refresh_token' }).catch((err) => {
    throw new Error(`${(err as Error).message}. Reconnect YouTube in Settings → Delivery.`);
  });
  writeStored(uid, { ...s, accessToken: t.access_token, expiresAt: Date.now() + (t.expires_in - 60) * 1000 });
  return t.access_token;
}

export async function disconnect(uid: string): Promise<void> {
  const s = readStored(uid);
  if (s?.refreshToken) {
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(s.refreshToken)}`, { method: 'POST' }).catch(() => undefined);
  }
  fs.rmSync(tokenFile(uid), { force: true });
}

// ── posting ─────────────────────────────────────────────────────────────────────────────────────

export interface PostInput {
  title: string;
  description: string;
  privacy: Privacy;
  madeForKids: boolean;
  /** ISO time to go public; the video is uploaded private until then */
  publishAt?: string;
  tags?: string[];
}

/** Checks and cleans what the post panel sent, the way YouTube will judge it. Throws a readable error. */
export function cleanPost(inp: Partial<PostInput>, nowMs = Date.now()): PostInput {
  // YouTube rejects "<" and ">" in titles and descriptions
  const title = String(inp.title ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  const description = String(inp.description ?? '').replace(/[<>]/g, '').trim();
  if (!title) throw new Error('Add a title.');
  if ([...title].length > 100) throw new Error('Titles can be at most 100 characters.');
  if (Buffer.byteLength(description, 'utf8') > 5000) throw new Error('Descriptions can be at most 5000 bytes.');
  const privacy: Privacy = inp.privacy === 'unlisted' || inp.privacy === 'private' ? inp.privacy : 'public';
  let publishAt: string | undefined;
  if (inp.publishAt) {
    const t = Date.parse(inp.publishAt);
    if (!Number.isFinite(t)) throw new Error('Pick a valid date and time to schedule.');
    if (t < nowMs + 2 * 60_000) throw new Error('Schedule at least a few minutes ahead, or post now.');
    publishAt = new Date(t).toISOString();
  }
  const tags = (inp.tags ?? []).map((t) => String(t).replace(/[<>,#]/g, '').trim()).filter(Boolean).slice(0, 15);
  return { title, description, privacy, madeForKids: inp.madeForKids === true, publishAt, tags };
}

export interface PostResult {
  videoId: string;
  url: string;
  /** what YouTube actually set (an unaudited app's uploads may be forced private) */
  privacy: string;
  requestedPrivacy: Privacy;
  publishAt?: string;
  channelTitle?: string;
  postedAt: string;
}

/** Uploads one MP4 to the connected channel. `onProgress` gets 0..1. */
export async function postVideo(uid: string, file: string, inp: PostInput, onProgress?: (f: number) => void): Promise<PostResult> {
  const token = await accessToken(uid);
  const bytes = await fs.promises.readFile(file);
  const meta = {
    snippet: { title: inp.title, description: inp.description, categoryId: '20', tags: inp.tags?.length ? inp.tags : undefined },
    status: {
      // a scheduled video must be private until its publish time
      privacyStatus: inp.publishAt ? 'private' : inp.privacy,
      publishAt: inp.publishAt,
      selfDeclaredMadeForKids: inp.madeForKids,
    },
  };
  const start = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'video/mp4',
      'X-Upload-Content-Length': String(bytes.length),
    },
    body: JSON.stringify(meta),
  });
  if (!start.ok) throw new Error(apiError(await start.json().catch(() => ({})), start.status));
  const uploadUrl = start.headers.get('location');
  if (!uploadUrl) throw new Error('YouTube did not return an upload address.');
  onProgress?.(0.05);
  const put = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) }, body: bytes });
  const body = (await put.json().catch(() => ({}))) as Record<string, any>;
  if (!put.ok || !body.id) throw new Error(apiError(body, put.status));
  onProgress?.(1);
  return {
    videoId: body.id,
    url: `https://youtube.com/shorts/${body.id}`,
    privacy: String(body.status?.privacyStatus || meta.status.privacyStatus),
    requestedPrivacy: inp.privacy,
    publishAt: inp.publishAt,
    channelTitle: readStored(uid)?.channel?.title,
    postedAt: new Date().toISOString(),
  };
}

/** Plain-English YouTube API errors (quota, missing channel, unverified app...). */
export function apiError(body: Record<string, any>, status: number): string {
  const e = body?.error;
  const reason = e?.errors?.[0]?.reason || e?.status || '';
  const known: Record<string, string> = {
    quotaExceeded: 'YouTube\'s daily upload allowance for this app is used up. Try again tomorrow (it resets at midnight Pacific time).',
    uploadLimitExceeded: 'Your channel hit YouTube\'s upload limit for today. Try again in 24 hours.',
    youtubeSignupRequired: 'This Google account has no YouTube channel yet. Create one on youtube.com first.',
    forbidden: 'YouTube refused the upload for this account.',
    invalidTitle: 'YouTube rejected the title.',
    invalidDescription: 'YouTube rejected the description.',
    invalidPublishAt: 'YouTube rejected the schedule time.',
    insufficientPermissions: 'Rovekt wasn\'t given permission to upload. Disconnect and connect YouTube again, and allow uploads.',
  };
  return known[reason] || e?.message || `YouTube error (HTTP ${status})`;
}
