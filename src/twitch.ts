/**
 * Twitch data access via the public web GQL endpoint (same one the twitch.tv site uses).
 * No API key needed. Everything here is plain data — no AI.
 */

const GQL_URL = 'https://gql.twitch.tv/gql';
const WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

export async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'Client-ID': WEB_CLIENT_ID, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`Twitch GQL HTTP ${res.status}`);
      const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
      if (json.errors?.length) throw new Error(`Twitch GQL: ${json.errors.map((e) => e.message).join('; ')}`);
      if (!json.data) throw new Error('Twitch GQL returned no data');
      return json.data;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

export type TwitchInput =
  | { kind: 'vod'; id: string }
  | { kind: 'channel'; login: string }
  | { kind: 'clip'; slug: string };

const RESERVED_PATHS = new Set(['directory', 'videos', 'settings', 'search', 'downloads', 'p', 'subscriptions', 'inventory', 'wallet']);

export function parseTwitchInput(raw: string): TwitchInput | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^@?[a-z0-9_]{3,25}$/i.test(s)) return { kind: 'channel', login: s.replace(/^@/, '').toLowerCase() };
  if (/^\d{6,}$/.test(s)) return { kind: 'vod', id: s };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);
  if (host === 'clips.twitch.tv' && parts[0]) return { kind: 'clip', slug: parts[0] };
  if (!host.endsWith('twitch.tv')) return null;
  if (parts[0] === 'videos' && parts[1] && /^\d+$/.test(parts[1])) return { kind: 'vod', id: parts[1] };
  if (parts[1] === 'clip' && parts[2]) return { kind: 'clip', slug: parts[2] };
  if (parts[0] && !RESERVED_PATHS.has(parts[0].toLowerCase())) return { kind: 'channel', login: parts[0].toLowerCase() };
  return null;
}

export interface VodInfo {
  id: string;
  title: string;
  lengthSec: number;
  status: string; // RECORDING while live, RECORDED when finished
  createdAt: string;
  login: string;
  displayName: string;
  game: string;
}

const VOD_FIELDS = 'id title lengthSeconds status createdAt owner { login displayName } game { name }';

interface RawVod {
  id: string;
  title?: string;
  lengthSeconds?: number;
  status?: string;
  createdAt?: string;
  owner?: { login: string; displayName: string };
  game?: { name: string } | null;
}

function toVodInfo(v: RawVod): VodInfo {
  return {
    id: v.id,
    title: v.title || `VOD ${v.id}`,
    lengthSec: Number(v.lengthSeconds) || 0,
    status: v.status || 'RECORDED',
    createdAt: v.createdAt || new Date().toISOString(),
    login: v.owner?.login || 'unknown',
    displayName: v.owner?.displayName || v.owner?.login || 'unknown',
    game: v.game?.name || '',
  };
}

export async function getVod(id: string): Promise<VodInfo> {
  const d = await gql<{ video: RawVod | null }>(`query($id: ID!) { video(id: $id) { ${VOD_FIELDS} } }`, { id });
  if (!d.video) throw new Error(`VOD ${id} not found (deleted, expired, or private).`);
  return toVodInfo(d.video);
}

export async function getRecentVods(login: string, count = 5): Promise<VodInfo[]> {
  const d = await gql<{ user: { videos: { edges: Array<{ node: RawVod }> } } | null }>(
    `query($login: String!, $n: Int!) { user(login: $login) { videos(first: $n, type: ARCHIVE, sort: TIME) { edges { node { ${VOD_FIELDS} } } } } }`,
    { login, n: count }
  );
  if (!d.user) throw new Error(`Twitch channel "${login}" not found.`);
  return d.user.videos.edges.map((e) => toVodInfo(e.node));
}

export interface Variant {
  url: string;
  name: string;
  bandwidth: number;
  height: number;
}

