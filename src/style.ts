/**
 * Clip style presets. A preset is a layer of option defaults between ClipSnipe's built-in defaults and your
 * config: anything you set yourself (config defaults, channel, CLI flag) still wins.
 *
 * viral: the high-retention gaming Shorts format
 *   - 50/50 split: big facecam on top, gameplay below, so the reaction reads at a glance
 *   - 9–20s, tight: starts just before the moment, ends right after the reaction lands (loops well)
 *   - 1–2 word captions on the seam between the panes, swears masked ("F*CK"), "*SHOCKED*" cues in silent beats
 *   - clean frame: no header banner, hook box, progress bar or watermark (the context goes in the title)
 *   - titles: Streamer: "Quote" In GTA 6! 😭💀 (Title Case, two emojis, no hashtags)
 */
import type { PipelineOptions } from './pipeline.ts';

export type ClipStyle = 'standard' | 'viral';

export const STYLE_PRESETS: Record<ClipStyle, Partial<PipelineOptions>> = {
  standard: {},
  viral: {
    targetLen: 16,
    minLen: 9,
    maxLen: 20,
    hook: false,
    header: false,
    captionStyle: 'viral',
    splitRatio: 0.5,
    captionWords: 2,
    captionPlacement: 'seam',
    censor: true,
    reactionCues: true,
    titleFormat: 'shorts',
    tightTrim: true,
    effects: { progressBar: false, watermark: undefined, fade: false },
  },
};

export function isClipStyle(x: unknown): x is ClipStyle {
  return x === 'standard' || x === 'viral';
}

/** "*SHOCKED*" etc. for a reaction kind */
export function reactionCue(kind: string): string | undefined {
  return ({ laugh: '*LAUGHING*', shock: '*SHOCKED*', scare: '*SCREAMS*', yell: '*YELLING*' } as Record<string, string>)[kind];
}
