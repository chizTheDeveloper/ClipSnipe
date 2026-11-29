/**
 * Picks the vertical layout from where (and whether) a face shows up in the stream:
 *   small face in a fixed spot  → facecam overlay → "split" (cam on top, gameplay below)
 *   big face                    → just-chatting / IRL camera → "full" crop centred on the face
 *   no consistent face          → gameplay only → "full" centre crop
 */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Layout {
  mode: 'split' | 'full' | 'blur-bg';
  /** split: normalized region of the source to show in the top cam pane */
  cam?: Box;
  /** full: horizontal centre (0..1) of the 9:16 crop */
  focusX: number;
  source: 'detected' | 'manual' | 'default';
  note: string;
  /** split: height of the cam pane in the 1080×1920 output (default CAM_PANE.h = 652, ~34%; 960 = 50/50) */
  camPaneH?: number;
}

/** Output pane heights of a split layout. */
export function splitPanes(layout: Pick<Layout, 'camPaneH'>): { camH: number; gameH: number } {
  const camH = layout.camPaneH ?? CAM_PANE.h;
  return { camH, gameH: 1920 - camH };
}

/** Split layout with the cam taking `ratio` of the frame height (0.5 = big 50/50 facecam); other layouts unchanged. */
export function withSplitRatio(layout: Layout, ratio?: number): Layout {
  if (layout.mode !== 'split' || !ratio || !Number.isFinite(ratio)) return layout;
  return { ...layout, camPaneH: Math.round(clamp(1920 * ratio, 480, 1200) / 2) * 2 };
}

/** Caption centre line: on the seam between the panes for Shorts-style clips, otherwise low in the frame. */
export function captionYFor(layout: Layout, placement: 'auto' | 'seam' = 'auto'): number {
  if (placement === 'seam') return layout.mode === 'split' ? splitPanes(layout).camH : 960;
  return layout.mode === 'split' ? Math.max(1460, splitPanes(layout).camH + 200) : 1340;
}

export const CAM_PANE = { w: 1080, h: 652 };
export const GAME_PANE = { w: 1080, h: 1268 };

export const DEFAULT_FULL_CAM_GAMES = [
  'just chatting',
  'irl',
  'talk shows & podcasts',
  'asmr',
  'special events',
  'travel & outdoors',
  'food & drink',
  'music',
];

/** Deterministic check: is this stream category normally fullscreen camera (no split gameplay)? */
export function isFullCamGame(game: string, extraGames: string[] = []): boolean {
  const g = game.trim().toLowerCase();
  if (!g) return false;
  return [...DEFAULT_FULL_CAM_GAMES, ...extraGames.map((x) => x.trim().toLowerCase())].includes(g);
}

export function clamp(x: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, x));
}

/** Cam pane crop around a face of normalized size fw at (cx, cy), for a source with aspect srcAspect (w/h). */
export function camBoxAroundFace(cx: number, cy: number, fw: number, srcAspect: number): Box {
  const w = clamp(fw * 3.4, 0.14, 0.45);
  const paneAspect = CAM_PANE.w / CAM_PANE.h;
  const h = clamp((w * srcAspect) / paneAspect, 0.1, 1);
  return {
    x: clamp(cx - w / 2, 0, 1 - w),
    y: clamp(cy - h * 0.45, 0, 1 - h),
    w,
    h,
  };
}

export function decideLayout(frames: number[][][], srcAspect = 16 / 9): Layout {
  const usable = frames.filter((f) => f.length > 0);
  const all = frames.flatMap((f, i) => f.map(([x, y, w, h]) => ({ i, cx: x + w / 2, cy: y + h / 2, w, h })));
  if (frames.length === 0 || all.length === 0) {
    return { mode: 'full', focusX: 0.5, source: 'detected', note: 'no face found → gameplay centre crop' };
  }

  // cluster face centres; a real facecam stays in the same spot across frames
  type Cluster = { cx: number; cy: number; ws: number[]; frames: Set<number> };
  const clusters: Cluster[] = [];
  for (const f of all) {
    const c = clusters.find((k) => Math.hypot(k.cx - f.cx, k.cy - f.cy) < 0.07);
    if (c) {
      const n = c.ws.length;
      c.cx = (c.cx * n + f.cx) / (n + 1);
      c.cy = (c.cy * n + f.cy) / (n + 1);
      c.ws.push(f.w);
      c.frames.add(f.i);
    } else {
      clusters.push({ cx: f.cx, cy: f.cy, ws: [f.w], frames: new Set([f.i]) });
    }
  }
  clusters.sort((a, b) => b.frames.size - a.frames.size);
  const top = clusters[0];
  const needed = Math.max(2, Math.ceil(frames.length * 0.35));
  if (top.frames.size < needed) {
    return {
      mode: 'full',
      focusX: 0.5,
      source: 'detected',
      note: `face only in ${top.frames.size}/${frames.length} frames (${usable.length} with any face) → centre crop`,
    };
  }
  const fw = [...top.ws].sort((a, b) => a - b)[top.ws.length >> 1];
  if (fw > 0.16) {
    return { mode: 'full', focusX: top.cx, source: 'detected', note: `large face (${(fw * 100).toFixed(0)}% width) → full crop on face` };
  }
  return {
    mode: 'split',
    cam: camBoxAroundFace(top.cx, top.cy, fw, srcAspect),
    focusX: 0.5,
    source: 'detected',
    note: `facecam at (${(top.cx * 100).toFixed(0)}%, ${(top.cy * 100).toFixed(0)}%) in ${top.frames.size}/${frames.length} frames → split`,
  };
}
