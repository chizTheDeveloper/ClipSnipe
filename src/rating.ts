/**
 * 0–10 "would this actually do numbers as a short?" rating (deterministic, zero AI).
 *
 * The 0–100 quality score says *something happened* (chat, audio, motion). That alone made a lot of
 * flat clips: cutscenes, driving, menus. The rating also asks whether the clip carries itself:
 *   - signal strength      (quality score)                          0–5
 *   - the streamer reacted  (laughing / shock / swearing / events)   0–2.5
 *   - a real hook line      (strong reaction quote vs. plain line)   0–1.5
 *   - short-form length     (12–35s sweet spot, >45s drags)         −1…+0.5
 *   - face on screen        (split / facecam layout)                 +0.5
 *   - chat reaction after it (relative to this stream's chat)        0–2.5
 *
 * Works for any stream size: on small chats (chatWeight → 0) the streamer's own reaction is worth up to
 * 4 instead of 2.5, since chat can't vouch for the moment. The live sniper also keeps each stream's best
 * few moments per hour even below 7 (see ratingFloor / topPerHour).
 *
 * Calibrated against hand ratings: agent00 "you f*cked your son" ≈ 7, cult fight ≈ 6,
 * mike4ruls drug-dealer line ≈ 5, noobtoons squats ≈ 3.
 */
import fs from 'node:fs';
import path from 'node:path';
import { bestSpokenHeader, speechExcitement } from './captions.ts';
import type { Word } from './local-ml.ts';
import { readFeedback, readLabels } from './labels.ts';

export interface RatingInput {
  /** 0–100 post-capture quality score */
  qualityScore: number;
  /** null when nobody transcribed the clip; the rating then falls back to quality alone */
  words: Word[] | null;
  durationSec: number;
  hasFacecam: boolean;
  peakSec?: number;
  /** how chat reacted after the moment (live clips only) */
  chat?: ChatReactionInput;
  /** 0 = chat too small to mean anything (judge the streamer), 1 = big chat (default) */
  chatWeight?: number;
  /** biggest sudden loudness jump in the clip (dB over the few seconds before): screams, gasps, scare stings */
  startleDb?: number;
  /** streamer's visible facial reaction (face.ts summarizeFace); absent when the face couldn't be read */
  face?: { score: number; normalized?: boolean; reasons?: string[] };
  /** motion burst vs. this stream's normal motion (1 = ordinary); live clips only */
  visualMult?: number;
  /** loudest moment over the stream's normal level (dB); live clips only */
  audioPeakDb?: number;
  /** streamer's jawOpen over the clip (same timeline as words): tells their words from game dialogue */
  jaw?: Array<{ t: number; v: number }>;
}

/** chatWeight under this = chat too small to vouch, so the game moment itself can be the second witness */
export const FACE_GAME_MAX_CHAT_WEIGHT = 0.5;

/**
 * Face score is a percentile of the streamer's own footage (face.ts summarizeFace): 0.5 = an ordinary stretch.
 * This high (≈ their top 15%) counts as "the streamer reacted" even with no words or loud audio (silent laughs).
 */
export const FACE_REACTED = 0.85;
/** Below this (their calmest ~30%), with the face visible, the streamer didn't react at all */
export const DEADPAN_FACE = 0.3;
/** Face points start clearly above an ordinary moment (top ~30%) */
export const FACE_POINTS_FROM = 0.7;

/**
 * Biggest sudden jump in per-second loudness inside [startSec, startSec+durSec): each second vs. the median of
 * the 4 before it. Screams, yelps and jumpscare stings have no words for Whisper to catch, but they jump 12+ dB.
 */
export function startleDbFrom(loud: number[], startSec: number, durSec: number): number {
  return startleFrom(loud, startSec, durSec).db;
}

