/**
 * Reading and writing Claude Code's prompt box on the terminal screen (project/say-it-right.md).
 *
 * Claude Code has no way to edit the prompt from outside, so this finds the box on screen,
 * moves the cursor with arrow keys and pastes. Every rule here depends on how Claude Code
 * draws that box (tested on 2.1.353) and an update can break it: keep them all in this file,
 * checked against recorded screens (tests/fixtures/prompt-box/screens.json). When anything is
 * unsure, do nothing and say why: a term in the wrong place is worse than none.
 */

// --- The screen, as much of xterm's API as is read here ---------------------

interface ScreenCell {
  getChars(): string;
  /** 2 for a wide character, 0 for the cell after one. */
  getWidth(): number;
  isDim(): number;
}

interface ScreenLine {
  getCell(x: number): ScreenCell | undefined;
  translateToString(trimRight?: boolean): string;
}

export interface Screen {
  cols: number;
  rows: number;
  buffer: {
    active: {
      /** The first row of the live screen; rows above it are scrollback. */
      baseY: number;
      /** The first row shown; above `baseY` while scrolled up. */
      viewportY?: number;
      cursorX: number;
      cursorY: number;
      getLine(y: number): ScreenLine | undefined;
    };
  };
}

/** A cursor position: column and row of the live screen. */
export interface Caret {
  x: number;
  y: number;
}

/** One character of the prompt, or the break between two rows (a wrap or a new line). */
interface Glyph {
  ch: string;
  /** Where the cursor stands just before it. */
  caret: Caret;
  /** Claude Code and xterm disagree on its width (see `afterEmoji`). */
  emoji?: boolean;
}

export interface PromptBox {
  /** The rows of the two rules around the prompt. */
  top: number;
  bottom: number;
  cursor: Caret;
  /** The prompt as typed, except that a wrap and a new line can't always be told apart. */
  text: string;
  glyphs: Glyph[];
  /** The cursor just after the last character. */
  end: Caret;
}

export type PromptRead = { ok: true; box: PromptBox } | { ok: false; why: string; /** There is a prompt box, with nothing typed in it. */ empty?: boolean };

// --- Reading -----------------------------------------------------------------

const RULE = /^─{10,}/;
/** Full-screen mode scrolls a long prompt inside the box: `─── ↑ 17 more ───`. */
const SCROLLED_RULE = /^─+ [↑↓] \d+ more/;
/** Claude Code's `❯ ` before the first row, two spaces before the others. */
const MARGIN = 2;

const NO_BOX = 'No prompt to read here. Close the open question or menu first.';

/** An emoji: two columns for Claude Code, one for xterm. */
function countedWide(cell: { ch: string; w: number }): boolean {
  return cell.w === 1 && /\p{Emoji_Presentation}|\uFE0F/u.test(cell.ch);
}

