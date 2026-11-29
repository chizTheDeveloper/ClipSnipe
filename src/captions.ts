/** Word-synced captions (ASS for burn-in, SRT for upload) built from Whisper word timestamps. */
import type { Word } from './local-ml.ts';

export interface CaptionLine {
  start: number;
  end: number;
  words: Word[];
}

const MAX_WORDS = 3;
const MAX_CHARS = 18;
const GAP_BREAK = 0.6;

/** maxWords/maxChars per caption line: 3/18 by default, 2/14 for punchy 1–2 word Shorts captions */
export function groupLines(words: Word[], opts: { maxWords?: number; maxChars?: number } = {}): CaptionLine[] {
  const maxWords = opts.maxWords ?? MAX_WORDS;
  const maxChars = opts.maxChars ?? (maxWords <= 2 ? 14 : MAX_CHARS);
  const lines: CaptionLine[] = [];
  let cur: Word[] = [];
  const push = () => {
    if (cur.length) lines.push({ start: cur[0].s, end: cur[cur.length - 1].e, words: cur });
    cur = [];
  };
  for (const w of words) {
    const prev = cur[cur.length - 1];
    const chars = cur.reduce((a, x) => a + x.w.length + 1, 0) + w.w.length;
    if (prev && (cur.length >= maxWords || chars > maxChars || w.s - prev.e > GAP_BREAK || /[.!?,]$/.test(prev.w))) push();
    cur.push(w);
  }
  push();
  // hold each line on screen until the next starts (if close), so captions don't flicker
  for (let i = 0; i < lines.length; i++) {
    const next = lines[i + 1];
    const hold = next ? Math.min(next.start, lines[i].end + 0.5) : lines[i].end + 0.4;
    lines[i].end = Math.max(lines[i].end, hold);
  }
  return lines;
}