/** startleDbFrom plus the second (same timeline as `loud`) where the jump happened; NaN when there was none. */
export function startleFrom(loud: number[], startSec: number, durSec: number): { db: number; atSec: number } {
  let best = 0;
  let atSec = NaN;
  const from = Math.max(4, Math.floor(startSec));
  const to = Math.min(loud.length, Math.ceil(startSec + durSec));
  // The clip's normal active/talking level (75th percentile, not median): if half the clip is quiet/silent
  // (e.g. a cutscene pause), normal talking after the pause is NOT a scream — only a real jump above talking counts.
  const win = loud.slice(Math.max(0, Math.floor(startSec)), to).filter(Number.isFinite).sort((a, b) => a - b);
  const typical = win.length ? win[Math.floor((win.length - 1) * 0.75)] : -Infinity;
  for (let i = from; i < to; i++) {
    const prev = loud.slice(i - 4, i).filter(Number.isFinite).sort((a, b) => a - b);
    if (prev.length < 3 || !Number.isFinite(loud[i])) continue;
    const base = Math.max(prev[Math.floor(prev.length / 2)], typical);
    if (loud[i] - base > best) {
      best = loud[i] - base;
      atSec = i;
    }
  }
  return { db: Math.round(best * 10) / 10, atSec };
}

/**
 * Stream alerts and housekeeping that make chat and audio spike without anything happening: thanking subs /
 * bits / raids, TTS donations, "be right back". Counted in the transcript.
 */
const ALERT_RE =
  /\b(?:thank(?:s| you)(?: so much| very much)?(?: for| to)? (?:the |your |those )?(?:\d+ )?(?:sub|subs|subscription|resub|follow|follows|bits|prime|gift(?:ed)?|raid|donation|dono|tip|months?)\b|gift(?:ed|ing)? \d+ subs?|(?:\d+|hundred|thousand) bits|welcome (?:in|raiders)|appreciate (?:the|you) (?:sub|follow|raid|bits|gift)|(?:be|brb) right back|text to speech|tts)/gi;

export function alertMentions(words: Word[]): number {
  return (words.map((w) => w.w).join(' ').match(ALERT_RE) ?? []).length;
}

export interface ChatReactionInput {
  reactors: number;
  laughers: number;
  shocked: number;
  clipCalls: number;
  lift: number;
  /** how many reacting chatters count as a full crowd on this stream (default 12) */
  crowdTarget?: number;
}

export const DEFAULT_RATING_FLOOR = 6;
export const DEFAULT_TOP_PER_HOUR = 3;

/**
 * How much chat can tell us on this stream, from the number of different people who chatted in the last
 * 5 minutes. ≤3 active chatters → chatWeight 0; 30+ → 1. A "crowd" is ~30% of the active chatters (3…10).
 */
export function audienceProfile(activeChatters: number): { active: number; chatWeight: number; crowdTarget: number } {
  const active = Math.max(0, Math.round(activeChatters));
  return {
    active,
    chatWeight: Math.max(0, Math.min(1, (active - 3) / 27)),
    crowdTarget: Math.max(3, Math.min(10, Math.round(active * 0.3))),
  };
}

/**
 * 0–2.5 points for chat reacting *after* the moment: lots of different people laughing / shocked / asking
 * for a clip, relative to how many normally talk. A handful of regulars spamming doesn't count.
 */
export function chatReactionPoints(c: ChatReactionInput | undefined): number {
  if (!c || c.reactors < 3) return 0;
  const crowd = Math.min(1, c.reactors / (c.crowdTarget ?? 12));
  let pts = Math.min(2, c.lift) * crowd * 1.25;
  if (c.clipCalls >= 2) pts += 0.5;
  return Math.round(Math.min(2.5, pts) * 10) / 10;
}

/**
 * Chat laughing *together*: most reacting chatters laughed, and well over a normal crowd for this stream
 * (1.5× crowdTarget, so it scales with chat size). Judged on agreement, not lift: when the trigger was itself a
 * hype burst, "before" was already loud, so lift under-sells it (user's 10/10 GTA car bit: 19 of 20 laughing, lift 0.76).
 */
export function chatLaughedTogether(c: ChatReactionInput | undefined): boolean {
  if (!c || c.reactors < 3) return false;
  return c.laughers >= 1.5 * (c.crowdTarget ?? 12) && c.laughers / c.reactors >= 0.6;
}

/** jawOpen this high somewhere around a word = the streamer's mouth was moving (talking), not shut */
export const JAW_TALKING = 0.06;

/**
 * Words the streamer actually said, judged by their mouth. Whisper hears the game too: an NPC's cutscene line
 * ("Guess he's not talking now, huh?") got rated as the streamer's hook and the clip scored 10/10 while her jaw
 * read 0.00 the whole line. A word counts as the game's only when the face was read around it and the mouth
 * stayed shut; words with no face reading are kept (benefit of the doubt). null = too little face data to judge.
 */