export async function getVodPlaylists(vodId: string): Promise<{ videos: Variant[]; audio?: string }> {
  const d = await gql<{ videoPlaybackAccessToken: { value: string; signature: string } | null }>(
    `query($id: ID!) { videoPlaybackAccessToken(id: $id, params: {platform: "web", playerBackend: "mediaplayer", playerType: "site"}) { value signature } }`,
    { id: vodId }
  );
  const tok = d.videoPlaybackAccessToken;
  if (!tok) throw new Error(`No playback token for VOD ${vodId}.`);
  const master =
    `https://usher.ttvnw.net/vod/${encodeURIComponent(vodId)}.m3u8?` +
    new URLSearchParams({
      allow_source: 'true',
      allow_audio_only: 'true',
      nauth: tok.value,
      nauthsig: tok.signature,
      player_backend: 'mediaplayer',
      playlist_include_framerate: 'true',
      p: String(Math.floor(Math.random() * 999999)),
    });
  const res = await fetch(master, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    throw new Error(
      res.status === 403
        ? `VOD ${vodId} is subscriber-only or restricted — cannot download.`
        : `Could not load VOD playlist (HTTP ${res.status}).`
    );
  }
  return parseMasterPlaylist(await res.text(), master);
}

export function parseMasterPlaylist(text: string, baseUrl: string): { videos: Variant[]; audio?: string } {
  const lines = text.split('\n').map((l) => l.trim());
  const variants: Variant[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const info = lines[i];
    const uri = lines[i + 1];
    if (!uri || uri.startsWith('#')) continue;
    const res = info.match(/RESOLUTION=(\d+)x(\d+)/);
    variants.push({
      url: new URL(uri, baseUrl).toString(),
      name: info.match(/VIDEO="([^"]+)"/)?.[1] || '',
      bandwidth: Number(info.match(/BANDWIDTH=(\d+)/)?.[1]) || 0,
      height: res ? Number(res[2]) : 0,
    });
  }
  const isAudio = (v: Variant) => v.name === 'audio_only' || v.url.includes('audio_only');
  const audio = variants.find(isAudio)?.url;
  const videos = variants
    .filter((v) => !isAudio(v))
    .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  return { videos, audio };
}

export interface CommunityClip {
  title: string;
  views: number;
  offsetSec: number;
  durationSec: number;
}

/** Clips viewers made from this VOD — the strongest "this was a good moment" signal there is. */
export async function getCommunityClips(vod: VodInfo): Promise<CommunityClip[]> {
  const ageDays = (Date.now() - new Date(vod.createdAt).getTime()) / 86_400_000;
  const period = ageDays < 1 ? 'LAST_DAY' : ageDays < 7 ? 'LAST_WEEK' : ageDays < 30 ? 'LAST_MONTH' : 'ALL_TIME';
  const d = await gql<{
    user: {
      clips: {
        edges: Array<{
          node: { title: string; viewCount: number; durationSeconds: number; videoOffsetSeconds: number | null; video: { id: string } | null };
        }>;
      };
    } | null;
  }>(
    `query($login: String!) { user(login: $login) { clips(first: 100, criteria: { period: ${period}, sort: VIEWS_DESC }) {
       edges { node { title viewCount durationSeconds videoOffsetSeconds video { id } } } } } }`,
    { login: vod.login }
  );
  return (d.user?.clips.edges || [])
    .map((e) => e.node)
    .filter((n) => n.video?.id === vod.id && n.videoOffsetSeconds != null)
    .map((n) => ({
      title: n.title,
      views: n.viewCount,
      offsetSec: Number(n.videoOffsetSeconds),
      durationSec: Number(n.durationSeconds) || 30,
    }));
}

export interface ChatSample {
  t: number;
  /** messages per second around t */
  rate: number;
  /** fraction of messages that are laugh/hype/"clip it" reactions */
  hype: number;
}

const HYPE_WORDS =
  /\b(LUL|LULW|KEKW|OMEGALUL|LMAO+|LMFAO|ICANT|Pog|PogU|POGGERS|PogChamp|NO ?WAY|HOLY|monka[SW]|Clueless|Aware|xdd+|CLIP(?: IT|PED)?|WTF|BRO)\b/i;
const HYPE_EMOJI = /[💀😂🤣😭🔥]/u;
const W_SPAM = /^\s*W+\s*$/i;

