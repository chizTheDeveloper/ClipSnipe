/**
 * Your own 0–10 ratings of saved clips: the ground truth the rating is checked and tuned against
 * (npm run face:eval). Stored in <outDir>/labels.json as { "<channel>/<folder>/<file>.mp4": number | null }.
 *
 * Every live capture (kept or skipped) is also logged with all of its signals in
 * <outDir>/<channel>/<folder>/candidates.jsonl, so weights can be fitted later without re-analyzing video.
 */
import fs from 'node:fs';
import path from 'node:path';

export type Labels = Record<string, number | null>;

const LEGACY = 'face-labels.json';

export function labelsFile(outDir: string): string {
  const file = path.join(outDir, 'labels.json');
  const legacy = path.join(outDir, LEGACY);
  if (!fs.existsSync(file) && fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, file);
    } catch {
      return legacy;
    }
  }
  return file;
}

export function readLabels(outDir: string): Labels {
  try {
    return JSON.parse(fs.readFileSync(labelsFile(outDir), 'utf8')) as Labels;
  } catch {
    return {};
  }
}

export function labelKey(channel: string, folder: string, file: string): string {
  return [channel, folder, file].join('/');
}

/** Set (0–10, rounded to 0.5) or clear (null) one clip's rating. */
export function setLabel(outDir: string, key: string, value: number | null): number | null {
  const v = value === null || !Number.isFinite(value) ? null : Math.round(Math.max(0, Math.min(10, value)) * 2) / 2;
  const labels = readLabels(outDir);
  labels[key] = v;
  fs.mkdirSync(outDir, { recursive: true });
  const file = labelsFile(outDir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(labels, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return v;
}

// ── implicit feedback ────────────────────────────────────────────────────────────────────────────────
// What you do with a clip says how good it was: downloading it (to post) = good, deleting it = bad pick.
// Kept apart from your explicit ratings in <outDir>/feedback.json; an explicit rating always wins.

export type FeedbackAction = 'downloaded' | 'deleted' | 'posted';
export type Feedback = Record<string, Partial<Record<FeedbackAction, string>>>;

/** The rating an action stands for when you didn't rate the clip yourself */
export const IMPLICIT_RATING: Record<FeedbackAction, number> = { downloaded: 8, posted: 9, deleted: 2 };

const feedbackFile = (outDir: string) => path.join(outDir, 'feedback.json');

export function readFeedback(outDir: string): Feedback {
  try {
    return JSON.parse(fs.readFileSync(feedbackFile(outDir), 'utf8')) as Feedback;
  } catch {
    return {};
  }
}

/** Remember that you downloaded / deleted a clip (latest time per action). */
export function recordFeedback(outDir: string, key: string, action: FeedbackAction, at = new Date()): void {
  const fb = readFeedback(outDir);
  fb[key] = { ...(fb[key] ?? {}), [action]: at.toISOString() };
  fs.mkdirSync(outDir, { recursive: true });
  const file = feedbackFile(outDir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(fb, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/** The latest thing you did with a clip, if anything. */
export function lastAction(f: Partial<Record<FeedbackAction, string>> | undefined): FeedbackAction | undefined {
  if (!f) return undefined;
  // the most recent action wins (posting to YouTube counts as the strongest "this was good")
  let best: FeedbackAction | undefined;
  let at = -Infinity;
  for (const a of ['downloaded', 'posted', 'deleted'] as const) {
    const t = f[a] ? Date.parse(f[a]!) : -Infinity;
    if (t !== -Infinity && t >= at) {
      best = a;
      at = t;
    }
  }
  return best;
}

/**
 * Ratings to check and tune against: your explicit rating where you gave one, otherwise what your actions
 * imply (downloaded = 8, deleted = 2; the later action wins). Explicit "—" (null) with no action stays null.
 */
export function effectiveLabels(outDir: string): Labels {
  const out: Labels = { ...readLabels(outDir) };
  for (const [key, f] of Object.entries(readFeedback(outDir))) {
    if (typeof out[key] === 'number') continue;
    const a = lastAction(f);
    if (a) out[key] = IMPLICIT_RATING[a];
  }
  return out;
}

/** Everything the live sniper knew about one capture when it decided to keep or skip it. */
export interface CandidateLog {
  at: string;
  /** saved clip file when kept */
  file?: string;
  kept: boolean;
  /** where it stopped: failed the quality gate, rated too low, or saved */
  stage: 'quality' | 'rating' | 'kept';
  trigger: string;
  manual?: boolean;
  triggerWord?: boolean;
  durationSec: number;
  quality: number;
  qualityNotes: string[];
  rating?: number;
  ratingNotes?: string[];
  speechPoints?: number;
  startleDb?: number;
  /** startle that was dropped because the streamer's mouth was closed (game audio) */
  gameStartleDb?: number;
  /** normalized = scored against the streamer's own footage (false = absolute fallback, too few windows yet) */
  face?: { score: number; burst: number; intensity: number; coverage: number; normalized?: boolean };
  chat?: { reactors: number; laughers: number; shocked: number; clipCalls: number; lift: number };
  chatWeight?: number;
  chatMult?: number;
  audioPeakDb?: number;
  visualMult?: number;
  /** gameplay mode (no facecam + quiet chat): how big the moment was, and the share of the stream's moments it beat */
  gameIntensity?: number;
  gamePct?: number;
}

export async function logCandidate(dir: string, entry: CandidateLog): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.appendFile(path.join(dir, 'candidates.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
}