export function wordsSaidByStreamer(words: Word[], jaw: Array<{ t: number; v: number }> | undefined): Word[] | null {
  if (!jaw || jaw.length < 4 || !words.length) return null;
  let measured = 0;
  const kept = words.filter((w) => {
    const near = jaw.filter((j) => j.t >= w.s - 0.2 && j.t <= w.e + 0.2);
    if (!near.length) return true;
    measured++;
    return Math.max(...near.map((j) => j.v)) >= JAW_TALKING;
  });
  return measured >= Math.max(2, words.length * 0.5) ? kept : null;
}

export interface ClipRating {
  rating: number;
  notes: string[];
}

export const DEFAULT_MIN_RATING = 7;

export function rateClip(inp: RatingInput): ClipRating {
  const notes: string[] = [];
  const q = Math.max(0, Math.min(100, inp.qualityScore));
  // Without a transcript we can't judge the reaction or the hook; quality is the best we have.
  if (!inp.words) {
    const rating = round1(q / 10);
    return { rating, notes: ['no transcript: quality only'] };
  }

  // Quality already bundles audio, motion, chat, and face, so keep its weight modest (0..4) to avoid double-counting
  let r = (q / 100) * 4;

  // Only what the streamer said counts as their reaction / hook; NPC lines in cutscenes don't
  const said = wordsSaidByStreamer(inp.words, inp.jaw);
  if (said && said.length < inp.words.length) notes.push(`${inp.words.length - said.length} words were the game (mouth shut)`);
  inp = said ? { ...inp, words: said } : inp;
  const words = inp.words!;

  const speech = speechExcitement(words);
  const w = Math.max(0, Math.min(1, inp.chatWeight ?? 1));
  // A scream / jumpscare reads as a reaction even when no words were said
  const startled = (inp.startleDb ?? 0) >= 12;
  const startlePts = startled ? Math.min(18, ((inp.startleDb ?? 0) - 12) * 1.5 + 12) : 0;
  // A visible reaction on the facecam (laughing, jaw drop) counts only when percentile-normalized against
  // the streamer's own footage — un-normalized fallback scores over-rate naturally expressive streamers.
  const rawFaceScore = Math.max(0, Math.min(1, inp.face?.score ?? 0));
  const faceNormalized = inp.face?.normalized !== false;
  const faceScore = faceNormalized ? rawFaceScore : Math.min(0.74, rawFaceScore);
  const faceReacted = faceNormalized && faceScore >= FACE_REACTED;
  const facePts = faceScore >= FACE_POINTS_FROM ? Math.min(18, (faceScore - FACE_POINTS_FROM) * 55 + 3) : 0;
  const reactionPts = Math.min(22, speech.points + startlePts + facePts);
  r += (reactionPts / 22) * (2.8 + 0.9 * (1 - w));
  if (speech.points >= 8) notes.push(...speech.notes);
  if (startled) notes.push(`startle +${Math.round(inp.startleDb ?? 0)} dB`);
  if (facePts > 0) notes.push(`face ${inp.face?.reasons?.length ? inp.face.reasons.join(' + ') : 'reacting'} (${faceScore.toFixed(2)})`);
  if (speech.points < 8 && !startled && !faceReacted) notes.push('no reaction');

  const hook = bestSpokenHeader(words, inp.peakSec);
  // A quotable line only carries the clip when the streamer was worked up saying it: calm lines that merely read
  // well ("He always had one", "Hold up, phone") rated 8–9 and the user deleted them.
  // (Deadpan lines still count in full when chat clearly laughed at them: the crowd says it landed.)
  const hookLanded = speech.points >= 6 || chatReactionPoints(inp.chat) >= 1.5;
  if (hook?.strong) {
    r += hookLanded ? 1.5 : 0.5;
    notes.push(`hook "${hook.text}"${hookLanded ? '' : ' (said calmly)'}`);
  } else if (hook) {
    r += 0.3;
    notes.push('plain hook');
  } else {
    notes.push('no hook line');
  }

  if (inp.durationSec >= 12 && inp.durationSec <= 35) r += 0.3;
  else if (inp.durationSec > 45) {
    r -= 1;
    notes.push(`long (${Math.round(inp.durationSec)}s)`);
  }

  if (inp.hasFacecam) {
    r += 0.2;
    notes.push('facecam');
  }

  const chatPts = chatReactionPoints(inp.chat);
  r += chatPts;
  if (inp.chat && inp.chat.reactors >= 3) {
    const parts = [
      inp.chat.laughers ? `${inp.chat.laughers} laughing` : '',
      inp.chat.shocked ? `${inp.chat.shocked} shocked` : '',
      inp.chat.clipCalls ? `${inp.chat.clipCalls} "clip it"` : '',
    ].filter(Boolean);
    notes.push(`chat: ${parts.join(', ')} (+${chatPts})`);
  }
  // Chat going off is the audience telling us it landed, even if the streamer stayed deadpan
  const chatLoved = chatPts >= 1.5;
  // Two independent witnesses: the streamer visibly reacted (top ~30% of their own face) AND chat reacted
  // with them. Neither alone is proof, but together they are a reaction even without words or a scream.
  const faceAndChat = facePts > 0 && chatPts >= 0.75;
  if (faceAndChat) {
    r += 1;
    notes.push('face + chat agree');
  }
  // Same idea when chat can't vouch (small streams): a big visible reaction AND a real scream / yell at once
  // (the live sniper already drops startles where the streamer's mouth stayed shut, i.e. game audio).
  if (!faceAndChat && faceReacted && startled) {
    r += 1;
    notes.push('face + scream agree');
  }
  // Small chat, streamer silent: a big visible facial expression (laugh / shock / yell — not just a head turn
  // to read chat) right as the game goes off (strong motion + loud audio, or huge audio hit) is the combo.
  const exprReasons = (inp.face?.reasons ?? []).filter((reason) => !/head jerk|jumped/i.test(reason));
  const onlyHeadJerk = Boolean(inp.face?.reasons?.length) && exprReasons.length === 0;
  const hugeMultiFace = faceReacted && faceScore >= 0.92 && exprReasons.length >= 2;
  const bigGameMoment =
    (inp.visualMult ?? 1) >= (hugeMultiFace ? 2.5 : 3.5) || (inp.audioPeakDb ?? 0) >= (hugeMultiFace ? 10 : 15);
  // ...and they said something about it: the clips kept on face + game alone (no line, no chat) were the ones
  // the user deleted; the good ones ("F*cking Sahara Uniform", "I Didn't Kill Him") all had a spoken line.
  const saidSomething = Boolean(hook) || speech.points >= 4;
  const faceAndGame =
    !faceAndChat && !startled && faceReacted && !onlyHeadJerk && bigGameMoment && saidSomething && w < FACE_GAME_MAX_CHAT_WEIGHT;
  // Still lifts the "no reaction" caps below, but no longer adds points: all 3 such clips the user judged
  // (face + loud game, nothing said, no chat) were deleted.
  if (faceAndGame) notes.push('face + game agree');
  // The streamer's own excited voice (words their mouth actually said) is what separated the clips the user kept
  // from the ones they deleted: speech ≥ 8 was 7/10 of the good ones and 0/12 of the bad ones.
  if (speech.points >= 14) r += 1.5;
  else if (speech.points >= 8) r += 1;
  // The streamer visibly laughing while chat laughs with them is a funny moment even if nobody said a quotable
  // line or got loud (physical comedy, a dumb NPC bit). The clip carries itself visually, so no hook is needed.
  const laughingOnCam = faceScore >= 0.65 && (inp.face?.reasons ?? []).some((reason) => /laugh/i.test(reason));
  const laughedTogether = laughingOnCam && chatLaughedTogether(inp.chat);
  if (laughedTogether) {
    r += 1.5;
    notes.push('streamer + chat laughing together');
    const i = notes.indexOf('no reaction');
    if (i >= 0) notes.splice(i, 1);
  }

  // We could see the streamer the whole time and their face stayed flat: whatever was loud or busy was the
  // game (cutscene, explosion, an NPC yelling), not a reaction. Only chat going off overrules that.
  if (inp.face && faceScore < DEADPAN_FACE && !chatLoved) {
    r -= 1.5;
    notes.push(`deadpan face (${faceScore.toFixed(2)})`);
  }

  // Short-form viewers leave in the first seconds: the moment should land early, not in the last fifth
  if (inp.peakSec !== undefined && inp.durationSec >= 12 && inp.peakSec > inp.durationSec * 0.8) {
    r -= 0.5;
    notes.push('slow payoff');
  }

  // No reaction line to put on screen = nothing to stop the scroll. Loud or busy isn't enough.
  // (a jumpscare carries itself visually: "WAIT FOR IT" works without a quote)
  // (so does a big on-camera reaction: the face is the hook)
  if (!hook?.strong) r = Math.min(r, laughedTogether ? 8.5 : chatPts >= 2 || (faceAndChat && chatLoved) ? 7.5 :faceReacted && faceAndChat ? 7.3 : startled && faceReacted ? 7.2 : startled || faceReacted || faceAndChat ? 6.5 : 6.0);
  // Flat speech + silent chat: a single face twitch or a single audio bump alone shouldn't clear 6/10;
  // only both together (visible scream/scare) or actual spoken excitement / chat reaction can.
  if (speech.points < 8 && !chatLoved && !faceAndChat && !faceAndGame && !laughedTogether && !(faceReacted && startled)) {
    r = Math.min(r, 5.8);
    if (!notes.includes('no reaction')) notes.push('flat speech + quiet chat');
  }
  // Whisper writes "!" when someone shouts and transcribes laughter. With neither, the streamer never
  // got loud or laughed: "oh my god" muttered over a cutscene is not a moment.
  const energetic = words.some((w) => /!/.test(w.w) || /^(?:\(laugh\w*\)|\[laugh\w*\]|(?:ha){2,}h?|lol|lmao+)[!.,?]*$/i.test(w.w.trim()));
  if (!energetic && !chatLoved && !startled && !faceReacted && !faceAndChat && !laughedTogether) {
    r = Math.min(r, 6.0);
    notes.push('never got loud');
  }
  // Thanking subs / raids / TTS: chat and audio spike, nothing happened. Raids flood chat, so chat can't
  // overrule this; only a real visible reaction can.
  const alerts = alertMentions(words);
  if (alerts > 0 && !faceReacted) {
    r = Math.min(r, 5.5);
    notes.push(`alerts / thanking chat (${alerts}×)`);
  }

  // Big active stream (30+ chatters, chatWeight >= 0.8): if we measured live chat and the crowd stayed
  // quiet (chatPts < 1.0), swearing or a loud game sound alone is NOT an 8/10 viral moment.
  if (inp.chat && w >= 0.8 && chatPts < 1.0 && !(faceReacted && startled)) {
    r = Math.min(r, 6.4);
    notes.push('big chat stayed quiet');
  }

  return { rating: round1(Math.max(0, Math.min(10, r))), notes };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// ---------------------------------------------------------------------------------------------
// Gameplay mode: no facecam + a quiet chat. Nobody can vouch for a moment (no face, no crowd), and the
// streamer may barely talk, so "no reaction" says nothing. Judge the game itself instead, relative to this
// stream's own moments: a Pokémon stream spikes +20 dB every minute, so only its biggest moments count.

/** chatWeight below this = chat too quiet to judge a moment (≈ under 16 active chatters) */
export const GAMEPLAY_MAX_CHAT_WEIGHT = 0.5;
/** captures needed before a stream's moments can be ranked (until then nothing clears the bar) */
export const GAMEPLAY_MIN_HISTORY = 8;
/** how many recent captures a moment is ranked against */
export const GAMEPLAY_HISTORY = 60;
/** a capture must beat this share of the stream's moments to pass the quality gate */
export const GAMEPLAY_PASS_PCT = 0.75;

export interface GameIntensityInput {
  /** loudest moment over the stream's normal level (dB) */
  audioPeakDb: number;
  /** motion burst vs. this stream's normal motion (1 = ordinary) */
  visualMult?: number;
  /** biggest sudden loudness jump in the clip (game stings count here) */
  startleDb: number;
  /** what the streamer said (speechExcitement points, 0..30) */
  speechPoints: number;
  /** seconds in the clip clearly louder than the capture's normal level (a sustained moment, not one blip) */
  loudSecs: number;
}

/** How big a gameplay moment is, on its own terms (≈ 0..80). Only meaningful against the same stream's moments. */
export function gameIntensity(g: GameIntensityInput): number {
  const audio = Math.min(25, Math.max(0, g.audioPeakDb));
  const motion = Math.min(6, Math.max(0, (g.visualMult ?? 1) - 1)) * 3;
  const sting = Math.min(10, Math.max(0, g.startleDb - 6)) * 1.5;
  const sustained = Math.min(8, Math.max(0, g.loudSecs));
  const voice = Math.min(20, Math.max(0, g.speechPoints)) * 0.6;
  return round1(audio + motion + sting + sustained + voice);
}

/** Share of `history` this value beats (ties count half). 0 with no history. */
export function percentileOf(history: number[], x: number): number {
  if (!history.length) return 0;
  let below = 0;
  for (const h of history) below += h < x ? 1 : h === x ? 0.5 : 0;
  return below / history.length;
}

export interface GameplayRatingInput {
  /** share of this stream's earlier moments this one beats */
  pct: number;
  /** how many earlier moments it was ranked against */
  historyLen: number;
  words: Word[] | null;
  durationSec: number;
  peakSec?: number;
  chat?: ChatReactionInput;
  audioPeakDb: number;
  visualMult?: number;
  startleDb: number;
}

/**
 * 0–10 rating for a gameplay moment: mostly how it ranks among the stream's own moments (top ~8% → 7+),
 * plus the streamer saying something about it and any chat reaction.
 */
export function rateGameplay(inp: GameplayRatingInput): ClipRating {
  const pct = Math.max(0, Math.min(1, inp.pct));
  const notes = [`gameplay: beats ${Math.round(pct * 100)}% of this stream's moments`];
  let r = 1.5 + pct * 6;

  const speech = inp.words ? speechExcitement(inp.words) : { points: 0, notes: [] as string[] };
  if (speech.points >= 8) {
    r += 0.8;
    notes.push(...speech.notes);
  }
  const hook = inp.words ? bestSpokenHeader(inp.words, inp.peakSec) : null;
  if (hook?.strong) {
    r += 0.5;
    notes.push(`hook "${hook.text}"`);
  }
  const chatPts = chatReactionPoints(inp.chat);
  if (chatPts > 0) {
    r += chatPts;
    notes.push(`chat +${chatPts}`);
  }
  if (inp.durationSec > 45) {
    r -= 1;
    notes.push(`long (${Math.round(inp.durationSec)}s)`);
  }

  // Ranking needs a baseline: the first few moments of a stream can't be "its best" yet
  if (inp.historyLen < GAMEPLAY_MIN_HISTORY) {
    r = Math.min(r, 6.5);
    notes.push(`learning this stream (${inp.historyLen}/${GAMEPLAY_MIN_HISTORY} moments)`);
  }
  // Best of a quiet stretch is still quiet: it has to be a real moment in absolute terms too
  if (inp.audioPeakDb < 8 && (inp.visualMult ?? 1) < 2.5 && inp.startleDb < 12) {
    r = Math.min(r, 5);
    notes.push('nothing big happened');
  }
  const alerts = inp.words ? alertMentions(inp.words) : 0;
  if (alerts > 0) {
    r = Math.min(r, 5.5);
    notes.push(`alerts / thanking chat (${alerts}×)`);
  }

  return { rating: round1(Math.max(0, Math.min(10, r))), notes };
}

// ---------------------------------------------------------------------------------------------
// Library pruning: rate clips already on disk and delete the ones under the bar.

export interface PruneEntry {
  dir: string;
  file: string;
  rating: number;
  notes: string[];
  keep: boolean;
  reason: string;
}

interface ManifestClip {
  file?: string;
  startSec: number;
  endSec: number;
  score?: number;
  reasons?: string[];
  layout?: string;
  rating?: number;
  /** the notes behind `rating`, from capture time */
  ratingNotes?: string[];
  chatReaction?: ChatReactionInput;
  chatWeight?: number;
  startleDb?: number;
  face?: { score: number; normalized?: boolean; reasons?: string[] };
  /** kept as one of its hour's best moments despite rating under the bar */
  candidate?: boolean;
  manual?: boolean;
  createdAtMs?: number;
}

/** Delete a saved clip and its sidecars (srt, txt, .originals backup + edit) from `dir`. */
export async function deleteClipFiles(dir: string, file: string): Promise<void> {
  const base = file.replace(/\.mp4$/i, '');
  for (const p of [
    path.join(dir, file),
    path.join(dir, `${base}.srt`),
    path.join(dir, `${base}.txt`),
    path.join(dir, '.originals', file),
    path.join(dir, '.originals', `${base}.edit.json`),
  ]) {
    await fs.promises.rm(p, { force: true }).catch(() => undefined);
  }
}

/** Parse a sidecar .srt into approximate word timings (each cue's words spread evenly). */
export function wordsFromSrt(srt: string): Word[] {
  const words: Word[] = [];
  const t = (h: string, m: string, s: string, ms: string) => +h * 3600 + +m * 60 + +s + +ms / 1000;
  for (const blk of srt.split(/\r?\n\r?\n/)) {
    const m = blk.match(/(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)\r?\n([\s\S]*)/);
    if (!m) continue;
    const s = t(m[1], m[2], m[3], m[4]);
    const e = t(m[5], m[6], m[7], m[8]);
    const toks = m[9].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    toks.forEach((w, i) => words.push({ w, s: s + ((e - s) * i) / toks.length, e: s + ((e - s) * (i + 1)) / toks.length }));
  }
  return words;
}

function qualityFromReasons(c: ManifestClip): number {
  const m = (c.reasons ?? []).join(' ').match(/quality (\d+)\/100/);
  if (m) return Number(m[1]);
  // VOD clips carry a 0..1 highlight score instead
  return Math.round(Math.max(0, Math.min(1, c.score ?? 0)) * 100);
}

function findManifests(root: string, includeRejected = false): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      // hidden folders, and the "<session>-rejected" review folders (capped on their own)
      if (ent.name.startsWith('.') || (!includeRejected && ent.name.endsWith('-rejected'))) continue;
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name === 'clips.json') out.push(p);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