function assTime(sec: number): string {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const cs = Math.floor((s % 1) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function assEscape(t: string): string {
  return maskSlurs(t).replace(/\\/g, '').replace(/[{}]/g, '').replace(/\r?\n/g, ' ');
}

/**
 * Slurs never reach anything that gets posted (burned-in subtitles, .srt, titles, post captions):
 * "n****", "f*****". Platforms suppress or strike clips with them in text, and it's not ours to print.
 */
export function maskSlurs(t: string): string {
  return t.replace(/\b(n)[i1](gg\w*)|\b(f)[a@](g\w*)|\b(r)(etard\w*)/gi, (m) => m[0] + '*'.repeat(Math.max(3, m.replace(/[^a-z0-9@]/gi, '').length - 1)));
}

export type CaptionStyle = 'hormozi' | 'neon' | 'minimal' | 'boxed' | 'viral';

export interface HeaderStyle {
  /** hex fill color, e.g. "#FFFFFF" or "#FFE600" */
  color?: string;
  /** 'outline' (default thick black stroke), 'pill' (dark rounded box behind text), 'shadow' (clean drop shadow) */
  bg?: 'outline' | 'pill' | 'shadow';
  /** font size multiplier (0.7..1.4, default 1) */
  scale?: number;
  /** override font family (e.g. 'Arial Black', 'Impact', 'Segoe UI', 'Georgia') */
  font?: string;
}


export interface AssOptions {
  font: string;
  /** vertical centre of captions in the 1080x1920 frame */
  captionY: number;
  style?: CaptionStyle;
  hook?: { text: string; y: number; durationSec: number };
  /** big title pinned to the top for the whole clip, e.g. "GTA 6" */
  header?: { text: string; y: number; durationSec: number; style?: HeaderStyle };
  /** subtle corner handle / watermark text, e.g. "@xqc" */
  watermark?: string;
  /** draw a thin animated progress bar along the bottom edge */
  progressBar?: { durationSec: number; color?: string };
  /** mask swears in burned-in captions ("F*CK", "SH*T"): Shorts quietly limits reach on profane text */
  censor?: boolean;
  /** bracketed reaction cues shown in the caption spot during non-speech beats, e.g. "*SHOCKED*" */
  cues?: Array<{ atSec: number; text: string; durationSec?: number }>;
}

/** Convert #RRGGBB hex string to ASS BGR color (&H00BBGGRR&). */
function hexToAssColor(hex: string | undefined, fallback = '&H00FFFFFF&'): string {
  const m = (hex || '').trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return fallback;
  const h = m[1].toUpperCase();
  return `&H00${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}&`;
}

interface StyleSpec {
  size: number;
  primary: string;
  highlight: string;
  outlineCol: string;
  backCol: string;
  borderStyle: number;
  outline: number;
  shadow: number;
  uppercase: boolean;
  popScale: number;
  /** overrides the default font (e.g. a condensed face for the viral style) */
  font?: string;
}

/** Tall condensed bold face for the viral style: Impact ships with Windows and macOS */
const CONDENSED_FONT = process.env.CLIPSNIPE_CONDENSED_FONT || (process.platform === 'linux' ? 'DejaVu Sans Condensed' : 'Impact');

const CAPTION_STYLES: Record<CaptionStyle, StyleSpec> = {
  viral: {
    size: 112,
    primary: '&H00FFFFFF',
    highlight: '&H0000E6FF&', // #FFE600 yellow
    outlineCol: '&H00000000',
    backCol: '&H00000000',
    borderStyle: 1,
    outline: 9,
    shadow: 0,
    uppercase: true,
    popScale: 108,
    font: CONDENSED_FONT,
  },
  hormozi: {
    size: 86,
    primary: '&H00FFFFFF',
    highlight: '&H0000E6FF&', // #FFE600 yellow
    outlineCol: '&H00000000',
    backCol: '&H96000000',
    borderStyle: 1,
    outline: 7,
    shadow: 3,
    uppercase: true,
    popScale: 112,
  },
  neon: {
    size: 84,
    primary: '&H00FFFFFF',
    highlight: '&H00EED322&', // #22D3EE cyan
    outlineCol: '&H00421810',
    backCol: '&H80000000',
    borderStyle: 1,
    outline: 6,
    shadow: 4,
    uppercase: true,
    popScale: 110,
  },
  minimal: {
    size: 68,
    primary: '&H00F8FAFC',
    highlight: '&H004DD3FC&', // #FCD34D warm gold
    outlineCol: '&H00111111',
    backCol: '&H64000000',
    borderStyle: 1,
    outline: 4,
    shadow: 2,
    uppercase: false,
    popScale: 104,
  },
  boxed: {
    size: 76,
    primary: '&H00FFFFFF',
    highlight: '&H0080DE4A&', // #4ADE80 bright green
    outlineCol: '&H30000000',
    backCol: '&H30000000',
    borderStyle: 3,
    outline: 14,
    shadow: 0,
    uppercase: true,
    popScale: 106,
  },
};

export function buildAss(lines: CaptionLine[], opts: AssOptions): string {
  const spec = CAPTION_STYLES[opts.style ?? 'hormozi'] ?? CAPTION_STYLES.hormozi;
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${spec.font ?? opts.font},${spec.size},${spec.primary},${spec.primary},${spec.outlineCol},${spec.backCol},-1,0,0,0,100,100,1,0,${spec.borderStyle},${spec.outline},${spec.shadow},5,60,60,0,1
Style: Hook,${opts.font},58,&H00000000,&H00000000,&H00FFFFFF,&H00FFFFFF,-1,0,0,0,100,100,0,0,3,18,0,5,80,80,0,1
Style: Header,${opts.header?.style?.font || opts.font},116,&H00FFFFFF,&H00FFFFFF,&H00000000,&HB0000000,-1,0,0,0,100,100,1,0,1,9,4,5,40,40,0,1
Style: HeaderPill,${opts.header?.style?.font || opts.font},116,&H00FFFFFF,&H00FFFFFF,&H28000000,&H28000000,-1,0,0,0,100,100,1,0,3,20,0,5,40,40,0,1
Style: Watermark,${opts.font},34,&H55FFFFFF,&H55FFFFFF,&H90000000,&H00000000,-1,0,0,0,100,100,1,0,1,3,1,9,40,40,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const events: string[] = [];
  const totalDur = Math.max(
    opts.progressBar?.durationSec ?? 0,
    opts.hook?.durationSec ?? 0,
    opts.header?.durationSec ?? 0,
    lines.length ? lines[lines.length - 1].end : 0,
    1
  );

  if (opts.watermark?.trim()) {
    events.push(
      `Dialogue: 2,${assTime(0)},${assTime(totalDur)},Watermark,,0,0,0,,{\\an9\\pos(1035,44)}${assEscape(opts.watermark.trim())}`
    );
  }

  if (opts.progressBar && opts.progressBar.durationSec > 0) {
    const dur = opts.progressBar.durationSec;
    const barColor = opts.progressBar.color || '&H00FF5C7C&'; // #7C5CFF accent in BGR
    // Smooth 1080px progress bar along the bottom edge using \t(\fscx)
    events.push(
      `Dialogue: 2,${assTime(0)},${assTime(dur)},Cap,,0,0,0,,{\\an7\\pos(0,1908)\\bord0\\shad0\\1c&H80000000&\\p1}m 0 0 l 1080 0 l 1080 12 l 0 12{\\p0}`
    );
    events.push(
      `Dialogue: 3,${assTime(0)},${assTime(dur)},Cap,,0,0,0,,{\\an7\\pos(0,1908)\\bord0\\shad0\\1c${barColor}\\fscx0\\t(0,${Math.round(dur * 1000)},\\fscx100)\\p1}m 0 0 l 1080 0 l 1080 12 l 0 12{\\p0}`
    );
  }

  if (opts.header?.text.trim()) {
    const raw = opts.header.text.trim().toUpperCase();
    const wrappedLines = wrapHeader(raw, 20);
    const longest = Math.max(...wrappedLines.map((l) => l.length), 1);
    const text = wrappedLines.map(assEscape).join('\\N');
    const hs = opts.header.style ?? {};
    const scale = Math.max(0.65, Math.min(1.5, Number(hs.scale) || 1));
    const size = Math.round(headerFontSize(wrappedLines.length > 1 ? 'X'.repeat(longest) : raw, wrappedLines.length) * scale);
    const col = hexToAssColor(hs.color, '&H00FFFFFF&');
    const bg = hs.bg ?? 'outline';
    const end = assTime(opts.header.durationSec);
    // pop in (scale 82% → 105% → 100%), then stay for the whole clip
    const pop = '\\fscx82\\fscy82\\t(0,180,\\fscx105\\fscy105)\\t(180,280,\\fscx100\\fscy100)';
    const pos = `\\an5\\pos(540,${opts.header.y})\\fs${size}`;
    if (bg === 'pill') {
      events.push(`Dialogue: 5,${assTime(0)},${end},HeaderPill,,0,0,0,,{${pos}${pop}\\1c${col}}${text}`);
    } else if (bg === 'shadow') {
      events.push(`Dialogue: 4,${assTime(0)},${end},Header,,0,0,0,,{${pos}${pop}\\1c&H00000000&\\3c&H00000000&\\alpha&H48&\\bord10\\blur8\\shad0}${text}`);
      events.push(`Dialogue: 5,${assTime(0)},${end},Header,,0,0,0,,{${pos}${pop}\\1c${col}\\bord2\\shad5}${text}`);
    } else {
      // layer 4: soft dark drop shadow for legibility over bright facecams; layer 5: crisp bold text with thick black edge
      events.push(`Dialogue: 4,${assTime(0)},${end},Header,,0,0,0,,{${pos}${pop}\\1c&H00000000&\\3c&H00000000&\\alpha&H66&\\bord14\\blur6\\shad0}${text}`);
      events.push(`Dialogue: 5,${assTime(0)},${end},Header,,0,0,0,,{${pos}${pop}\\1c${col}}${text}`);
    }
  }

  if (opts.hook?.text) {
    events.push(
      `Dialogue: 1,${assTime(0)},${assTime(opts.hook.durationSec)},Hook,,0,0,0,,{\\pos(540,${opts.hook.y})\\fad(120,200)}${assEscape(opts.hook.text)}`
    );
  }
  for (const line of lines) {
    for (let i = 0; i < line.words.length; i++) {
      const from = i === 0 ? line.start : line.words[i].s;
      const to = i + 1 < line.words.length ? line.words[i + 1].s : line.end;
      if (to - from < 0.02) continue;
      const text = line.words
        .map((w, j) => {
          const raw = opts.censor ? censorSwears(w.w) : w.w;
          const t = assEscape(spec.uppercase ? raw.toUpperCase() : raw);
          return j === i
            ? `{\\c${spec.highlight}\\fscx${spec.popScale}\\fscy${spec.popScale}}${t}{\\c${spec.primary}&\\fscx100\\fscy100}`
            : t;
        })
        .join(' ');
      events.push(`Dialogue: 0,${assTime(from)},${assTime(to)},Cap,,0,0,0,,{\\pos(540,${opts.captionY})}${text}`);
    }
  }
  // reaction cues fill silent beats only: never on top of a spoken caption
  for (const c of opts.cues ?? []) {
    const end = c.atSec + (c.durationSec ?? 1.2);
    if (lines.some((l) => l.start < end && l.end > c.atSec)) continue;
    const t = assEscape(spec.uppercase ? c.text.toUpperCase() : c.text);
    const pop = `\\fscx70\\fscy70\\t(0,120,\\fscx${spec.popScale}\\fscy${spec.popScale})\\t(120,220,\\fscx100\\fscy100)`;
    events.push(`Dialogue: 0,${assTime(c.atSec)},${assTime(end)},Cap,,0,0,0,,{\\pos(540,${opts.captionY})\\c${spec.highlight}${pop}}${t}`);
  }
  return header + events.join('\n') + '\n';
}

/** Splits a catchy header cleanly into 1–2 balanced lines so it stays large and readable. */
export function wrapHeader(text: string, maxLine = 20): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLine) return [clean];
  const words = clean.split(' ');
  if (words.length < 2) return [clean.slice(0, maxLine)];
  // Pick the split point that balances both lines best
  let bestIdx = 1;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    const diff = Math.abs(a.length - b.length) + (a.length > maxLine ? 20 : 0) + (b.length > maxLine ? 20 : 0);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return [words.slice(0, bestIdx).join(' '), words.slice(bestIdx).join(' ')];
}