/** The prompt box on screen with a prompt in it, or why there is none to work with. */
export function readPrompt(screen: Screen): PromptRead {
  const { active } = screen.buffer;
  const line = (y: number) => active.getLine(active.baseY + y);
  const textOf = (y: number) => line(y)?.translateToString(true) ?? '';

  let bottom = screen.rows - 1;
  while (bottom >= 0 && !RULE.test(textOf(bottom))) {
    if (SCROLLED_RULE.test(textOf(bottom))) return { ok: false, why: 'This prompt is longer than its box. Say It Right can’t reach all of it.' };
    bottom--;
  }
  let top = bottom - 1;
  while (top >= 0 && !RULE.test(textOf(top))) {
    if (SCROLLED_RULE.test(textOf(top))) return { ok: false, why: 'This prompt is longer than its box. Say It Right can’t reach all of it.' };
    top--;
  }
  const cursor = { x: active.cursorX, y: active.cursorY };
  if (top < 0 || cursor.y <= top || cursor.y >= bottom) return { ok: false, why: NO_BOX };
  const first = textOf(top + 1);
  if (first.startsWith('!')) return { ok: false, why: 'This is a shell command, not a prompt.' };
  if (!first.startsWith('❯')) return { ok: false, why: NO_BOX };

  const glyphs: Glyph[] = [];
  let end: Caret = { x: MARGIN, y: top + 1 };
  let typed = false;
  let previousRow = '';
  for (let y = top + 1; y < bottom; y++) {
    const cells: { ch: string; x: number; w: number }[] = [];
    let used = 0;
    for (let x = MARGIN; x < screen.cols; x++) {
      const cell = line(y)?.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      const ch = cell.getChars() || ' ';
      cells.push({ ch, x, w: cell.getWidth() });
      if (ch === ' ') continue;
      used = cells.length;
      // Claude Code's own suggestion ("Try …") is dim; what the user typed is not.
      if (!cell.isDim()) typed = true;
    }
    cells.length = used;
    const row = cells.map((c) => c.ch).join('');
    if (y > top + 1) {
      // The wrap's space, or a new line: a wrapped row is one the next word did not fit on.
      const next = row.split(' ')[0];
      const wrapped = row !== '' && previousRow.length + 1 + next.length >= screen.cols - MARGIN - 2;
      glyphs.push({ ch: wrapped ? ' ' : '\n', caret: end });
    }
    let shift = 0;
    for (const cell of cells) {
      glyphs.push({ ch: cell.ch, caret: { x: cell.x + shift, y }, emoji: countedWide(cell) });
      if (countedWide(cell)) shift++;
    }
    const last = cells[cells.length - 1];
    end = { x: last ? last.x + last.w + shift : MARGIN, y };
    previousRow = row;
  }
  const text = glyphs.map((g) => g.ch).join('');
  if (!typed || !text.trim()) return { ok: false, why: 'Type a prompt first, then press Alt+W.', empty: true };
  if (text.startsWith('/')) return { ok: false, why: 'This is a command, not a prompt.' };
  if (/\[Pasted text #\d+/.test(text)) return { ok: false, why: 'The prompt holds pasted text that isn’t shown, so it can’t be read whole.' };
  return { ok: true, box: { top, bottom, cursor, text, glyphs, end } };
}

/** The text without its spaces: a redraw may wrap it elsewhere, which is not a change. */
export function bare(text: string): string {
  return text.replace(/\s+/g, '');
}

/** A word's place in the prompt, as glyph indexes: `to` is just after its last character. */
export interface WordSpot {
  from: number;
  to: number;
}

/** Every whole-word occurrence of `word`, any case, also across a wrap. */
export function wordSpots(box: PromptBox, word: string): WordSpot[] {
  const pattern = word.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  if (!pattern) return [];
  // From offsets in the text to glyphs: one glyph may be several code units.
  const glyphAt: number[] = [];
  box.glyphs.forEach((g, i) => { for (let k = 0; k < g.ch.length; k++) glyphAt.push(i); });
  const found = box.text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'giu'));
  return [...found].map((m) => ({ from: glyphAt[m.index], to: glyphAt[m.index + m[0].length - 1] + 1 }));
}

/** The occurrence to write after: the first with no bracket after it yet. */
export function findWord(box: PromptBox, word: string): WordSpot | null {
  const spots = wordSpots(box, word);
  return spots.find((s) => !isBracketed(box, s)) ?? spots[0] ?? null;
}