export function isHypeMessage(text: string): boolean {
  return HYPE_WORDS.test(text) || HYPE_EMOJI.test(text) || W_SPAM.test(text);
}

/**
 * Samples VOD chat replay every `stepSec`. Twitch only allows offset lookups (cursor paging needs an
 * integrity token), so each sample takes one page (~50-60 messages) and estimates messages/sec from
 * the time span that page covers.
 */
export async function sampleChat(
  vodId: string,
  fromSec: number,
  toSec: number,
  stepSec: number,
  onProgress?: (done: number, total: number) => void
): Promise<ChatSample[]> {
  const offsets: number[] = [];
  for (let t = Math.floor(fromSec); t < toSec; t += stepSec) offsets.push(t);
  const samples: ChatSample[] = [];
  let next = 0;
  let done = 0;
  const query = `query($id: ID!, $o: Int) { video(id: $id) { comments(contentOffsetSeconds: $o) {
    edges { node { contentOffsetSeconds message { fragments { text } } } } } } }`;

  await Promise.all(
    Array.from({ length: Math.min(8, offsets.length) }, async () => {
      while (next < offsets.length) {
        const o = offsets[next++];
        try {
          const d = await gql<{
            video: { comments: { edges: Array<{ node: { contentOffsetSeconds: number; message: { fragments: Array<{ text: string }> } | null } }> } | null } | null;
          }>(query, { id: vodId, o });
          const nodes = (d.video?.comments?.edges || []).map((e) => e.node).filter((n) => n.contentOffsetSeconds >= o - 5);
          if (nodes.length > 0) {
            const first = nodes[0].contentOffsetSeconds;
            const last = nodes[nodes.length - 1].contentOffsetSeconds;
            const span = Math.max(1, last - first + 1);
            const hypeCount = nodes.filter((n) => isHypeMessage((n.message?.fragments || []).map((f) => f.text).join(''))).length;
            samples.push({ t: o, rate: nodes.length / span, hype: hypeCount / nodes.length });
          } else {
            samples.push({ t: o, rate: 0, hype: 0 });
          }
        } catch {
          // a missing sample just leaves a hole; interpolation covers it
        }
        onProgress?.(++done, offsets.length);
      }
    })
  );
  return samples.sort((a, b) => a.t - b.t);
}

/**
 * Every chat message in [fromSec, toSec] of a VOD, with who sent it: VOD judging needs different people reacting,
 * which the sampled chat replay (rates only) can't tell. Pages forward from each batch's last message.
 */
export async function getVodChat(vodId: string, fromSec: number, toSec: number): Promise<Array<{ sec: number; user: string; text: string }>> {
  const query = `query($id: ID!, $o: Int) { video(id: $id) { comments(contentOffsetSeconds: $o) {
    edges { node { id contentOffsetSeconds commenter { login } message { fragments { text } } } } } } }`;
  const out: Array<{ sec: number; user: string; text: string }> = [];
  const seen = new Set<string>();
  let o = Math.max(0, Math.floor(fromSec));
  for (let page = 0; page < 40 && o <= toSec; page++) {
    const d = await gql<{
      video: { comments: { edges: Array<{ node: { id: string; contentOffsetSeconds: number; commenter: { login: string } | null; message: { fragments: Array<{ text: string }> } | null } }> } | null } | null;
    }>(query, { id: vodId, o });
    const nodes = (d.video?.comments?.edges || []).map((e) => e.node);
    let last = o;
    for (const n of nodes) {
      last = Math.max(last, n.contentOffsetSeconds);
      if (seen.has(n.id) || n.contentOffsetSeconds < fromSec || n.contentOffsetSeconds > toSec) continue;
      seen.add(n.id);
      out.push({ sec: n.contentOffsetSeconds, user: n.commenter?.login ?? `anon-${n.id}`, text: (n.message?.fragments || []).map((f) => f.text).join('') });
    }
    // an empty or stuck page: jump ahead instead of re-reading it
    o = last > o ? last : o + 15;
  }
  return out.sort((a, b) => a.sec - b.sec);
}