/** Rate a clip already saved in `dir` from its clips.json entry + sidecar .srt (used by prune and the Library). */
/**
 * A saved clip's rating. Live clips keep the rating they got at capture time: that one saw the full transcript,
 * chat and the streamer's normal face, so it's far more reliable than re-rating from the .srt and clips.json
 * (which put clips you rated 7–8 at 2–4). `recompute` re-rates with the current rules anyway (face:eval uses it
 * to compare rule versions).
 */
export function rateSavedClip(dir: string, c: ManifestClip, opts: { recompute?: boolean } = {}): ClipRating {
  if (!opts.recompute && typeof c.rating === 'number' && Number.isFinite(c.rating)) {
    return { rating: c.rating, notes: c.ratingNotes?.length ? c.ratingNotes : ['rated at capture'] };
  }
  const base = (c.file ?? '').replace(/\.mp4$/i, '');
  const srtPath = path.join(dir, `${base}.srt`);
  let words: Word[] | null = null;
  try {
    if (base && fs.existsSync(srtPath)) words = wordsFromSrt(fs.readFileSync(srtPath, 'utf8'));
  } catch {
    words = null;
  }
  return rateClip({
    qualityScore: qualityFromReasons(c),
    words,
    durationSec: c.endSec - c.startSec,
    hasFacecam: /facecam|split|cam \+/i.test(c.layout ?? ''),
    chat: c.chatReaction,
    chatWeight: c.chatWeight,
    startleDb: c.startleDb,
    face: c.face,
  });
}

