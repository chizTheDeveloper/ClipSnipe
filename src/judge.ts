/**
 * Judge VOD / file candidates the way the live sniper judges captures, so only the moments worth posting get
 * rendered. The VOD picker finds "something happened" (chat activity, loudness, community clips); that alone made
 * driving and menu clips. Here every candidate is rated 0–10 with rateClip: what the streamer said (hook line),
 * their face against their own normal face, a scream, and how many different chatters reacted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { audienceProfile, rateClip, startleFrom } from './rating.ts';
import { type ChatReaction, chatReactionOf } from './chat-reaction.ts';
import { MOUTH_CLOSED, type FaceSummary, faceBaseline, faceNorm, faceReactionTrack, mouthOpenNear, sliceSamples, summarizeFace } from './face.ts';
import { analyzeExpressions, type FaceSample, localCapabilities, transcribe, type Word } from './local-ml.ts';
import { loudnessPerSecond } from './loudness.ts';
import type { Layout } from './layout.ts';
import { extractWav } from './render.ts';
import type { Moment } from './scoring.ts';
import { getVodChat } from './twitch.ts';
import { log } from './proc.ts';

export interface JudgeItem {
  moment: Moment;
  input: string;
  offsetSec: number;
  durationSec: number;
  layout: Layout;
}

export interface Judged {
  rating: number;
  notes: string[];
  face: FaceSummary | null;
  chat?: ChatReaction & { crowdTarget: number };
  chatWeight?: number;
  startleDb: number;
  words: Word[] | null;
}

/** chat after the moment that counts as a reaction (chat replay lines up with the video) */
const CHAT_AFTER_SEC = 20;
/** chat before the moment used to size the audience */
const CHAT_BEFORE_SEC = 180;

export async function judgeCandidates(
  items: JudgeItem[],
  ctx: { vodId?: string; whisperModel: string; language?: string; work: string }
): Promise<Judged[]> {
  const caps = await localCapabilities();
  if (!caps.whisper) log.warn('Whisper not installed: judging without speech (npm run setup:python)');

  // 1. the streamer's face in every candidate, then one baseline across all of them: each moment's face is
  //    ranked against this stream's own ordinary moments, like the live sniper does across captures
  const segs: Array<FaceSample[] | null> = [];
  for (const [i, it] of items.entries()) {
    const cam = it.layout.mode === 'split' ? it.layout.cam : undefined;
    if (!cam || !caps.face) {
      segs.push(null);
      continue;
    }
    try {
      const { samples } = await analyzeExpressions(it.input, { fps: 4, cam, startSec: it.offsetSec, endSec: it.offsetSec + it.durationSec });
      segs.push(sliceSamples(samples, it.offsetSec, it.durationSec));
    } catch (e) {
      log.warn(`candidate ${i + 1}: face unreadable (${(e as Error).message.split('\n').slice(-1)[0]})`);
      segs.push(null);
    }
  }
  const readable = segs.filter((s): s is FaceSample[] => Boolean(s?.length));
  const base = readable.length ? faceBaseline(readable) : null;
  const norm = base ? faceNorm(readable, base) : null;
  if (!readable.length) log.warn('No facecam to read: judging on speech, screams and chat only');

  // 2. per candidate: speech, scream, chat → rating
  const out: Judged[] = [];
  for (const [i, it] of items.entries()) {
    const m = it.moment;
    const seg = segs[i];
    const face = seg && base ? summarizeFace(faceReactionTrack(seg, base), norm ?? undefined) : null;

    let words: Word[] | null = null;
    if (caps.whisper) {
      const wav = path.join(ctx.work, `judge-${i}.wav`);
      try {
        await extractWav(it.input, it.offsetSec, it.durationSec, wav);
        words = (await transcribe(wav, ctx.whisperModel, ctx.language)).words;
      } catch (e) {
        log.warn(`candidate ${i + 1}: transcription failed (${(e as Error).message.split('\n')[0]})`);
      } finally {
        await fs.promises.unlink(wav).catch(() => undefined);
      }
    }

    const loud = await loudnessPerSecond(it.input, { seekSec: it.offsetSec, durationSec: it.durationSec }).catch(() => [] as number[]);
    const st = loud.length ? startleFrom(loud, 0, it.durationSec) : { db: 0, atSec: NaN };
    let startleDb = st.db;
    // a loud jump with the streamer's mouth shut was the game, not a scream
    if (startleDb >= 12 && seg && Number.isFinite(st.atSec)) {
      const mouth = mouthOpenNear(seg, st.atSec);
      if (mouth !== null && mouth < MOUTH_CLOSED) startleDb = 0;
    }
    const finite = loud.filter(Number.isFinite).sort((a, b) => a - b);
    const audioPeakDb = finite.length ? finite[finite.length - 1] - finite[Math.floor(finite.length / 2)] : 0;

    let chat: Judged['chat'];
    let chatWeight: number | undefined;
    if (ctx.vodId) {
      try {
        const msgs = await getVodChat(ctx.vodId, m.peakSec - CHAT_BEFORE_SEC, m.peakSec + CHAT_AFTER_SEC + 5);
        const active = new Set(msgs.filter((x) => x.sec < m.peakSec).map((x) => x.user)).size;
        const prof = audienceProfile(active);
        chat = { ...chatReactionOf(msgs, m.peakSec, m.peakSec + CHAT_AFTER_SEC), crowdTarget: prof.crowdTarget };
        chatWeight = prof.chatWeight;
      } catch {
        // no chat replay: the streamer alone decides
      }
    }

    const r = rateClip({
      qualityScore: Math.round(Math.max(0, Math.min(1, m.score)) * 100),
      words,
      durationSec: it.durationSec,
      hasFacecam: it.layout.mode === 'split',
      peakSec: Math.max(0, m.peakSec - m.startSec),
      chat,
      chatWeight,
      startleDb,
      face: face ?? undefined,
      audioPeakDb,
    });
    out.push({ rating: r.rating, notes: r.notes, face, chat, chatWeight, startleDb, words });
  }
  return out;
}
