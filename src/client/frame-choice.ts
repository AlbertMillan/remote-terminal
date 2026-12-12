/**
 * Which pictures of a recording a bug report keeps (project/bug-reporter.md): Claude can't
 * watch a video, so a minute of pictures becomes a few that each say why. Pure: the choice
 * reads times and change scores only, so it is tested without a browser.
 */

/** The most frames one recording keeps. */
export const MAX_FRAMES = 8;

export interface FrameRecord {
  /** Seconds since the recording started. */
  at: number;
  /** How much of the screen changed since the picture before: `changeScore()`, 0 for the first. */
  change: number;
  /** Taken as the user pressed Mark. */
  marked: boolean;
}

export type FrameReason = 'Marked' | 'Start' | 'End' | 'Click' | 'Changed' | 'Between';

export interface ChosenFrame {
  index: number;
  why: FrameReason;
}

/** Wide enough for a cell to hold a few characters, small enough to compare twice a second. */
export const COPY_WIDTH = 160;
const CELL = 8;
/** A cell's background is this far up its sorted values: below its text, above a stray dark pixel. */
const BACKGROUND_AT = 0.05;
/** A background moves by more than this on a change of view; the app's dark surfaces are 5 to 10 apart. */
const BACKGROUND_STEP = 3;

/**
 * The share of the screen whose background changed at which the view counts as another.
 *
 * Measured on real captures (Edge, 1336 × 724, 2 pictures a second, 25 s each):
 *   streaming   a session printing test results, with bursts      at most 0.045
 *   worst case  dense colour blocks and blank lines, full clears  at most 0.125
 *   a switch    the board, Settings, New session, Shortcuts       at least 0.795
 * The same runs scored by changed pixels can't be told apart: up to 0.323 for output
 * alone, and as little as 0.068 for leaving the board.
 */
export const CHANGED_SHARE = 0.4;

/** A near-duplicate is within this many seconds of a kept frame, on the same view. */
const NEAR_S = 1;
/** A click's frame is the first one this long after it, when the page has answered. */
const AFTER_CLICK_S = 0.2;
/** The narrowest gap that gets a frame in its middle. */
const MIN_GAP_S = 3;

/**
 * The background colour of each cell of a small copy (RGBA rows, `width` wide). Text is
 * light on dark here, so a low value of a cell is what is behind its text, whatever the
 * text says: output that streams changes the text, a new view changes the background.
 */
export function backgrounds(rgba: ArrayLike<number>, width: number, height: number): number[] {
  const out: number[] = [];
  const values: number[] = [];
  for (let y = 0; y + CELL <= height; y += CELL) {
    for (let x = 0; x + CELL <= width; x += CELL) {
      for (let channel = 0; channel < 3; channel++) {
        values.length = 0;
        for (let j = 0; j < CELL; j++) {
          for (let i = 0; i < CELL; i++) values.push(rgba[((y + j) * width + x + i) * 4 + channel]);
        }
        values.sort((a, b) => a - b);
        out.push(values[Math.floor(values.length * BACKGROUND_AT)]);
      }
    }
  }
  return out;
}

/**
 * The share of cells whose background changed between two copies. Over the rows both have:
 * the browser's own "sharing this tab" bar makes the page shorter just after a recording
 * starts, which is no change of view.
 */
export function changeScore(before: number[], after: number[]): number {
  const common = Math.min(before.length, after.length);
  const cells = common / 3;
  if (cells === 0) return 0;
  let changed = 0;
  for (let i = 0; i < common; i += 3) {
    if ([0, 1, 2].some((c) => Math.abs(before[i + c] - after[i + c]) > BACKGROUND_STEP)) changed++;
  }
  return changed / cells;
}

/**
 * At most `limit` frames, in the order they were taken, each with why: where Mark was
 * pressed, the first and last, after each click, where the view changed, then the middle
 * of the widest gaps. `clicks` are in seconds, as `at`.
 */
export function chooseFrames(frames: FrameRecord[], clicks: number[], limit = MAX_FRAMES): ChosenFrame[] {
  const kept = new Map<number, FrameReason>();
  const last = frames.length - 1;
  const changes = (i: number) => i > 0 && i <= last && frames[i].change >= CHANGED_SHARE;
  /** A dialog fading in changes two pictures in a row: the later one shows it whole. */
  const settled = (i: number) => {
    while (changes(i) && changes(i + 1)) i++;
    return i;
  };
  const sameView = (a: number, b: number) => {
    for (let i = Math.min(a, b) + 1; i <= Math.max(a, b); i++) if (changes(i)) return false;
    return true;
  };
  const near = (i: number) => [...kept.keys()].some((k) => Math.abs(frames[k].at - frames[i].at) <= NEAR_S && sameView(k, i));
  const keep = (i: number, why: FrameReason): boolean => {
    if (i < 0 || i > last || kept.size >= limit || kept.has(i)) return false;
    if (why !== 'Marked' && near(i)) return false;
    kept.set(i, why);
    return true;
  };

  frames.forEach((f, i) => f.marked && keep(i, 'Marked'));
  keep(0, 'Start');
  keep(last, 'End');
  for (const at of clicks) keep(settled(frames.findIndex((f) => f.at >= at + AFTER_CLICK_S)), 'Click');
  frames.forEach((_, i) => changes(i) && settled(i) === i && keep(i, 'Changed'));

  const tried = new Set<string>();
  while (kept.size < limit) {
    const at = [...kept.keys()].sort((a, b) => a - b);
    let widest: { from: number; to: number; gap: number } | null = null;
    for (let k = 1; k < at.length; k++) {
      const [from, to] = [at[k - 1], at[k]];
      const gap = frames[to].at - frames[from].at;
      if (gap >= MIN_GAP_S && gap > (widest?.gap ?? 0) && !tried.has(`${from}-${to}`)) widest = { from, to, gap };
    }
    if (!widest) break;
    const { from, to } = widest;
    tried.add(`${from}-${to}`);
    const middle = (frames[from].at + frames[to].at) / 2;
    let best = -1;
    for (let i = from + 1; i < to; i++) {
      if (best < 0 || Math.abs(frames[i].at - middle) < Math.abs(frames[best].at - middle)) best = i;
    }
    keep(best, 'Between');
  }
  return [...kept].map(([index, why]) => ({ index, why })).sort((a, b) => a.index - b.index);
}
