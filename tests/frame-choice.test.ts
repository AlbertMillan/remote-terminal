import { describe, it, expect } from 'vitest';
import { backgrounds, changeScore, CHANGED_SHARE, chooseFrames, type FrameRecord } from '../src/client/frame-choice.js';

/** Which pictures of a recording a bug report keeps (project/bug-reporter.md, Recording). */

/** Two pictures a second for `seconds`, with the change score of some and Mark on some (by index). */
function taken(seconds: number, changes: Record<number, number> = {}, marks: number[] = []): FrameRecord[] {
  return Array.from({ length: seconds * 2 + 1 }, (_, i) => ({ at: i / 2, change: changes[i] ?? 0, marked: marks.includes(i) }));
}
const kept = (...args: Parameters<typeof chooseFrames>) => chooseFrames(...args).map((f) => `${args[0][f.index].at} ${f.why}`);

describe('chooseFrames', () => {
  it('keeps the start and end, and fills the widest gaps of 3 s or more', () => {
    expect(kept(taken(2), [])).toEqual(['0 Start', '2 End']);
    expect(kept(taken(4), [])).toEqual(['0 Start', '2 Between', '4 End']);
    expect(kept(taken(60), [])).toHaveLength(8);
    expect(kept([], [])).toEqual([]);
    expect(kept(taken(0), [])).toEqual(['0 Start']);
  });

  it('ranks marks first, then start and end, clicks, changes and gaps', () => {
    const frames = taken(60, { 60: 1, 80: 1 }, [10, 11, 12]);
    expect(kept(frames, [20], 3)).toEqual(['5 Marked', '5.5 Marked', '6 Marked']);
    expect(kept(frames, [20], 5)).toEqual(['0 Start', '5 Marked', '5.5 Marked', '6 Marked', '60 End']);
    expect(kept(frames, [20], 6)).toContain('20.5 Click');
    expect(kept(frames, [20], 7)).toContain('30 Changed');
    expect(kept(frames, [20])).toContain('40 Changed');
    expect(kept(frames, [20])).toHaveLength(8);
    expect(kept(taken(60, {}, Array.from({ length: 20 }, (_, i) => i * 5)), [1, 2, 3])).toHaveLength(8);
  });

  it('skips a near-duplicate, unless it was marked or the view changed between', () => {
    // The second click is answered by the same picture, the third's is within a second of the end.
    expect(kept(taken(10), [4, 4.4, 9], 4)).toEqual(['0 Start', '4.5 Click', '7 Between', '10 End']);
    expect(kept(taken(10, {}, [1]), [], 3)).toContain('0.5 Marked');
    expect(kept(taken(10, { 1: 1 }), [], 3)).toEqual(['0 Start', '0.5 Changed', '10 End']);
  });

  it('takes a view that fades in over two pictures once, as it ends', () => {
    expect(kept(taken(6, { 4: 0.6, 5: 0.9 }), [], 3)).toEqual(['0 Start', '2.5 Changed', '6 End']);
    expect(kept(taken(6, { 4: 0.6, 5: 0.9 }), [1.6], 4)).toEqual(['0 Start', '2.5 Click', '4 Between', '6 End']);
  });

  it('gives streaming output no slot', () => {
    // What a streaming session scores, measured (frame-choice.ts).
    const streaming = Object.fromEntries(Array.from({ length: 121 }, (_, i) => [i, i % 3 ? 0.125 : 0.045]));
    expect(kept(taken(60, streaming), []).some((f) => f.endsWith('Changed'))).toBe(false);
    expect(0.125).toBeLessThan(CHANGED_SHARE / 2);
  });
});

describe('the change score', () => {
  /** 160 × 80 pixels of a background, with light "text" on the share of them `text` says. */
  function screen(background: number, text = 0, seed = 1): number[] {
    let n = seed;
    const random = () => (n = (n * 16807) % 2147483647) / 2147483647;
    return Array.from({ length: 160 * 80 }, () => {
      const v = random() < text ? 190 : background;
      return [v, v, v + 6, 255];
    }).flat();
  }
  const score = (a: number[], b: number[]) => changeScore(backgrounds(a, 160, 80), backgrounds(b, 160, 80));

  it('is nothing for other text on the same background, and all of it for another background', () => {
    expect(score(screen(26, 0.3, 1), screen(26, 0.3, 99))).toBe(0);
    expect(score(screen(26, 0.3), screen(26))).toBe(0);
    expect(score(screen(26, 0.3), screen(36, 0.3))).toBe(1);
  });

  it('is not fooled by the page getting shorter, as it does when sharing starts', () => {
    expect(changeScore(backgrounds(screen(26), 160, 80), backgrounds(screen(26), 160, 72))).toBe(0);
    expect(changeScore(backgrounds(screen(26), 160, 80), backgrounds(screen(60), 160, 72))).toBe(1);
    expect(changeScore([], [])).toBe(0);
  });
});
