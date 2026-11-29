/**
 * Does the streamer's face say anything the current rating doesn't?
 *
 *   npm run face:eval                    # every clip under clips/
 *   npm run face:eval -- clips/mike4ruls # one channel (or one session folder)
 *
 * Scores each saved clip's facecam with MediaPipe (cached), using one baseline per channel so the
 * streamer is compared to their own normal face. Hand ratings come from clips/labels.json: rate clips in
 * the Library ("Your rating" under each clip). With labels, it prints how well
 * each signal ranks the clips the way you would (Spearman ρ: 1 = same order, 0 = unrelated), and whether
 * mixing the face into the current rating helps.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CAM_PANE } from '../src/layout.ts';
import { MOUTH_CLOSED, type FaceNorm, type FaceSummary, type FaceTrack, faceBaseline, faceNorm, faceReactionTrack, mouthOpenNear, summarizeFace } from '../src/face.ts';
import { rateSavedClip, startleFrom } from '../src/rating.ts';
import { effectiveLabels, labelsFile } from '../src/labels.ts';
import { loudnessPerSecond } from '../src/loudness.ts';
import { type FaceSample, analyzeExpressions, localCapabilities } from '../src/local-ml.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLIPS = path.join(ROOT, 'clips');
const LABELS = labelsFile(CLIPS);
const CACHE = path.join(os.tmpdir(), 'clipsnipe', 'face-cache');

interface Row {
  key: string;
  channel: string;
  file: string;
  rating: number | null;
  label: number | null;
  samples: FaceSample[];
  face?: FaceTrack;
  /** the channel's typical ~18s stretches (percentile face score) */
  norm?: FaceNorm;
  /** rendered with the facecam pane on top → only that pane is searched, like the live sniper does */
  split: boolean;
  dir: string;
  clip: Parameters<typeof rateSavedClip>[1];
  /** the clip's loud spike happened with the streamer's mouth closed */
  gameStartle?: boolean;
}

/** top pane of a rendered split clip, normalized to the 1080×1920 output */
const SPLIT_CAM = { x: 0, y: 0, w: 1, h: CAM_PANE.h / 1920 };

function findClipJsons(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && !e.name.startsWith('.')) out.push(...findClipJsons(p));
    else if (e.name === 'clips.json') out.push(p);
  }
  return out;
}

async function cachedExpressions(file: string, split: boolean): Promise<FaceSample[]> {
  const st = fs.statSync(file);
  const id = crypto.createHash('sha1').update(`${file}|${st.size}|${st.mtimeMs}|${split ? 'cam' : 'all'}|v1`).digest('hex').slice(0, 16);
  const cacheFile = path.join(CACHE, `${id}.json`);
  if (fs.existsSync(cacheFile)) return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  const { samples } = await analyzeExpressions(file, { fps: 5, cam: split ? SPLIT_CAM : undefined });
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(samples));
  return samples;
}

/** Spearman rank correlation over pairs where both values are finite. */
function spearman(a: Array<number | null>, b: Array<number | null>): { rho: number; n: number } {
  const pairs = a.map((x, i) => [x, b[i]] as const).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y)) as Array<
    [number, number]
  >;
  const n = pairs.length;
  if (n < 3) return { rho: NaN, n };
  const rank = (xs: number[]) => {
    const idx = xs.map((x, i) => [x, i] as const).sort((p, q) => p[0] - q[0]);
    const r = new Array<number>(xs.length);
    for (let i = 0; i < idx.length; ) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1; // ties share the average rank
      i = j + 1;
    }
    return r;
  };
  const ra = rank(pairs.map((p) => p[0]));
  const rb = rank(pairs.map((p) => p[1]));
  const mean = (n + 1) / 2;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (ra[i] - mean) * (rb[i] - mean);
    da += (ra[i] - mean) ** 2;
    db += (rb[i] - mean) ** 2;
  }
  return { rho: num / Math.sqrt(da * db || 1), n };
}

const fmt = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : x.toFixed(d));