/**
 * Rate every clip under `root`. With `apply`, deletes clips under `minRating` (mp4, srt, txt and the
 * .originals copy) and rewrites clips.json. Manual snipes are kept unless `includeManual`.
 */
export function pruneLibrary(
  root: string,
  opts: { minRating?: number; apply?: boolean; includeManual?: boolean; includeCandidates?: boolean } = {}
): PruneEntry[] {
  const minRating = opts.minRating ?? DEFAULT_MIN_RATING;
  const entries: PruneEntry[] = [];
  for (const manifestFile of findManifests(root)) {
    const dir = path.dirname(manifestFile);
    let manifest: { clips?: ManifestClip[] } & Record<string, unknown>;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch {
      continue;
    }
    const kept: ManifestClip[] = [];
    for (const c of manifest.clips ?? []) {
      if (!c.file || !fs.existsSync(path.join(dir, c.file))) continue; // already gone
      const base = c.file.replace(/\.mp4$/i, '');
      const srtPath = path.join(dir, `${base}.srt`);
      const { rating, notes } = rateSavedClip(dir, c);
      const manual = c.manual || (c.reasons ?? []).some((r) => /manual/i.test(r));
      let keep = rating >= minRating;
      let reason = keep ? `≥ ${minRating}` : `< ${minRating}`;
      if (!keep && manual && !opts.includeManual) {
        keep = true;
        reason = 'manual snipe (kept)';
      } else if (!keep && c.candidate && !opts.includeCandidates) {
        keep = true;
        reason = 'best of its hour (kept)';
      }
      entries.push({ dir, file: c.file, rating, notes, keep, reason });
      if (keep) kept.push({ ...c, rating });
      else if (opts.apply) {
        for (const p of [
          path.join(dir, c.file),
          srtPath,
          path.join(dir, `${base}.txt`),
          path.join(dir, '.originals', c.file),
          path.join(dir, '.originals', `${base}.edit.json`),
        ]) {
          fs.rmSync(p, { force: true });
        }
      }
    }
    if (opts.apply) {
      fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, clips: kept }, null, 2), 'utf8');
    }
  }
  return entries;
}

