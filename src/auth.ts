/**
 * Accounts (Firebase Authentication) for the desktop app.
 *
 * The browser UI signs in with Firebase (email + password or Google). It then hands the Firebase ID token to this
 * local server, which checks it against Google's published signing certificates (no service-account key needed,
 * so nothing secret ships with the app) and issues its own signed session cookie. Every API call and every clip
 * video requires that cookie, so other programs and browser tabs on the PC can't drive the server.
 *
 * Firebase web config lives in firebase.config.json next to clipsnipe.config.json (or ROVEKT_FIREBASE_CONFIG).
 * Without it, accounts are off and the app runs as a single-user developer build (logged loudly at start).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId?: string;
  [k: string]: unknown;
}

export interface SessionUser {
  uid: string;
  email: string;
  name: string;
  picture?: string;
  emailVerified: boolean;
  provider: string;
}

const CONFIG_FILE = path.resolve(process.env.ROVEKT_FIREBASE_CONFIG || 'firebase.config.json');
const SECRET_FILE = path.resolve('.rovekt', 'session-secret');
export const SESSION_COOKIE = 'rovekt_session';
/** how long a sign-in lasts on this PC before the app asks Firebase again */
const SESSION_DAYS = 14;

let cachedConfig: { mtimeMs: number; cfg: FirebaseWebConfig | null } | null = null;

/** Firebase web config, or null when accounts aren't set up (developer build). */
export function firebaseConfig(): FirebaseWebConfig | null {
  try {
    const st = fs.statSync(CONFIG_FILE);
    if (cachedConfig && cachedConfig.mtimeMs === st.mtimeMs) return cachedConfig.cfg;
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) as FirebaseWebConfig;
    const cfg = raw && raw.apiKey && raw.projectId && raw.authDomain ? raw : null;
    cachedConfig = { mtimeMs: st.mtimeMs, cfg };
    return cfg;
  } catch {
    cachedConfig = null;
    return null;
  }
}

export function authEnabled(): boolean {
  return firebaseConfig() !== null;
}

export function firebaseConfigPath(): string {
  return CONFIG_FILE;
}

// ── Firebase ID token verification ──────────────────────────────────────────────────────────────

const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let certs: { until: number; keys: Record<string, string> } | null = null;

async function googleCerts(): Promise<Record<string, string>> {
  if (certs && Date.now() < certs.until) return certs.keys;
  const res = await fetch(CERTS_URL);
  if (!res.ok) throw new Error(`Could not fetch Google signing keys (HTTP ${res.status})`);
  const keys = (await res.json()) as Record<string, string>;
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1]) || 3600;
  certs = { until: Date.now() + maxAge * 1000, keys };
  return keys;
}

const b64urlJson = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

/**
 * Checks a Firebase ID token the way the Admin SDK does: RS256 signature by one of Google's current keys,
 * audience = this project, issuer = securetoken for this project, not expired, issued in the past, has a uid.
 */