export function isBracketed(box: PromptBox, spot: WordSpot): boolean {
  return /^\s*\(/.test(box.glyphs.slice(spot.to, spot.to + 3).map((g) => g.ch).join(''));
}

/** Where the cursor stands before glyph `index`; after the last one, the end of the text. */
export function caretAt(box: PromptBox, index: number): Caret {
  return box.glyphs[index]?.caret ?? box.end;
}

/** The glyph the cursor stands before, as far as its column tells (see `afterEmoji`). */
function cursorIndex(box: PromptBox): number {
  let best = 0;
  for (let i = 0; i <= box.glyphs.length; i++) {
    const caret = caretAt(box, i);
    if (caret.y === box.cursor.y && caret.x <= box.cursor.x) best = i;
  }
  return best;
}

function rowStart(box: PromptBox, index: number): number {
  const { y } = caretAt(box, index);
  let start = index;
  while (start > 0 && caretAt(box, start - 1).y === y) start--;
  return start;
}

/**
 * True when an emoji stands before `index` on its row: where the cursor is can't be read there.
 * Claude Code counts an emoji as two columns and xterm as one, and whether the cursor shows the
 * extra one depends on how it got there (typed, gone left, gone right), so one column means two
 * places. Measured on 2.1.353: a fixed correction put terms one letter off.
 */
function afterEmoji(box: PromptBox, index: number): boolean {
  return box.glyphs.slice(rowStart(box, index), index).some((g) => g.emoji);
}

/** Whether a term could be written after `word`: it is there, with no emoji before it on its row. */
export function canWriteAfter(box: PromptBox, word: string): boolean {
  const spot = findWord(box, word);
  return spot !== null && !afterEmoji(box, spot.to);
}

// --- Writing -----------------------------------------------------------------

/** The terminal as the insert drives it. Times are injected so the tests need no real ones. */
export interface PromptIo {
  /** Null once the terminal is gone (another session was opened). */
  screen(): Screen | null;
  /** Keys straight to the program, past `KeyHold`. */
  send(data: string): void;
  /** As a user's paste: bracketed when the program asked for it. */
  paste(text: string): void;
  wait(ms: number): Promise<void>;
  now(): number;
}

export type InsertResult = { ok: true } | { ok: false; why: string };

const POLL_MS = 25;
/** The most rounds of arrow keys before giving up. */
const MAX_ROUNDS = 12;
/** No reaction to the arrow keys for this long: the next round reads again and decides. */
const MOVE_TIMEOUT_MS = 2000;
/** How long the cursor must rest before its place counts; longer on a slow link (see `settle`). */
const SETTLE_MS = 120;
const MAX_SETTLE_MS = 800;
/** While Claude works the box is redrawn often: a missing one gets this long to come back. */
const BOX_TIMEOUT_MS = 1000;
const PASTE_TIMEOUT_MS = 3000;

const CHANGED = 'The prompt changed since it was read, so nothing was added.';
const AFTER_EMOJI = 'An emoji comes before this on its line, where the cursor can’t be followed, so nothing was added.';
const same = (a: Caret, b: Caret) => a.x === b.x && a.y === b.y;

async function readAgain(io: PromptIo): Promise<PromptRead> {
  const until = io.now() + BOX_TIMEOUT_MS;
  for (;;) {
    const screen = io.screen();
    if (!screen) return { ok: false, why: 'The session on screen changed.' };
    const read = readPrompt(screen);
    if (read.ok || io.now() >= until) return read;
    await io.wait(POLL_MS);
  }
}

/**
 * Wait for the cursor to react to keys just sent, then to rest. Rest is at least as long as
 * the reaction took: on a slow link the rest of a batch arrives that much later, and a cursor
 * seen passing over the target is not there.
 */
async function settle(io: PromptIo, from: Caret): Promise<void> {
  const start = io.now();
  let last = from;
  let since = start;
  let reaction: number | null = null;
  for (;;) {
    await io.wait(POLL_MS);
    const now = io.now();
    const screen = io.screen();
    const read = screen && readPrompt(screen);
    if (read && read.ok && !same(read.box.cursor, last)) {
      reaction ??= now - start;
      last = read.box.cursor;
      since = now;
    }
    if (reaction === null ? now - start >= MOVE_TIMEOUT_MS : now - since >= Math.min(MAX_SETTLE_MS, Math.max(SETTLE_MS, reaction))) return;
  }
}

/**
 * Arrow keys until the cursor is before glyph `index`, reading the box again after each round.
 * `moved` is how many places right of the start it ended up: every arrow sent is counted.
 */
async function moveTo(io: PromptIo, text: string, index: number): Promise<{ ok: true; moved: number } | { ok: false; why: string }> {
  let moved = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const read = await readAgain(io);
    if (!read.ok) return read;
    const { box } = read;
    if (bare(box.text) !== text) return { ok: false, why: CHANGED };
    // A redraw may have wrapped it behind one since.
    if (afterEmoji(box, index)) return { ok: false, why: AFTER_EMOJI };
    const to = caretAt(box, index);
    if (same(box.cursor, to)) return { ok: true, moved };
    const back = box.cursor.y > to.y || (box.cursor.y === to.y && box.cursor.x > to.x);
    const steps = Math.max(1, Math.abs(cursorIndex(box) - index)) * (back ? -1 : 1);
    io.send(arrows(steps));
    moved += steps;
    await settle(io, box.cursor);
  }
  return { ok: false, why: 'The cursor never reached the word, so nothing was added.' };
}