/** Shrinks the header so long titles still fit in ~960px. */
export function headerFontSize(text: string, lineCount = 1): number {
  const maxSz = lineCount > 1 ? 94 : 124;
  return Math.max(58, Math.min(maxSz, Math.floor(940 / (0.66 * Math.max(1, text.length)))));
}

/** Twitch categories that aren't a game, so the stream title is searched instead. */
const NON_GAME = /^(just chatting|irl|talk shows?( & podcasts)?|music|art|asmr|special events|sports|travel & outdoors|food & drink|pools, hot tubs,? (and|&) beaches|science & technology|software and game development|makers & crafting|always on|games \+ demos)$/i;

/** Short, recognisable names for games people put in titles/categories. */
const GAME_ALIASES: Array<[RegExp, string]> = [
  [/\b(gta|grand theft auto)\s*(6|vi)\b/i, 'GTA 6'],
  [/\b(gta|grand theft auto)\s*(5|v)\b|\bgta\s*rp\b/i, 'GTA 5'],
  [/\bgta\b|\bgrand theft auto\b/i, 'GTA'],
  [/\bcall of duty\b|\bwarzone\b/i, 'CALL OF DUTY'],
  [/\bfortnite\b/i, 'FORTNITE'],
  [/\bminecraft\b/i, 'MINECRAFT'],
  [/\bvalorant\b/i, 'VALORANT'],
  [/\bleague of legends\b/i, 'LEAGUE OF LEGENDS'],
  [/\bcounter-?strike\b|\bcs ?2\b/i, 'CS2'],
  [/\belden ring\b/i, 'ELDEN RING'],
  [/\b(nba )?2k\d\d\b/i, 'NBA 2K'],
];

export interface AutoHeaderContext {
  viewerTitle?: string;
  reasons?: string[];
  spokenText?: string;
  /** word-timed transcript of the clip; preferred over spokenText (lets us favour what was said at the peak) */
  words?: Word[];
  /** seconds into the clip where the highlight peaks (loudest moment / trigger) */
  peakSec?: number;
  channel?: string;
  /** only return a viewer title or spoken quote, never a generic template */
  quoteOnly?: boolean;
}

// What happened — strongest signal that a line describes the actual highlight
const EVENT_RE =
  /\b(kill(?:ed|s|ing)?|died|dead|die|dying|murder(?:ed)?|shot|shoot(?:ing)?|exploded?|blew (?:up|it)|explosion|crash(?:ed|ing)?|wreck(?:ed)?|ran (?:me |him |her |them )?over|run (?:me |him |her |them )?over|robb(?:ed|ing)|rob|stole|steal(?:ing)?|heist|arrest(?:ed)?|busted|chased?|escaped?|push(?:ed)?|threw|thrown|fell|falling|flipped|jumped|drown(?:ed|ing)?|caught|hit (?:me|him|her|them)|clutch|ace|snip(?:ed|ing)|headshot|bodied|destroyed|betray(?:ed)?|scammed|glitch(?:ed)?|bugged)\b/i;
// Plain "what/how/why" questions and casual filler ("bro", "actually", "why would", "let's go") are not hype; real reactions are
const HYPE_RE =
  /\b(no way|crazy|insane|(?<!\b(?:i|if|to|gonna|can'?t|you|we|they|just|and|will|let's|let me)\s)wait(?=\s*[,!?.]|\s+(?:what|wait|no|hold))|wild|hell nah|hell no|oh my god|omg|bruh|not again|what the (?:hell|heck|f\w*)|what was that|what (?:just )?happened|how did (?:he|she|they|you|i)|are you (?:\w+ )?serious|you(?:'re| are)? (?:\w+ )?(?:serious|kidding|tripping|trippin'?|crazy|insane)|oh no|no shot|stop it|who does that)\b/i;