async function main() {
  const caps = await localCapabilities();
  if (!caps.face) {
    console.error('MediaPipe is not installed. Run: npm run setup:python');
    process.exit(1);
  }
  const targets = process.argv.slice(2).map((p) => path.resolve(p));
  const jsons = (targets.length ? targets : [CLIPS]).flatMap(findClipJsons);

  // your ratings, plus what downloads (good) and deletes (bad) imply where you didn't rate
  const labels = effectiveLabels(CLIPS);
  const rows: Row[] = [];
  for (const j of jsons) {
    const dir = path.dirname(j);
    const meta = JSON.parse(fs.readFileSync(j, 'utf8')) as { source?: { login?: string }; clips: Array<Row['clip'] & { file?: string }> };
    const channel = meta.source?.login ?? path.basename(path.dirname(dir));
    for (const c of meta.clips) {
      if (!c.file || !fs.existsSync(path.join(dir, c.file))) continue;
      const key = path.relative(CLIPS, path.join(dir, c.file)).split(path.sep).join('/');
      // the rating as the current formula gives it without the face (stored ratings came from older formulas)
      const rating = rateSavedClip(dir, { ...c, face: undefined }, { recompute: true }).rating;
      const split = /facecam|split|cam \+/i.test(c.layout ?? '');
      rows.push({ key, channel, file: path.join(dir, c.file), rating, label: labels[key] ?? null, samples: [], split, dir, clip: c });
    }
  }

  // analyze (3 at a time; cached after the first run)
  let done = 0;
  const queue = [...rows];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        try {
          r.samples = await cachedExpressions(r.file, r.split);
          if ((r.clip.startleDb ?? 0) >= 12) {
            // loudness of the clip as captured: enhanced clips have a "boom" mixed in, so use the original
            const orig = path.join(r.dir, '.originals', path.basename(r.file));
            const loud = await loudnessPerSecond(fs.existsSync(orig) ? orig : r.file);
            const st = startleFrom(loud, 0, loud.length);
            const mouth = st.db >= 12 ? mouthOpenNear(r.samples, st.atSec) : null;
            r.gameStartle = mouth !== null && mouth < MOUTH_CLOSED;
          }
        } catch (err) {
          console.error(`\n${r.key}: ${(err as Error).message.split('\n').slice(-1)[0]}`);
        }
        process.stderr.write(`\rfaces: ${++done}/${rows.length}`);
      }
    })
  );
  process.stderr.write('\n');

  // one baseline per channel = their normal face across all of their clips
  const byChannel = new Map<string, Row[]>();
  for (const r of rows) byChannel.set(r.channel, [...(byChannel.get(r.channel) ?? []), r]);
  for (const list of byChannel.values()) {
    const base = faceBaseline(list.map((r) => r.samples));
    const norm = faceNorm(list.map((r) => r.samples), base);
    for (const r of list) {
      r.face = faceReactionTrack(r.samples, base);
      r.norm = norm;
    }
  }

  // the rating with the face folded in, as the live sniper does it: only when the facecam pane is known
  const summary = (r: Row): FaceSummary | null => summarizeFace(r.face!, r.norm);
  const absolute = (r: Row): FaceSummary | null => summarizeFace(r.face!);
  const withFace = (r: Row, anyLayout = false) => {
    const s = r.split || anyLayout ? summary(r) : null;
    // a startle the streamer's closed mouth says was game audio doesn't count (live sniper does the same)
    const startleDb = s && r.gameStartle ? 0 : r.clip.startleDb;
    return rateSavedClip(r.dir, { ...r.clip, startleDb, face: s ?? undefined }, { recompute: true });
  };
  for (const r of rows.filter((x) => x.gameStartle)) console.error(`${r.key}: startle +${r.clip.startleDb} dB was game audio (mouth closed)`);

  console.log(['clip'.padEnd(52), 'label', 'rating', '+face', 'cam', 'face%', 'burst', 'inten', 'score', 'why'].join('  '));
  for (const r of rows) {
    const f = r.face!;
    const s = summary(r);
    console.log(
      [
        r.key.slice(-52).padEnd(52),
        fmt(r.label, 1).padStart(5),
        fmt(r.rating, 1).padStart(6),
        fmt(withFace(r).rating, 1).padStart(5),
        (r.split ? 'pane' : 'any').padStart(4),
        `${Math.round(f.coverage * 100)}%`.padStart(5),
        fmt(f.burst).padStart(5),
        fmt(f.peakIntensity).padStart(5),
        fmt(s?.score).padStart(5),
        f.reasons.join(', '),
      ].join('  ')
    );
  }

  const labelled = rows.filter((r) => r.label !== null);
  const faced = labelled.filter((r) => summary(r));
  console.log(`
${labelled.length} hand-rated clips; ${faced.length} of them show a face ≥30% of the time.`);
  if (labelled.length < 5) {
    console.log(`Rate at least ~10 clips in the Library ("Your rating"); they're saved to ${path.relative(ROOT, LABELS)}.`);
    return;
  }
  const show = (name: string, list: Row[], xs: (r: Row) => number | null) => {
    const { rho, n } = spearman(list.map(xs), list.map((r) => r.label));
    console.log(`  ${name.padEnd(40)} ρ = ${fmt(rho)}  (n=${n})`);
  };
  console.log('How well each signal orders clips like your ratings (1 = same order, 0 = unrelated):');
  console.log(' all rated clips');
  show('rating (no face)', labelled, (r) => r.rating);
  show('rating + face (facecam pane only, live)', labelled, (r) => withFace(r).rating);
  show('rating + face (any face found)', labelled, (r) => withFace(r, true).rating);
  console.log(' clips with a face');
  show('rating (no face)', faced, (r) => r.rating);
  show('face score alone (vs streamer, live)', faced, (r) => summary(r)!.score);
  show('face score alone (absolute, old)', faced, (r) => absolute(r)!.score);
  show('rating + face (any face found)', faced, (r) => withFace(r, true).rating);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