export async function verifyIdToken(token: string, projectId: string, nowSec = Date.now() / 1000, keys?: Record<string, string>): Promise<SessionUser> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const [h, p, sig] = parts;
  const header = b64urlJson(h) as { alg?: string; kid?: string };
  const claims = b64urlJson(p) as Record<string, any>;
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Unexpected token algorithm');
  let pem = (keys ?? (await googleCerts()))[header.kid];
  if (!pem && !keys) {
    certs = null; // keys rotated since we cached them
    pem = (await googleCerts())[header.kid];
  }
  if (!pem) throw new Error('Token signed by an unknown key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), (pem.includes('BEGIN CERTIFICATE') ? new crypto.X509Certificate(pem).publicKey : crypto.createPublicKey(pem)), Buffer.from(sig, 'base64url'));
  if (!ok) throw new Error('Bad token signature');
  if (claims.aud !== projectId) throw new Error('Token is for another Firebase project');
  if (claims.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('Unexpected token issuer');
  if (!(typeof claims.exp === 'number' && claims.exp > nowSec)) throw new Error('Token expired');
  if (!(typeof claims.iat === 'number' && claims.iat <= nowSec + 300)) throw new Error('Token issued in the future');
  if (typeof claims.auth_time === 'number' && claims.auth_time > nowSec + 300) throw new Error('Bad sign-in time');
  if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('Token has no user');
  return {
    uid: claims.sub,
    email: String(claims.email || ''),
    name: String(claims.name || claims.email || 'Creator'),
    picture: typeof claims.picture === 'string' ? claims.picture : undefined,
    emailVerified: claims.email_verified === true,
    provider: String(claims.firebase?.sign_in_provider || ''),
  };
}

// ── local session cookie ────────────────────────────────────────────────────────────────────────

let secret: Buffer | null = null;
function sessionSecret(): Buffer {
  if (secret) return secret;
  try {
    secret = Buffer.from(fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'hex');
    if (secret.length >= 32) return secret;
  } catch {
    // first run
  }
  secret = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
  fs.writeFileSync(SECRET_FILE, secret.toString('hex'), { mode: 0o600 });
  return secret;
}

const sign = (data: string) => crypto.createHmac('sha256', sessionSecret()).update(data).digest('base64url');

/** Signed cookie value carrying the user and an expiry. */
export function createSession(user: SessionUser, nowMs = Date.now()): { value: string; maxAgeSec: number } {
  const maxAgeSec = SESSION_DAYS * 86400;
  const body = Buffer.from(JSON.stringify({ ...user, exp: Math.floor(nowMs / 1000) + maxAgeSec })).toString('base64url');
  return { value: `${body}.${sign(body)}`, maxAgeSec };
}

export function readSession(cookieValue: string | undefined, nowMs = Date.now()): SessionUser | null {
  if (!cookieValue) return null;
  const [body, mac] = cookieValue.split('.');
  if (!body || !mac) return null;
  const expected = sign(body);
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  try {
    const s = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionUser & { exp: number };
    if (!(s.exp > nowMs / 1000) || !s.uid) return null;
    const { exp: _exp, ...user } = s;
    return user;
  } catch {
    return null;
  }
}

export function cookieFrom(header: string | undefined, name = SESSION_COOKIE): string | undefined {
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function sessionCookieHeader(value: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}`;
}

export const clearSessionCookieHeader = `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;

/** Routes reachable without signing in: the page itself and the sign-in handshake. */
export function isPublicRoute(method: string, pathname: string): boolean {
  if (method === 'GET' && (pathname === '/' || pathname === '/favicon.ico')) return true;
  if (method === 'POST' && (pathname === '/api/auth/desktop/start' || pathname === '/api/auth/desktop/claim')) return true;
  return pathname === '/api/auth/config' || pathname === '/api/auth/me' || pathname === '/api/auth/session' || pathname === '/api/auth/logout' || (method === 'GET' && pathname === '/api/youtube/callback');
}

/**
 * Google sign-in for the desktop app. Google refuses to sign in inside an app's own window, so the app opens the
 * user's normal browser at this local server with a one-time code. The user signs in there as usual, the browser
 * approves the code with its session, and the app window claims the code to get a session of its own.
 * Codes are 32 random bytes, single use, and expire after 10 minutes.
 */
export class DesktopHandoff {
  private codes = new Map<string, { at: number; session?: { value: string; maxAgeSec: number } }>();
  constructor(private ttlMs = 10 * 60_000) {}

  start(nowMs = Date.now()): string {
    this.sweep(nowMs);
    const code = crypto.randomBytes(32).toString('base64url');
    this.codes.set(code, { at: nowMs });
    return code;
  }

  /** The signed-in browser hands its user to the waiting app. false = unknown, expired or already used code. */
  approve(code: string, user: SessionUser, nowMs = Date.now()): boolean {
    this.sweep(nowMs);
    const c = this.codes.get(code);
    if (!c || c.session) return false;
    c.session = createSession(user, nowMs);
    return true;
  }

  /** 'pending' until the browser approves, then the session once (the code is gone after); 'expired' for unknown codes. */
  claim(code: string, nowMs = Date.now()): { value: string; maxAgeSec: number } | 'pending' | 'expired' {
    this.sweep(nowMs);
    const c = this.codes.get(code);
    if (!c) return 'expired';
    if (!c.session) return 'pending';
    this.codes.delete(code);
    return c.session;
  }

  private sweep(nowMs: number): void {
    for (const [k, v] of this.codes) if (nowMs - v.at > this.ttlMs) this.codes.delete(k);
  }
}