export interface LiveStreamInfo {
  id: string;
  broadcasterId?: string;
  title: string;
  viewers: number;
  createdAt: string;
  login: string;
  displayName: string;
  game: string;
}

/** Returns live stream metadata if the channel is currently live, or null if offline. */
export async function getLiveStream(login: string): Promise<LiveStreamInfo | null> {
  const d = await gql<{
    user: {
      id?: string;
      login: string;
      displayName: string;
      stream: { id: string; title?: string; viewersCount?: number; createdAt?: string; game?: { name: string } | null } | null;
    } | null;
  }>(
    `query($login: String!) { user(login: $login) { id login displayName stream { id title viewersCount createdAt game { name } } } }`,
    { login: login.toLowerCase() }
  );
  if (!d.user) throw new Error(`Twitch channel "${login}" not found.`);
  const st = d.user.stream;
  if (!st) return null;
  return {
    id: st.id,
    broadcasterId: d.user.id,
    title: st.title || `${d.user.displayName} live`,
    viewers: Number(st.viewersCount) || 0,
    createdAt: st.createdAt || new Date().toISOString(),
    login: d.user.login,
    displayName: d.user.displayName || d.user.login,
    game: st.game?.name || '',
  };
}

/**
 * Fetches public 7TV + BTTV channel & global emote names for a Twitch broadcaster (zero API keys).
 * Used by Live Sniper to detect channel-specific hype emote storms (xdd, CAUGHT, CINEMA, etc.).
 */
export async function getChannelEmotes(broadcasterId?: string): Promise<Set<string>> {
  const emotes = new Set<string>();
  const add = (name: unknown) => {
    if (typeof name === 'string') {
      const t = name.trim().toLowerCase();
      if (t.length >= 2) emotes.add(t);
    }
  };
  const fetchJson = async (url: string): Promise<unknown> => {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    return res.json();
  };

  const tasks: Array<Promise<void>> = [
    fetchJson('https://7tv.io/v3/emote-sets/global').then((d) => {
      const arr = (d as { emotes?: Array<{ name?: string }> } | null)?.emotes ?? [];
      arr.forEach((e) => add(e.name));
    }).catch(() => undefined),
    fetchJson('https://api.betterttv.net/3/cached/emotes/global').then((d) => {
      const arr = Array.isArray(d) ? (d as Array<{ code?: string }>) : [];
      arr.forEach((e) => add(e.code));
    }).catch(() => undefined),
  ];

  if (broadcasterId) {
    tasks.push(
      fetchJson(`https://7tv.io/v3/users/twitch/${encodeURIComponent(broadcasterId)}`).then((d) => {
        const arr = (d as { emote_set?: { emotes?: Array<{ name?: string }> } } | null)?.emote_set?.emotes ?? [];
        arr.forEach((e) => add(e.name));
      }).catch(() => undefined),
      fetchJson(`https://api.betterttv.net/3/cached/users/twitch/${encodeURIComponent(broadcasterId)}`).then((d) => {
        const obj = d as { channelEmotes?: Array<{ code?: string }>; sharedEmotes?: Array<{ code?: string }> } | null;
        (obj?.channelEmotes ?? []).forEach((e) => add(e.code));
        (obj?.sharedEmotes ?? []).forEach((e) => add(e.code));
      }).catch(() => undefined)
    );
  }

  await Promise.all(tasks);
  return emotes;
}

/** Fetches the public live HLS master playlist for a currently-live Twitch channel (no API key). */
export async function getLivePlaylists(login: string): Promise<{ videos: Variant[]; audio?: string }> {
  const norm = login.toLowerCase();
  const d = await gql<{ streamPlaybackAccessToken: { value: string; signature: string } | null }>(
    `query($login: String!) { streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: "site"}) { value signature } }`,
    { login: norm }
  );
  const tok = d.streamPlaybackAccessToken;
  if (!tok) throw new Error(`No live playback token for "${norm}" (channel may be offline).`);
  const master =
    `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(norm)}.m3u8?` +
    new URLSearchParams({
      allow_source: 'true',
      allow_audio_only: 'true',
      fast_bread: 'true',
      sig: tok.signature,
      token: tok.value,
      player_backend: 'mediaplayer',
      p: String(Math.floor(Math.random() * 999999)),
    });
  const res = await fetch(master, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    throw new Error(res.status === 404 ? `Channel "${norm}" is currently offline.` : `Could not load live playlist (HTTP ${res.status}).`);
  }
  return parseMasterPlaylist(await res.text(), master);
}