/**
 * autoDelete for the whole library, not only the running live session: removes auto clips rated under
 * `belowRating` once they're `afterMin` old, unless you showed you want them (downloaded, rated at/above the
 * bar yourself, hand-edited 5+ min after capture) or they're manual snipes. Clips without a stored rating are
 * left alone. `skipDirs` = folders another process is managing (the active live session). These deletions are
 * the system's, so they're not recorded as "bad pick" feedback. Returns the deleted files (relative to root).
 */
export async function autoDeleteLibrary(
  root: string,
  opts: { belowRating: number; afterMin?: number; skipDirs?: string[]; nowMs?: number }
): Promise<string[]> {
  const now = opts.nowMs ?? Date.now();
  const graceMs = (opts.afterMin ?? 30) * 60_000;
  const skip = new Set((opts.skipDirs ?? []).map((d) => path.resolve(d)));
  const labels = readLabels(root);
  const feedback = readFeedback(root);
  const removed: string[] = [];
  for (const manifestFile of findManifests(root, true)) {
    const dir = path.dirname(manifestFile);
    if (skip.has(path.resolve(dir))) continue;
    // "<session>-rejected": raw captures the sniper turned down, kept only for review — all of them are low
    const rejected = path.basename(dir).endsWith('-rejected');
    let manifest: { createdAt?: string; clips?: ManifestClip[] } & Record<string, unknown>;
    try {
      manifest = JSON.parse(await fs.promises.readFile(manifestFile, 'utf8'));
    } catch {
      continue;
    }
    const doomed = new Set<string>();
    for (const c of manifest.clips ?? []) {
      if (!c.file) continue;
      if (!rejected) {
        if (typeof c.rating !== 'number' || !Number.isFinite(c.rating) || c.rating >= opts.belowRating) continue;
        if (c.manual || (c.reasons ?? []).some((r) => /manual/i.test(r))) continue;
      }
      const clipPath = path.join(dir, c.file);
      let st: fs.Stats;
      try {
        st = await fs.promises.stat(clipPath);
      } catch {
        continue; // already gone
      }
      const createdMs = c.createdAtMs ?? (Date.parse(manifest.createdAt ?? '') || st.mtimeMs);
      if (now - createdMs < graceMs) continue;
      const key = path.relative(root, clipPath).split(path.sep).join('/');
      const mine = labels[key];
      if (typeof mine === 'number' && mine >= opts.belowRating) continue;
      if (feedback[key]?.downloaded) continue;
      try {
        const edit = JSON.parse(await fs.promises.readFile(path.join(dir, '.originals', c.file.replace(/\.mp4$/i, '.edit.json')), 'utf8')) as { updatedAt?: string };
        if (edit.updatedAt && Date.parse(edit.updatedAt) - createdMs > 5 * 60_000) continue;
      } catch {
        // never edited
      }
      doomed.add(c.file);
    }
    if (!doomed.size) continue;
    for (const file of doomed) {
      await deleteClipFiles(dir, file);
      removed.push(path.relative(root, path.join(dir, file)).split(path.sep).join('/'));
    }
    // re-read: a running live session may have added a reject while we were deleting
    try {
      manifest = JSON.parse(await fs.promises.readFile(manifestFile, 'utf8'));
    } catch {
      // keep what we read before
    }
    manifest.clips = (manifest.clips ?? []).filter((c) => !c.file || !doomed.has(c.file));
    const empty = rejected && !manifest.clips.length && !fs.readdirSync(dir).some((f) => /\.mp4$/i.test(f));
    if (empty) await fs.promises.rm(dir, { recursive: true, force: true });
    else await fs.promises.writeFile(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');
  }
  return removed;
}
