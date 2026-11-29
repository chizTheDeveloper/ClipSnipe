/** How chat reacted right after a moment: shared by the live sniper (IRC) and VOD judging (chat replay). */

export interface ChatMsg {
  /** seconds on the same timeline as fromSec / toSec */
  sec: number;
  user: string;
  text: string;
}

export interface ChatReaction {
  /** unique chatters who laughed, were shocked, or asked for a clip */
  reactors: number;
  laughers: number;
  shocked: number;
  clipCalls: number;
  messages: number;
  /** reacting chatters/sec ÷ normal unique chatters/sec (1 = as many people as normally talk) */
  lift: number;
}

export const CHAT_LAUGH_RE =
  /\b(kekw|kekl|lul|lulw|omegalul|icant|lmao+|lmfao|lol+|ha(?:ha)+|xd+|dead|crying|im weak|bruhh*|pepelaugh|kek|aware)\b|😂|🤣|💀|😭/i;
export const CHAT_SHOCK_RE =
  /\b(wtf|no way|nah+|what+|omg|holy|monkas|monkaw|pog+|pogchamp|poggers|wow|bro|yo+|insane|crazy|wild|d:)\b|\?{3,}|!{3,}|😳|😱|🤯/i;

/**
 * Channel sub emotes and 7TV/BTTV variants carry the same roots: "tyler1LUL", "aztecKEKW", "pepeLaughing",
 * "krystaPog", "monkaGIGA". Big chats mostly react with these, which the word lists above never matched.
 */
export const EMOTE_LAUGH_RE = /^[a-z0-9_]*(?:lul|kek|laugh|lmao|haha|icant|xdd)[a-z0-9_]*$/i;
export const EMOTE_SHOCK_RE = /^[a-z0-9_]*(?:pog|monka|shock|scared|wtf|omg|wow)[a-z0-9_]*$/i;

export function isLaugh(text: string): boolean {
  return CHAT_LAUGH_RE.test(text) || text.split(/\s+/).some((t) => EMOTE_LAUGH_RE.test(t));
}
export function isShock(text: string): boolean {
  return CHAT_SHOCK_RE.test(text) || text.split(/\s+/).some((t) => EMOTE_SHOCK_RE.test(t));
}

/**
 * Different people laughing / shocked / asking for a clip in [fromSec, toSec], relative to how many different
 * people normally talk in the 2 minutes before. A few regulars spamming doesn't count as a crowd.
 */
export function chatReactionOf(msgs: ChatMsg[], fromSec: number, toSec: number): ChatReaction {
  const win = msgs.filter((m) => m.sec >= fromSec && m.sec <= toSec);
  const before = msgs.filter((m) => m.sec >= fromSec - 120 && m.sec < fromSec);
  const laughers = new Set<string>();
  const shocked = new Set<string>();
  const clippers = new Set<string>();
  for (const m of win) {
    if (isLaugh(m.text)) laughers.add(m.user);
    else if (isShock(m.text)) shocked.add(m.user);
    if (/\bclip(?:ped| it| that| this)\b/i.test(m.text)) clippers.add(m.user);
  }
  const reactors = new Set([...laughers, ...shocked, ...clippers]).size;
  const winSec = Math.max(5, toSec - fromSec);
  const beforeSec = Math.max(30, Math.min(120, before.length ? fromSec - Math.min(...before.map((m) => m.sec)) : 120));
  const baseRate = new Set(before.map((m) => m.user)).size / beforeSec;
  const headLift = reactors / winSec / Math.max(0.05, baseRate);
  // Big chats: thousands talk all the time, so even a third of them laughing is "fewer people than normally talk".
  // There the share of chatters reacting, vs. the share reacting before, says more. Needs a real crowd in the
  // window (≥ 20 chatters), so a handful of people on a small stream can't inflate it.
  const winUsers = new Set(win.map((m) => m.user)).size;
  const beforeUsers = new Set(before.map((m) => m.user));
  const beforeReactors = new Set(before.filter((m) => isLaugh(m.text) || isShock(m.text)).map((m) => m.user)).size;
  const shareLift = winUsers >= 20 && beforeUsers.size >= 20 ? reactors / winUsers / Math.max(0.05, beforeReactors / beforeUsers.size) : 0;
  const lift = Math.max(headLift, shareLift);
  return { reactors, laughers: laughers.size, shocked: shocked.size, clipCalls: clippers.size, messages: win.length, lift };
}