export interface ChannelClip {
  slug: string;
  title: string;
  views: number;
  durationSec: number;
  createdAt: string;
  game: string;
  thumbnailUrl: string;
  url: string;
}

export type ClipPeriod = 'LAST_DAY' | 'LAST_WEEK' | 'LAST_MONTH' | 'ALL_TIME';

/** Fetches top viewer-made Twitch clips for a channel (sorted by views desc, zero API keys). */
export async function getChannelClips(
  login: string,
  opts: { period?: ClipPeriod; count?: number; minViews?: number } = {}
): Promise<ChannelClip[]> {
  const period: ClipPeriod = opts.period ?? 'LAST_DAY';
  const count = Math.max(1, Math.min(100, opts.count ?? 20));
  const minViews = Math.max(0, opts.minViews ?? 0);
  const d = await gql<{
    user: {
      clips: {
        edges: Array<{
          node: { slug: string; title: string; viewCount: number; durationSeconds: number; createdAt?: string; thumbnailURL?: string; game?: { name: string } | null };
        }>;
      };
    } | null;
  }>(
    `query($login: String!, $n: Int!) { user(login: $login) { clips(first: $n, criteria: { period: ${period}, sort: VIEWS_DESC }) {
       edges { node { slug title viewCount durationSeconds createdAt thumbnailURL game { name } } } } } }`,
    { login: login.toLowerCase(), n: count }
  );
  if (!d.user) throw new Error(`Twitch channel "${login}" not found.`);
  return (d.user.clips?.edges || [])
    .map((e) => e.node)
    .filter((n) => Boolean(n.slug) && (n.viewCount ?? 0) >= minViews)
    .map((n) => ({
      slug: n.slug,
      title: n.title || n.slug,
      views: Number(n.viewCount) || 0,
      durationSec: Number(n.durationSeconds) || 30,
      createdAt: n.createdAt || new Date().toISOString(),
      game: n.game?.name || '',
      thumbnailUrl: n.thumbnailURL || '',
      url: `https://clips.twitch.tv/${n.slug}`,
    }));
}

/** Resolves a clip URL into a directly downloadable MP4 plus metadata. */
export async function getClipDownload(slug: string): Promise<{ mp4Url: string; title: string; login: string; displayName: string; game: string; durationSec: number }> {
  const d = await gql<{
    clip: {
      title: string;
      durationSeconds: number;
      broadcaster: { login: string; displayName: string } | null;
      game: { name: string } | null;
      playbackAccessToken: { signature: string; value: string } | null;
      videoQualities: Array<{ quality: string; sourceURL: string }> | null;
    } | null;
  }>(
    `query($slug: ID!) { clip(slug: $slug) { title durationSeconds broadcaster { login displayName } game { name }
       playbackAccessToken(params: {platform: "web", playerBackend: "mediaplayer", playerType: "site"}) { signature value }
       videoQualities { quality sourceURL } } }`,
    { slug }
  );
  const c = d.clip;
  if (!c || !c.playbackAccessToken || !c.videoQualities?.length) throw new Error(`Clip "${slug}" not found.`);
  const best = [...c.videoQualities].sort((a, b) => Number(b.quality) - Number(a.quality))[0];
  return {
    mp4Url: `${best.sourceURL}?sig=${encodeURIComponent(c.playbackAccessToken.signature)}&token=${encodeURIComponent(c.playbackAccessToken.value)}`,
    title: c.title,
    login: c.broadcaster?.login || 'unknown',
    displayName: c.broadcaster?.displayName || 'unknown',
    game: c.game?.name || '',
    durationSec: Number(c.durationSeconds) || 30,
  };
}
