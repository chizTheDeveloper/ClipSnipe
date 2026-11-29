/**
 * Regenerates Shorts titles from every saved clip's transcript (.srt) so title changes can be judged on real clips.
 * Usage: npx tsx scripts/title-eval.ts            → current title vs regenerated title per clip
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseSubtitles, shortsTitle } from '../src/captions.ts';

const root = path.resolve('clips');
for (const ch of fs.readdirSync(root)) {
  const chDir = path.join(root, ch);
  if (!fs.statSync(chDir).isDirectory()) continue;
  for (const d of fs.readdirSync(chDir)) {
    if (/rejected|twitch-clips|vod/.test(d)) continue;
    const mf = path.join(chDir, d, 'clips.json');
    if (!fs.existsSync(mf)) continue;
    const m = JSON.parse(fs.readFileSync(mf, 'utf8')) as { source?: { game?: string; title?: string }; clips?: Array<{ file?: string; title: string }> };
    for (const c of m.clips ?? []) {
      if (!c.file) continue;
      const srt = path.join(chDir, d, c.file.replace(/\.mp4$/i, '.srt'));
      if (!fs.existsSync(srt)) continue;
      const words = parseSubtitles(fs.readFileSync(srt, 'utf8'));
      const t = shortsTitle({ streamer: ch, words, game: m.source?.game, streamTitle: m.source?.title });
      console.log(`${c.title === t ? '=' : '≠'} ${c.title}\n  → ${t}`);
    }
  }
}