/** That many places right, or left when negative. */
function arrows(steps: number): string {
  return (steps < 0 ? '\x1b[D' : '\x1b[C').repeat(Math.abs(steps));
}

/**
 * Write `addition` just after `word` (at the end of the prompt without one), then put the
 * cursor back where it was. `readText` is the prompt as the suggestion read it: a different
 * one now means nothing is written. The caller holds the user's keys meanwhile (`KeyHold`).
 */
export async function insertAfterWord(
  io: PromptIo,
  { word, readText, addition }: { word: string | null; readText: string; addition: string }
): Promise<InsertResult> {
  const read = await readAgain(io);
  if (!read.ok) return read;
  const text = bare(readText);
  if (bare(read.box.text) !== text) return { ok: false, why: CHANGED };
  const at = word === null ? read.box.glyphs.length : findWord(read.box, word)?.to;
  if (at === undefined) return { ok: false, why: `“${word}” is not on screen in one piece, so nothing was added.` };
  const arrived = await moveTo(io, text, at);
  if (!arrived.ok) return arrived;
  io.paste(addition);

  // One more of it than before. The redraw of a row with emoji can leave old characters in
  // between on screen that aren't in the prompt: there, more text than before has to do.
  const count = (t: string) => bare(t).split(bare(addition)).length;
  const emoji = read.box.glyphs.some((g) => g.emoji);
  const landed = (t: string) => count(t) > count(read.box.text) || (emoji && bare(t).length > text.length);
  const until = io.now() + PASTE_TIMEOUT_MS;
  for (;;) {
    await io.wait(POLL_MS);
    const screen = io.screen();
    const now = screen && readPrompt(screen);
    if (now && now.ok && landed(now.box.text)) break;
    if (io.now() >= until) return { ok: false, why: 'The term did not show up in the prompt. Check it before sending.' };
  }

  // Back to where the user was typing, or their next letters land in the middle. By count, not
  // by reading: the cursor is known to be just after the term.
  const back = arrived.moved <= 0 ? -arrived.moved : -arrived.moved - [...addition].length;
  if (back !== 0) io.send(arrows(back));
  return { ok: true };
}

/**
 * Keeps what the user types while an insert moves the cursor: sent straight through, those
 * letters would land inside the prompt. Released in order once the term is on screen.
 */
export class KeyHold {
  private held: string[] | null = null;

  get holding(): boolean {
    return this.held !== null;
  }

  start(): void {
    this.held ??= [];
  }

  /** True when the keys were kept; false when they are the caller's to send. */
  take(data: string): boolean {
    if (!this.held) return false;
    this.held.push(data);
    return true;
  }

  release(send: (data: string) => void): void {
    const held = this.held ?? [];
    this.held = null;
    for (const data of held) send(data);
  }
}
