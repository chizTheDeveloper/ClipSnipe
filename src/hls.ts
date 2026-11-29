import fs from 'node:fs';

export interface Segment {
  url: string;
  startSec: number;
  durSec: number;
}

export interface MediaPlaylist {
  segments: Segment[];
  initUrl?: string;
  totalSec: number;
}

export function parseMediaPlaylist(text: string, baseUrl: string): MediaPlaylist {
  const lines = text.split('\n').map((l) => l.trim());
  const segments: Segment[] = [];
  let cursor = 0;
  let initUrl: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MAP:')) {
      const uri = line.match(/URI="([^"]+)"/)?.[1];
      if (uri) initUrl = new URL(uri, baseUrl).toString();
    } else if (line.startsWith('#EXTINF:')) {
      const dur = parseFloat(line.slice(8)) || 0;
      // skip tags between EXTINF and the URI (e.g. #EXT-X-BYTERANGE is not used by Twitch)
      let j = i + 1;
      while (j < lines.length && lines[j].startsWith('#')) j++;
      if (lines[j]) {
        segments.push({ url: new URL(lines[j], baseUrl).toString(), startSec: cursor, durSec: dur });
        cursor += dur;
        i = j;
      }
    }
  }
  return { segments, initUrl, totalSec: cursor };
}

export async function fetchMediaPlaylist(url: string): Promise<MediaPlaylist> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Playlist HTTP ${res.status}`);
  return parseMediaPlaylist(await res.text(), url);
}

async function fetchWithRetry(url: string, attempts = 4): Promise<Buffer> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      lastErr = new Error(`HTTP ${r.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((res) => setTimeout(res, 500 * 2 ** i));
  }
  throw lastErr;
}

export interface DownloadedRange {
  /** VOD time at which the written file starts */
  fileStartSec: number;
  /** seconds of media actually written (contiguous, no gaps) */
  durationSec: number;
}

/**
 * Downloads segments covering [fromSec, toSec] into one file, in parallel, streaming to disk in order.
 * Stops at the first segment that fails after retries so timestamps in the file are always exact.
 */
export async function downloadRange(
  pl: MediaPlaylist,
  fromSec: number,
  toSec: number,
  outPath: string,
  opts: { workers?: number; onProgress?: (done: number, total: number) => void } = {}
): Promise<DownloadedRange> {
  const segs = pl.segments.filter((s) => s.startSec + s.durSec > fromSec && s.startSec < toSec);
  if (segs.length === 0) throw new Error(`No segments in range ${fromSec}-${toSec}s (VOD length ${Math.round(pl.totalSec)}s).`);

  const out = fs.createWriteStream(outPath);
  const write = (b: Buffer) => new Promise<void>((res, rej) => out.write(b, (e) => (e ? rej(e) : res())));
  if (pl.initUrl) await write(await fetchWithRetry(pl.initUrl));

  const pending = new Map<number, Buffer>();
  let nextFetch = 0;
  let nextWrite = 0;
  let failedAt = Infinity;
  let writeChain = Promise.resolve();

  const flush = () => {
    writeChain = writeChain.then(async () => {
      while (pending.has(nextWrite) && nextWrite < failedAt) {
        const b = pending.get(nextWrite)!;
        pending.delete(nextWrite);
        await write(b);
        nextWrite++;
        opts.onProgress?.(nextWrite, segs.length);
      }
    });
  };

  await Promise.all(
    Array.from({ length: Math.min(opts.workers ?? 16, segs.length) }, async () => {
      while (nextFetch < segs.length && nextFetch < failedAt) {
        const idx = nextFetch++;
        // keep memory bounded: don't run too far ahead of the writer
        while (idx - nextWrite > 64 && nextWrite < failedAt) await new Promise((r) => setTimeout(r, 50));
        try {
          pending.set(idx, await fetchWithRetry(segs[idx].url));
          flush();
        } catch {
          failedAt = Math.min(failedAt, idx);
        }
      }
    })
  );
  flush();
  await writeChain;
  await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));

  const written = Math.min(nextWrite, failedAt);
  if (written === 0) throw new Error('First segment of the range could not be downloaded.');
  return {
    fileStartSec: segs[0].startSec,
    durationSec: segs.slice(0, written).reduce((a, s) => a + s.durSec, 0),
  };
}