// Slurs never go in a header; ordinary swears are censored ("F*CKED") instead of dropping the line —
// the shocked, sweary line is often the whole point of the clip
const SLUR_RE = /\b(n[i1]gg\w*|f[a@]g\w*|retard\w*)\b/i;
const SWEAR_RE = /\b(motherfuck\w*|fuck\w*|shit\w*|bitch\w*|asshole|dick)\b/gi;
export function censorSwears(t: string): string {
  return t.replace(SWEAR_RE, (w) => w.replace(/^(motherf|f|sh|b|assh|d)([aeiou])/i, (_m, a: string) => `${a}*`));
}
/** Undo Whisper token spacing: "y 'all" → "y'all", "spider -man" → "spider-man", "7 ,000" → "7,000", "1 %" → "1%" */
export function tidyWhisperText(t: string): string {
  return t
    .replace(/(\w)\s+'(?=[a-z])/gi, "$1'")
    .replace(/(\w)\s+-(?=\w)/g, '$1-')
    .replace(/(\d)\s+,(?=\d{3})/g, '$1,')
    .replace(/(\d)\s+%/g, '$1%');
}
// A header must not end mid-thought
const DANGLING_END = /\b(a|an|the|and|or|but|because|so|to|of|on|in|at|for|with|my|your|their|our|is|are|was|i|he|she|we|they|like|just|little|about|if|oh|well|um|uh|it's|that's|i'm|you're|we're|they're|he's|she's|there's|what's|it|that)$/i;
const PERSON_RE = /\b(i|he|she|they|we|you|bro|my)\b/i;
/** Words a quote can't start with: it began mid-sentence ("One what about this one", "Your ass down", "Of the car") */
const DANGLING_START = /^(?:of|to|in|on|at|for|with|from|into|onto|about|than|one|down|up|out|off|over)\b/i;
/** Tag words tacked onto the end of a line ("…car guy, yeah", "…now, huh", "…let's go bro") */
const TRAILING_TAG = /(?:,?\s+(?:yeah|yea|huh|bro|bruh|man|dude|right|okay|ok|lol|yo|sir|girl|boy|guys))+$/i;
/** Spoken lead-ins that only connect to what came before ("and then, oh wait", "but", "so") */
const LEADING_JOIN = /^(?:(?:and|but|so|then|or|because|cause|'cause|plus|also),?\s+)+/i;

/**
 * Tidy a spoken line into a quote: collapse stutters ("I'm looking I'm looking" → "I'm looking",
 * "what a bow what a bow" → "what a bow"), drop trailing tag words and leading conjunctions.
 */
export function tidyQuote(text: string): string {
  let t = text.replace(/\s+/g, ' ').trim();
  // repeated runs of 2–4 words ("I'm looking I'm looking"). Single repeated words ("ugly ugly") are usually Whisper
  // garble, which the header picker rejects on its own
  for (let n = 4; n >= 2; n--) {
    const re = new RegExp(`\\b((?:[\\w'*]+[,!?.]?\\s+){${n - 1}}[\\w'*]+)[,!?.]?(?:\\s+\\1[,!?.]?)+(?=\\s|$)`, 'gi');
    t = t.replace(re, '$1');
  }
  for (let i = 0; i < 3; i++) {
    const before = t;
    t = t.replace(/[,.;:]+$/, '').replace(TRAILING_TAG, '').replace(LEADING_JOIN, '').trim();
    if (t === before) break;
  }
  return t;
}

/** A quote that would read as broken on its own: starts mid-sentence, or ends mid-thought. */
export function isBrokenQuote(text: string): boolean {
  const bare = text.replace(/[^a-z0-9'* ]+/gi, ' ').replace(/\s+/g, ' ').trim();
  // "Are you f*cking" / "This is freaking": the word that mattered got cut off
  return !bare || DANGLING_START.test(bare) || DANGLING_END.test(bare) || /\b(?:f\*?cking|freaking|frickin|fricking|really|very|so)$/i.test(bare);
}
const PROFANE_RE = /\b(fuck\w*|shit\w*|bitch\w*|damn|ass|asshole|dick|motherfuck\w*|n[i1]gg\w*|f[a@]g\w*|retard\w*)\b/gi;
const FILLER_START = /^(?:(?:oh(?!,?\s+my\s+(?:god|gosh|lord)\b)|ok(?:ay)?|yo|yeah|yes|no|uh|um|like|so|and|but|then|dude|man|bro|boy|hey|alright|well|pretty much|see),?\s+)+/i;
const LAUGH_RE = /^(?:(?:ha|he|lol|lmao|haha+)[\s!.,]*)+$/i;
// Bare reaction-only exclamations with zero subject/context make terrible headers ("OH MY GOD", "THIS IS CRAZY")
const BARE_EXCLAMATION_RE =
  /^(?:(?:oh,?\s+)?(?:my\s+god|my\s+gosh|no|wait|man|bro|dude)|(?:this|that)(?:'s|\s+is)\s+(?:crazy|wild|insane|nuts)|no\s+way|no\s+shot|what\s+the\s+(?:hell|heck|f\*?ck)|wait,?\s+what(?:\s+\w+)?|let'?s\s+go|hold\s+(?:on|up)|stop\s+it|come\s+on|c'?mon(?:\s+\w+)?)[!?.]*$/i;
// Everyday small talk / NPC pleasantries should never be used as a [plain] header
const SMALL_TALK_RE =
  /\b(?:have a (?:nice|good|great) (?:day|evening|night|one)|see you (?:later|soon|tomorrow)|good (?:morning|evening|night|afternoon)|let'?s (?:keep moving|go|get out of here)|c'?mon babe|you'?ll do nicely|thank(?:s| you) so much|take care|how are you|nice to meet)\b/i;

/**
 * Picks the transcript line that best says what happened in the highlight (zero AI):
 * event words ("I killed her", "he crashed") > hype phrasing > exclamations, weighted toward the loudest moment.
 * Returns undefined if nothing is header-worthy, so callers fall back to templates.
 */
export function bestSpokenHeader(words: Word[], peakSec?: number): { text: string; atSec: number; strong: boolean } | undefined {
  if (!words.length) return undefined;
  // 1. Group words into sentences (punctuation or a >0.9s pause ends one)
  const sentences: Array<{ text: string; start: number; end: number; conf: number; frag?: boolean }> = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    const ps = cur.map((w) => w.p).filter((p): p is number => typeof p === 'number');
    sentences.push({
      text: tidyWhisperText(cur.map((w) => w.w).join(' ')),
      start: cur[0].s,
      end: cur[cur.length - 1].e,
      conf: ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 1,
    });
    cur = [];
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (cur.length && w.s - cur[cur.length - 1].e > 0.9) flush();
    // Unpunctuated run-ons: Whisper still capitalises a new sentence ("…Florida seriously This is crazy")
    else if (cur.length >= 2 && SENTENCE_OPENER.test(w.w) && !/,$/.test(cur[cur.length - 1].w)) flush();
    cur.push(w);
    if (/[.!?]["')\]]*$/.test(w.w)) flush();
  }
  flush();

  // 1b. A sentence too long for a header may still hold a great clause:
  // "Brian called, wait, whoa, whoa, what happened?" → "whoa, whoa, what happened?"
  for (const s of [...sentences]) {
    if (s.text.length <= 36) continue;
    const parts = s.text.split(/(?<=,)\s+/);
    if (parts.length < 2) continue;
    for (let i = 0; i < parts.length; i++) {
      for (let j = i; j < parts.length; j++) {
        if (i === 0 && j === parts.length - 1) continue;
        const text = parts.slice(i, j + 1).join(' ');
        if (text.length > 44) break;
        sentences.push({ ...s, text, frag: true });
      }
    }
  }

  // 2. Score each candidate. A strong line (event / hype) wins; otherwise the most substantial
  // real line from the clip still beats a generic template.
  let best: { text: string; atSec: number; score: number } | undefined;
  let plain: { text: string; atSec: number; score: number } | undefined;
  const hasPeak = peakSec !== undefined && Number.isFinite(peakSec);
  for (const s of sentences) {
    if (LAUGH_RE.test(s.text.trim()) || SLUR_RE.test(s.text)) continue;
    const swore = new RegExp(SWEAR_RE.source, 'i').test(s.text.replace(/\b(?:fuck|screw|forget)\s+(?:it|that|this)\b/gi, ''));
    const base = censorSwears(s.text.replace(/\b(?:fuck|screw|forget)\s+(?:it|that|this)\b,?/gi, ' ')).replace(/\b(um+|uh+|erm)\b,?/gi, ' ').replace(/\s+([,.!?])/g, '$1').replace(/\s+/g, ' ').trim().replace(/^[,.!?\s]+/, '');
    // Drop lead-in filler ("oh, yeah, so ...") unless that would gut a short exclamation ("Oh my god")
    let text = base.replace(FILLER_START, '');
    const wordCount = (t: string) => t.split(/\s+/).filter((x) => /[a-z0-9]/i.test(x)).length;
    if (wordCount(text) < 3 && wordCount(base) >= 3) text = base;
    text = tidyQuote(cleanCatchyTitle(text, 200).replace(/[,.]+$/, ''));
    if (text.length > 36) continue; // never cut a quote mid-sentence
    if (DANGLING_END.test(text.replace(/[^a-z0-9' ]+$/i, ''))) continue;
    if (DANGLING_START.test(text)) continue; // began mid-sentence ("One what about…", "Your ass down")
    if (/[\d%]\s*[?!]?$/.test(text)) continue; // "WHAT THE 1 %" — cut-off number
    const toks = text.split(/\s+/).filter((t) => /[a-z0-9]/i.test(t));
    if (toks.length < 2 || toks.length > 8) continue;
    const uniq = new Set(toks.map((t) => t.toLowerCase().replace(/[^a-z0-9']/g, '')));
    if (uniq.size < Math.ceil(toks.length * 0.6)) continue; // "go go go go"
    // Reject repeated adjacent words ("ugly ugly", "the the") and bare filler exclamations ("OH MY GOD", "THIS IS CRAZY")
    if (/\b([a-z']{2,})\s+\1\b/i.test(text)) continue;
    if (BARE_EXCLAMATION_RE.test(text)) continue;
    if (/\bthe\s+f\*?ck$/i.test(text) && !/\bwhat\s+the\s+f\*?ck$/i.test(text)) continue; // garbled run-on tail

    const isEvent = EVENT_RE.test(text);
    // A swear shouted or asked ("You f*cked your son!", "Are you f*cking serious?") is a reaction
    const isHype = HYPE_RE.test(s.text) || (swore && /[!?]/.test(s.text));
    let score = 0;
    if (isEvent) score += 4;
    if (isHype) score += 2;
    if (/!/.test(s.text)) score += 2;
    else if (/\?/.test(s.text)) score += 1;
    if (PERSON_RE.test(text) && isEvent) score += 1;
    if (toks.length === 2 && !isEvent) score -= 2;
    if (s.conf < 0.5) score -= 2;
    const near = hasPeak ? 3 * Math.max(0, 1 - Math.abs((s.start + s.end) / 2 - peakSec!) / 8) : 0;

    // Strong: event or hype phrasing on its own merit (no longer needs "!" or the peak to qualify)
    if ((isEvent || isHype) && score >= 2) {
      const total = score + near;
      if (!best || total > best.score) best = { text: text.toUpperCase(), atSec: s.start, score: total };
      continue;
    }

    // Plain: a real statement with some substance — not small talk, bare questions, or stopwords
    // Fragments of longer sentences and lines with a word censored out read as broken on their own
    if (s.frag) continue;
    if (SMALL_TALK_RE.test(text)) continue;
    if (s.conf < 0.5 || toks.length < 3 || /\?/.test(s.text)) continue;
    const content = toks.filter((t) => t.replace(/[^a-z']/gi, '').length >= 4 && !PLAIN_STOP.test(t.replace(/[^a-z']/gi, ''))).length;
    if (content < 2) continue;
    const total = content + (toks.length >= 4 && toks.length <= 6 ? 1 : 0) + near;
    if (!plain || total > plain.score) plain = { text: text.toUpperCase(), atSec: s.start, score: total };
  }
  const pick = best ?? plain;
  return pick ? { text: pick.text, atSec: pick.atSec, strong: Boolean(best) } : undefined;
}

const LAUGH_TOKEN_RE = /^(?:\(laugh\w*\)|\[laugh\w*\]|(?:ha){2,}h?|(?:he){2,}|lol|lmao+|lmfao|hah+)[!.,?]*$/i;

/**
 * How "something happened" a clip's speech sounds (0..30): laughter, reactions ("no way", "bro"),
 * events ("he crashed", "I killed her"), exclamations, swearing bursts. Plain conversation scores ~0.
 */
export function speechExcitement(words: Word[]): { points: number; notes: string[] } {
  const notes: string[] = [];
  if (!words.length) return { points: 0, notes };
  const text = words.map((w) => w.w).join(' ');
  const laughs = words.filter((w) => LAUGH_TOKEN_RE.test(w.w.trim())).length;
  // "Oh my god. Oh my god. Oh my god." is one reaction, not three
  const sentences = [...new Set(text.split(/(?<=[.!?])\s+/).map((s) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, '').trim()))].filter(Boolean);
  const hype = sentences.filter((s) => HYPE_RE.test(s)).length;
  const events = sentences.filter((s) => EVENT_RE.test(s)).length;
  const bangs = (text.match(/!/g) ?? []).length;
  const swears = (text.match(PROFANE_RE) ?? []).length;
  let points = Math.min(16, laughs * 8) + Math.min(12, events * 6) + Math.min(12, hype * 4) + Math.min(6, bangs * 2) + (swears >= 2 ? 4 : 0);
  points = Math.min(30, points);
  if (laughs) notes.push(`laughing ×${laughs}`);
  if (events) notes.push(`action words ×${events}`);
  if (hype) notes.push(`reactions ×${hype}`);
  return { points, notes };
}

// Capitalised words that start a new sentence in unpunctuated Whisper output (names don't)
const SENTENCE_OPENER =
  /^(?:This|That|These|Those|There|What|Why|How|Where|Who|When|Oh|Yo|Bro|Wait|Let's|No|Nah|Yeah|Yes|Okay|Ok|All|Look|Come|He|She|We|They|You|It|It's|Is|Are|Can|Do|Did|Don't|Was|Were|Hey|Dude|Man|Bruh|Now|So|And|But|Then|Well|Like|Just|Please|Stop|Go|Get|My|Our|Your|Everybody|Nobody|Somebody|Jesus|Damn)$/;

// Words that don't make a plain line worth a header on their own
const PLAIN_STOP =
  /^(that'?s|this|these|those|there|their|they'?re|they|them|then|than|what|when|where|which|with|would|could|should|about|just|like|really|gonna|wanna|gotta|going|yeah|okay|alright|right|well|know|think|mean|thing|things|some|something|have|here|from|been|were|your|you'?re|it'?s|i'?m|we'?re|i'?ll|we'?ll|don'?t|didn'?t|can'?t|pretty|much|even|also|maybe|guess|again|though|still|only|very|into|over|back|come|make|made|said|says|tell|look|want|need|sure|kind|stuff|good|thank)$/i;

function stablePick<T>(items: T[], seed: string): T {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return items[Math.abs(h) % items.length];
}

function cleanCatchyTitle(raw: string, maxLen = 38): string {
  // Strip noisy emoji runs, repeated punctuation, and clip-spam prefixes
  let s = raw
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\b(clip(?:ped)? it|twitch clip)\b/gi, '')
    .replace(/[!?.]{2,}/g, '!')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > maxLen) {
    s = s.slice(0, maxLen).replace(/\s+\S*$/, '').trim();
    // don't leave "...TO ADMIRE THE"
    while (DANGLING_END.test(s) && s.includes(' ')) s = s.replace(/\s+\S+$/, '').trim();
  }
  return s.replace(/^[^a-z0-9]+|[,;:-]+$/gi, '').trim();
}

function detectGameName(game: string | undefined, streamTitle: string | undefined): string | undefined {
  const g = (game || '').trim();
  const hay = NON_GAME.test(g) || !g ? streamTitle || '' : g;
  for (const [re, name] of GAME_ALIASES) if (re.test(hay)) return name;
  if (g && !NON_GAME.test(g) && g.length <= 20) return g.toUpperCase();
  return undefined;
}

/**
 * Distills a clip's transcript into a short, catchy, curiosity-gap punchline summary (3–6 words).
 * Turns long or literal lines ("I was about to go rob this bank", "I didn't kill him that was him")
 * into viral Shorts hooks ("THE ROBBERY WENT SO WRONG", "CAUGHT IN 4K DENYING IT").
 */
export function summarizePunchline(words: Word[], ctx: { channel?: string; game?: string; reasons?: string[] } = {}): string | undefined {
  if (!words.length) return undefined;
  const full = tidyWhisperText(words.map((w) => w.w).join(' ')).toLowerCase();
  const seed = `${ctx.channel || ''}|${full.slice(0, 80)}`;
  const rules: Array<[RegExp, string[]]> = [
    [/\b(didn'?t kill|wasn'?t me|that was him|that was her|blame|framed)\b/i, ['CAUGHT IN 4K DENYING IT', 'BLAMING SOMEONE ELSE IS WILD', 'DENYING IT ON CAMERA']],
    [/\b(rob(?:b(?:ed|ing))?|heist|stole|steal(?:ing)?|bank)\b/i, ['THE ROBBERY WENT SO WRONG', 'HEIST INSTANTLY BACKFIRED', 'WORST ROBBERY ATTEMPT EVER']],
    [/\b(ran (?:me|him|her|them) over|hit by a car|crash(?:ed|ing)?|wreck(?:ed)?|flipped)\b/i, ['DID NOT SEE THAT CAR COMING', 'WORST DRIVER IN THE GAME', '1 SECOND INTO DRIVING...']],
    [/\b(arrest(?:ed)?|busted|police|cops?|chased|jail|prison)\b/i, ['INSTANTLY BUSTED BY COPS', 'THE COPS RUINED EVERYTHING', 'HOW DID THEY GET CAUGHT?!']],
    [/\b(blew up|exploded?|explosion|on fire|grenade|rocket|bomb)\b/i, ['EVERYTHING JUST BLEW UP', 'THAT ESCALATED IN 1 SECOND', 'INSTANT CHAOS OUT OF NOWHERE']],
    [/\b(thousand dollars?|million dollars?|scam(?:med)?|all my money|paid for|for free|broke)\b/i, ['ALL THAT FOR NOTHING...', 'SCAMMED IN BROAD DAYLIGHT', 'THAT WAS NOT WORTH IT']],
    [/\b(fell off|falling|jumped off|flew|flying|launched|ragdoll|wings)\b/i, ['GRAVITY HAD OTHER PLANS', 'THAT JUMP WENT SO WRONG', 'SENT STRAIGHT TO THE MOON']],
    [/\b(betray(?:ed)?|backstab|teammate|killed me|shot me|friendly fire)\b/i, ['ULTIMATE BETRAYAL ON CAMERA', 'NEVER TRUST YOUR TEAMMATE', 'INSTANT KARMA HITS HARD']],
    [/\b(clutch|ace|headshot|snip(?:ed|ing)|no ?scope|one tap|cleanest)\b/i, ['NO WAY THAT SHOT LANDED', 'THE CLEANEST PLAY EVER', 'HOW DID THEY SURVIVE THAT?!']],
    [/\b(jumpscare|scared|freak(?:ed|ing) out|heart attack|behind (?:you|me))\b/i, ['SOUL LEFT THEIR BODY', 'NEVER LOOK BEHIND YOU...', 'WAIT FOR THE JUMPSCARE']],
    [/\b(one hit|one hp|bodied|destroyed|cooked|instant karma|eliminated)\b/i, ['COOKED IN ONE SECOND', 'HOW DID THAT JUST HAPPEN?!', 'INSTANT REGRET IN 3... 2...']],
  ];
  for (const [re, options] of rules) {
    if (re.test(full)) return stablePick(options, seed);
  }
  return undefined;
}

/** Returns 3–5 tailored catchy header ideas for the Clip Editor's Text tab. */
export function suggestHeaderIdeas(
  game: string | undefined,
  streamTitle: string | undefined,
  ctx: AutoHeaderContext = {}
): string[] {
  const ideas: string[] = [];
  const push = (s: string | undefined) => {
    const clean = s?.trim().toUpperCase();
    if (clean && !ideas.includes(clean)) ideas.push(clean);
  };
  if (ctx.words?.length) {
    push(summarizePunchline(ctx.words, { channel: ctx.channel, game, reasons: ctx.reasons }));
    const q = bestSpokenHeader(ctx.words, ctx.peakSec);
    if (q) push(q.text);
  }
  push(autoHeader(game, streamTitle, ctx));
  const gameName = detectGameName(game, streamTitle);
  push(gameName ? `${gameName}: WAIT FOR IT` : 'WAIT FOR THE ENDING...');
  push("YOU CAN'T MAKE THIS UP");
  push('CHAT COULD NOT BELIEVE THIS');
  return ideas.slice(0, 5);
}

/**
 * Generates a catchy, short, viral-ready top header for a clip (100% deterministic, zero AI):
 *  1. Tightened viewer clip title (if descriptive, e.g. "NO SLEEP IS CRAZY")
 *  2. Short punchy spoken quote OR punchline summary from Whisper/VTT captions
 *  3. Signal-aware catchy hook combined with game/category
 */
export function autoHeader(
  game: string | undefined,
  streamTitle: string | undefined,
  ctx: AutoHeaderContext = {}
): string | undefined {
  const gameName = detectGameName(game, streamTitle);

  // 1. Viewer-made clip title (if it's not identical to the generic stream title)
  if (ctx.viewerTitle) {
    const cleaned = cleanCatchyTitle(ctx.viewerTitle, 38);
    const normStream = (streamTitle || '').toLowerCase();
    if (cleaned.length >= 6 && !normStream.includes(cleaned.toLowerCase())) {
      return cleaned.toUpperCase();
    }
  }

  // 2. What was actually said at the highlight (word-timed transcript)
  if (ctx.words?.length) {
    const q = bestSpokenHeader(ctx.words, ctx.peakSec);
    const punch = summarizePunchline(ctx.words, { channel: ctx.channel, game, reasons: ctx.reasons });
    // Keep super-short strong quotes verbatim ("I KILLED HER", "OH, HELL NAH"), otherwise prefer punchline summary
    if (q?.strong && q.text.length <= 24) return q.text;
    if (punch) return punch;
    if (q) return q.text;
  } else if (ctx.spokenText) {
    // untimed fallback: same scoring, sentences in order
    const toks = ctx.spokenText.split(/\s+/).filter(Boolean);
    const q = bestSpokenHeader(toks.map((w, i) => ({ s: i * 0.3, e: i * 0.3 + 0.25, w })));
    if (q) return q.text;
  }
  if (ctx.quoteOnly) return undefined;

  // 2b. Legacy hype-quote match on untimed text
  if (ctx.spokenText && !ctx.words?.length) {
    const sentences = ctx.spokenText
      .split(/(?<=[.!?])\s+/)
      .map((s) => cleanCatchyTitle(s, 36))
      .filter((s) => {
        const wc = s.split(' ').length;
        return wc >= 3 && wc <= 7;
      });
    const hypeQuote = sentences.find((s) => /\b(no way|what|bro|crazy|insane|wait|actually|hell nah|clip|oh my|bruh|wild)\b|[!?]/i.test(s));
    if (hypeQuote) return hypeQuote.toUpperCase();
  }

  // 3. Signal-aware catchy hook (deterministic variety per clip)
  const reasonsJoined = (ctx.reasons ?? []).join(' ').toLowerCase();
  const seed = `${ctx.channel || ''}|${gameName || ''}|${reasonsJoined}|${streamTitle || ''}`;
  const isLaughHype = /laugh|hype|spam/.test(reasonsJoined);
  // "Loud" needs a real reaction (≥ 8 dB over the room / talk). Being smart-trimmed says nothing
  // about loudness, and promising "INSANE REACTION" over a flat clip makes viewers swipe.
  const loudDb = Math.max(0, ...[...reasonsJoined.matchAll(/\+(\d+)\s*db/g)].map((m) => Number(m[1])));
  const isLoud = loudDb >= 8;
  const isFastChat = /chat [\d.]+×/.test(reasonsJoined);
  const isAction = /visual action|live action|× motion|action \d/.test(reasonsJoined);

  // Motion alone (camera whips, menus, cutscene cuts) promises chaos the clip rarely delivers
  const who = ctx.channel ? ctx.channel.replace(/^@/, '').toUpperCase() : undefined;
  // A scream / scare sting with nothing quotable: tease the payoff (only say JUMPSCARE on an actual scare)
  if (/startle \+\d+/.test(reasonsJoined)) {
    const isScare = /\bscare\b/.test(reasonsJoined);
    const opts = isScare
      ? [gameName ? `${gameName} JUMPSCARE` : 'JUMPSCARE', "DIDN'T SEE THAT COMING", 'WAIT FOR IT...']
      : [who && who.length <= 14 ? `${who} DIDN'T SEE THAT COMING` : "DIDN'T SEE THAT COMING", 'WAIT FOR IT...', "DIDN'T SEE THAT COMING"];
    return stablePick(opts, seed);
  }

  if (isAction && !isLoud && !isLaughHype && !isFastChat) return gameName;

  if (gameName && isAction) {
    return stablePick([`${gameName}: IT ESCALATED FAST`, `WAIT FOR THE CHAOS (${gameName})`, `${gameName} GOT OUT OF HAND`], seed);
  }
  if (!gameName && isAction) return stablePick(['IT ESCALATED FAST', 'WAIT FOR THE CHAOS', 'THIS GOT OUT OF HAND'], seed);

  if (gameName) {
    if (isLaughHype) {
      return stablePick([`${gameName}: CHAT LOST IT`, who && who.length <= 14 ? `${who} HAD CHAT CRYING (${gameName})` : `${gameName} PURE CHAOS`, `WAIT FOR THIS ${gameName} MOMENT`], seed);
    }
    if (isLoud) {
      return stablePick([who && who.length <= 14 ? `${who} LOST IT IN ${gameName}` : `${gameName} INSANE REACTION`, `WAIT FOR IT... (${gameName})`, `${gameName} GOES CRAZY`], seed);
    }
    if (isFastChat) {
      return stablePick([`NO WAY IN ${gameName}`, `${gameName}: WATCH THE END`, `${gameName} WILD MOMENT`], seed);
    }
    // Plain call with only (game, streamTitle) — still punchy & concise
    if (!ctx.reasons?.length && !ctx.viewerTitle && !ctx.spokenText) return gameName;
    return stablePick([who && who.length <= 14 ? `${who} IN ${gameName}` : `${gameName} INSANE MOMENT`, `${gameName}: WAIT FOR IT`, `WILD ${gameName} CLIP`], seed);
  }

  if (isLaughHype) return stablePick([who && who.length <= 14 ? `${who} HAD CHAT CRYING` : 'CHAT LOST IT', 'WAIT FOR THE REACTION', 'THIS HAD CHAT CRYING'], seed);
  if (isLoud) return stablePick([who && who.length <= 14 ? `${who} ACTUALLY LOST IT` : 'HE ACTUALLY LOST IT', 'WAIT FOR THE END', 'THE REACTION IS WILD'], seed);
  if (isFastChat) return stablePick(['NO WAY THIS HAPPENED', 'WATCH UNTIL THE END', 'CHAT WENT CRAZY'], seed);

  // Fallback for Just Chatting / IRL / local files with no signals
  if (ctx.channel) return stablePick(['WAIT FOR THE END', 'NO WAY THIS HAPPENED', 'WATCH THIS MOMENT'], seed);
  return undefined;
}

function srtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
}

export function buildSrt(lines: CaptionLine[]): string {
  return lines
    .map((l, i) => `${i + 1}\n${srtTime(l.start)} --> ${srtTime(l.end)}\n${maskSlurs(l.words.map((w) => w.w).join(' '))}\n`)
    .join('\n');
}

/**
 * Moves clip edges so no word is cut in half. `words` are relative to `from` of the transcribed
 * window; returns new [start, end] in the same relative time base.
 */
export function snapToWords(words: Word[], start: number, end: number): [number, number] {
  let s = start;
  let e = end;
  const atStart = words.find((w) => w.s < s && w.e > s);
  // may go negative (into the pre-roll); the caller clamps to what was actually downloaded
  if (atStart && s - atStart.s < 1.5) s = atStart.s - 0.15;
  const atEnd = words.find((w) => w.s < e && w.e > e);
  if (atEnd && atEnd.e - e < 2) e = atEnd.e + 0.25;
  return [s, e];
}

function parseTimestamp(ts: string): number {
  const parts = ts.trim().replace(',', '.').split(':');
  if (parts.length === 3) return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  if (parts.length === 2) return Number(parts[0]) * 60 + Number(parts[1]);
  return NaN;
}

/**
 * Deterministic WebVTT / SRT parser → word-level timestamps (no AI/Whisper needed).
 * Supports YouTube's inline `<00:00:01.234><c>` word tags and falls back to even word distribution per cue.
 */
export function parseSubtitles(content: string): Word[] {
  const blocks = content.replace(/\r\n/g, '\n').replace(/^\uFEFF/, '').split(/\n{2,}/);
  const words: Word[] = [];
  const timeRe = /(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})/;
  const inlineTagRe = /<(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})>/g;

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const timeIdx = lines.findIndex((l) => timeRe.test(l));
    if (timeIdx < 0) continue;
    const m = lines[timeIdx].match(timeRe);
    if (!m) continue;
    const cueStart = parseTimestamp(m[1]);
    const cueEnd = parseTimestamp(m[2]);
    if (!Number.isFinite(cueStart) || !Number.isFinite(cueEnd) || cueEnd <= cueStart) continue;

    const rawText = lines.slice(timeIdx + 1).join(' ');
    if (!rawText.trim()) continue;

    if (inlineTagRe.test(rawText)) {
      inlineTagRe.lastIndex = 0;
      const segments: Array<{ t: number; text: string }> = [];
      let lastIdx = 0;
      let curTime = cueStart;
      let match: RegExpExecArray | null;
      while ((match = inlineTagRe.exec(rawText)) !== null) {
        const piece = rawText.slice(lastIdx, match.index).replace(/<[^>]+>/g, '').trim();
        if (piece) segments.push({ t: curTime, text: piece });
        const nextT = parseTimestamp(match[1]);
        curTime = Number.isFinite(nextT) ? nextT : curTime;
        lastIdx = inlineTagRe.lastIndex;
      }
      const tail = rawText.slice(lastIdx).replace(/<[^>]+>/g, '').trim();
      if (tail) segments.push({ t: curTime, text: tail });

      for (let i = 0; i < segments.length; i++) {
        const segStart = segments[i].t;
        const segEnd = i + 1 < segments.length ? Math.max(segStart + 0.05, segments[i + 1].t) : cueEnd;
        const tokens = segments[i].text.split(/\s+/).filter(Boolean);
        const step = (segEnd - segStart) / Math.max(1, tokens.length);
        tokens.forEach((tok, j) => {
          words.push({ s: Number((segStart + j * step).toFixed(2)), e: Number((segStart + (j + 1) * step).toFixed(2)), w: tok });
        });
      }
    } else {
      const clean = rawText.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
      const tokens = clean.split(/\s+/).filter(Boolean);
      if (!tokens.length) continue;
      // Avoid duplicating rolling VTT lines that repeat the exact previous cue tail
      const step = (cueEnd - cueStart) / tokens.length;
      tokens.forEach((tok, j) => {
        const s = Number((cueStart + j * step).toFixed(2));
        const e = Number((cueStart + (j + 1) * step).toFixed(2));
        const prev = words[words.length - 1];
        if (prev && prev.w === tok && Math.abs(prev.s - s) < 0.15) return;
        words.push({ s, e, w: tok });
      });
    }
  }
  return words;
}

// ── YouTube Shorts title ────────────────────────────────────────────────────────────────────────────
// [Streamer] + what happened + [In Game]! + 2 emojis. Title Case, no hashtags (those go in the description).

const REACTION_EMOJI: Record<string, string> = { laugh: '😭💀', shock: '😱💀', scare: '😱👀', yell: '😭🔥', fail: '😭🙏' };
const SMALL_WORD = /^(a|an|the|and|or|but|nor|of|in|on|at|to|for|by|vs\.?|as|via)$/i;
const ACRONYM = /^(gta|npc|npcs|fbi|cia|cs2|nba|nfl|fps|rp|ai|ok|lmao|omg|wtf|irl|pc|ps5|usa|uk)$/i;

/** "you f*cked your son" → "You F*cked Your Son" (small words lower unless first, acronyms upper) */
export function titleCase(text: string): string {
  return text
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w, i) => {
      const core = w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');
      if (ACRONYM.test(core)) return w.replace(core, core.toUpperCase());
      if (i > 0 && SMALL_WORD.test(core)) return w;
      return w.replace(/[a-z]/, (c) => c.toUpperCase());
    })
    .join(' ');
}

/** Short recognizable game name for a title ("Grand Theft Auto VI" → "GTA 6"); undefined for Just Chatting etc. */
export function titleGame(game: string, streamTitle = ''): string | undefined {
  const g = game.trim();
  const hay = !g || NON_GAME.test(g) ? streamTitle : g;
  for (const [re, name] of GAME_ALIASES) if (re.test(hay)) return name.split(' ').map((w) => (/^(GTA|CS2|NBA|2K)$/.test(w) ? w : titleCase(w))).join(' ');
  if (g && !NON_GAME.test(g) && g.length <= 24) return titleCase(g);
  return undefined;
}

/**
 * "Agent00: "You F*cked Your Son" In GTA 6! 😭💀" from the clip's best spoken line (bestSpokenHeader).
 * Without a quotable line: "Agent00 Could Not Believe This In GTA 6! 😱💀".
 */
/**
 * Fit a quote into a Shorts title (≤42 chars so the whole title shows in the feed). Trims from the FRONT first, since
 * the punchline is usually at the end ("Delivering, where's your f*cking Sahara uniform" → "Where's Your F*cking
 * Sahara Uniform"), and only cuts the end at a clause break. Returns '' when no clean version fits.
 */
export function fitQuote(quote: string, max = 42): string {
  const words = quote.split(/\s+/).filter(Boolean);
  if (words.join(' ').length <= max) {
    // ends mid-thought ("Oh my god, it's"): trim back to where the thought ended
    while (words.length > 2 && !/,$/.test(words[words.length - 1]) && DANGLING_END.test(words[words.length - 1].replace(/[.!?]+$/, ''))) words.pop();
    const t = tidyQuote(words.join(' '));
    return isBrokenQuote(t) ? '' : t;
  }
  for (let drop = 1; drop <= 3 && words.length - drop >= 3; drop++) {
    const t = tidyQuote(words.slice(drop).join(' '));
    if (t.length <= max && !isBrokenQuote(t)) return t.charAt(0).toUpperCase() + t.slice(1);
  }
  // end at a clause break ("Holy sh*t, Jixie saved your life, …" → "Holy sh*t, Jixie saved your life")
  for (let end = words.length - 1; end >= 3; end--) {
    if (!/,$/.test(words[end - 1])) continue;
    const t = tidyQuote(words.slice(0, end).join(' '));
    // the speaker paused on a comma, so the clause is complete even if it ends on "well" / "it" ("…broke as well,")
    if (t.length <= max && t.split(/\s+/).length >= 3 && !DANGLING_START.test(t)) return t;
  }
  return '';
}

export function shortsTitle(o: { streamer: string; words: Word[]; peakSec?: number; game?: string; streamTitle?: string; reaction?: string }): string {
  const emoji = REACTION_EMOJI[o.reaction ?? ''] ?? '😭💀';
  // a bare login ("agent00") reads better capitalized; display names ("KaiCenat") stay as they are
  const streamer = /^[a-z0-9_]+$/.test(o.streamer) ? o.streamer.charAt(0).toUpperCase() + o.streamer.slice(1) : o.streamer;
  const game = titleGame(o.game ?? '', o.streamTitle);
  const hook = bestSpokenHeader(o.words, o.peakSec);
  const clean = (t: string) => tidyQuote(maskSlurs(censorSwears(t)).replace(/[!?.,…\s]+$/, '').replace(/^["']|["']$/g, '').trim());
  let quote = hook ? fitQuote(clean(hook.text)) : '';
  // No hype / event line: a short, complete sentence from the clip still beats a generic template. Only lines that
  // pass the same checks as a hook (the old "first sentence, cut at 42 characters" fallback wrote titles like
  // "Money to Get the Good Ending I Also Have").
  if (!quote) {
    // (fitQuote already trimmed each line to a complete thought or returned '')
    const lines = tidyWhisperText(o.words.map((w) => w.w).join(' '))
      .split(/(?<=[.!?])\s+/)
      .map((x) => fitQuote(clean(x.replace(FILLER_START, ''))))
      .filter((x) => {
        const toks = x.split(/\s+/).filter((t) => /[a-z0-9]/i.test(t));
        return toks.length >= 2 && toks.length <= 8 && !DANGLING_START.test(x) && !LAUGH_RE.test(x) && !SLUR_RE.test(x) &&
          !/\b([a-z']{2,})\s+\1\b/i.test(x) && new Set(toks.map((t) => t.toLowerCase())).size >= toks.length * 0.7;
      });
    // a real sentence first; a bare exclamation ("Oh My God") only as a last resort, still better than the template
    quote = lines.find((x) => !BARE_EXCLAMATION_RE.test(x) && x.split(/\s+/).length >= 3) ?? lines.find((x) => BARE_EXCLAMATION_RE.test(x)) ?? '';
  }
  const inGame = game && !quote.toLowerCase().includes(game.toLowerCase()) ? ` In ${game}` : '';
  if (!quote) {
    const what = o.reaction === 'laugh' ? 'Could Not Stop Laughing' : o.reaction === 'scare' ? 'Got Jumpscared' : 'Could Not Believe This';
    return `${streamer} ${what}${inGame}! ${emoji}`;
  }
  return `${streamer}: "${titleCase(quote)}"${inGame}! ${emoji}`;
}
