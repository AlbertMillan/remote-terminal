import { readFileSync } from 'fs';
import { describe, it, expect } from 'vitest';
import xterm from '@xterm/headless';
import { bare, findWord, insertAfterWord, isBracketed, KeyHold, readPrompt, wordSpots, type PromptBox, type PromptIo, type Screen } from '../src/client/prompt-box.js';

/**
 * The prompt box rules against screens recorded from Claude Code 2.1.353 (serialised with
 * xterm's addon, then the cursor where it really was: the addon loses a column after a wide
 * character), then the insert loop against a small editor that draws its box the same way.
 */

type Terminal = InstanceType<typeof xterm.Terminal>;
const SCREENS = JSON.parse(readFileSync(new URL('./fixtures/prompt-box/screens.json', import.meta.url), 'utf8')) as Record<
  string,
  { cols: number; rows: number; data: string }
>;

async function screenOf(name: string): Promise<Screen> {
  const { cols, rows, data } = SCREENS[name];
  const term = new xterm.Terminal({ cols, rows, allowProposedApi: true });
  await new Promise<void>((done) => term.write(data, done));
  return term as unknown as Screen;
}

async function boxOf(name: string): Promise<PromptBox> {
  const read = readPrompt(await screenOf(name));
  if (!read.ok) throw new Error(`${name}: ${read.why}`);
  return read.box;
}

describe('reading the prompt box', () => {
  const LONG =
    'please go through the settings page and the session list and make sure that the drawer opens smooth on every screen size we support, including the small phones, and that nothing jumps';
  const THIRTY = [...Array.from({ length: 14 }, (_, i) => `line number ${i + 1}`), 'this part should be smooth ok', ...Array.from({ length: 15 }, (_, i) => `later line ${i + 1}`)].join('\n');

  it.each([
    ['normal 120: word at the end', 'make the menu open smooth'],
    ['normal 120: word in the middle', 'make it smooth when the menu opens'],
    ['normal 120: cursor at the start', 'make it smooth when the menu opens'],
    ['normal 120: wrapped', LONG],
    ['normal 46: wrapped', LONG],
    ['normal 120: several lines', 'first fix the list\nthen the header\n\nthen make the card smooth please\nand run the tests'],
    ['normal 120: 30 lines', THIRTY],
    ['normal 46: 30 lines', THIRTY],
    ['normal 120: accents and emoji', 'haz el menú 🎉 más smooth, señor, por favor'],
    ['normal 120: two emoji', '🎉 🚀 ship it smooth now\nand ✅ done'],
    ['normal 120: wide characters', 'メニュー を smooth にして ください'],
    ['normal 120: punctuation', 'smooth, please: "smooth"!'],
    ['full-screen 120: word in the middle', 'make it smooth when the menu opens'],
    ['normal 120: working', 'make it smooth when the menu opens'],
  ])('%s', async (name, text) => {
    const box = await boxOf(name);
    expect(box.text).toBe(text);
    expect(findWord(box, 'smooth')).not.toBeNull();
  });

  it('puts the end of the text where Claude Code has its cursor, wide characters included', async () => {
    // Each was recorded with the cursor left after the last character typed. Not the emoji
    // ones: there the column depends on whether the cursor has been moved (insertAfterWord).
    for (const name of Object.keys(SCREENS)) {
      const read = readPrompt(await screenOf(name));
      if (read.ok && !/cursor at the start|emoji/.test(name)) expect({ name, ...read.box.end }).toEqual({ name, ...read.box.cursor });
    }
  });

  it.each([
    ['normal 120: placeholder', /Type a prompt/],
    ['normal 120: slash menu', /a command/],
    ['normal 120: shell mode', /shell command/],
    ['normal 120: model picker', /No prompt/],
    ['normal 120: history search', /No prompt/],
    ['normal 120: pasted text', /pasted text/],
    ['full-screen 120: pasted text', /pasted text/],
    ['full-screen 120: 30 lines', /longer than its box/],
    ['normal 120: permission question', /No prompt/],
    ['normal 120: agent question', /No prompt/],
  ])('does nothing on %s', async (name, why) => {
    const read = readPrompt(await screenOf(name));
    expect(read).toMatchObject({ ok: false, why: expect.stringMatching(why) });
  });

  it('finds whole words only, each occurrence, any case, and across a wrap', async () => {
    const twice = await boxOf('normal 120: same word twice');
    expect(wordSpots(twice, 'Smooth')).toHaveLength(2);
    expect(wordSpots(twice, 'smoot')).toHaveLength(0);
    const wrapped = await boxOf('normal 46: wrapped');
    expect(wordSpots(wrapped, 'page and the session')).toHaveLength(1);
  });
});

// --- The insert --------------------------------------------------------------

/**
 * Claude Code's prompt, as far as the insert can see it: arrow keys, letters and bracketed
 * paste, drawn after `lag` ms into a real (headless) xterm, wrapped at the same width.
 */
class Editor {
  readonly term: Terminal;
  chars: string[];
  at: number;
  clock = 0;
  private crossed = false;
  private due: { at: number; data: string }[] = [];
  /** Keys as they arrived, for the order of held ones. */
  log: string[] = [];

  constructor(text: string, private readonly opts: { cols?: number; lag?: number; at?: number; deaf?: boolean } = {}) {
    this.term = new xterm.Terminal({ cols: opts.cols ?? 60, rows: 24, allowProposedApi: true });
    this.chars = [...text];
    this.at = opts.at ?? this.chars.length;
  }

  get text(): string {
    return this.chars.join('');
  }

  type(data: string): void {
    this.log.push(data);
    this.due.push({ at: this.clock + (this.opts.lag ?? 10), data });
  }

  private apply(data: string): void {
    // eslint-disable-next-line no-control-regex
    for (const key of data.match(/\x1b\[200~[\s\S]*?\x1b\[201~|\x1b\[[CD]|[\s\S]/gu) ?? []) {
      if (key === '\x1b[D') this.at = Math.max(0, this.at - (this.opts.deaf ? 0 : 1));
      else if (key === '\x1b[C') {
        if (/\p{Emoji_Presentation}/u.test(this.chars[this.at] ?? '')) this.crossed = true;
        this.at = Math.min(this.chars.length, this.at + (this.opts.deaf ? 0 : 1));
      }
      else {
        // eslint-disable-next-line no-control-regex
        const typed = [...key.replace(/\x1b\[20[01]~/g, '')];
        this.crossed = false;
        this.chars.splice(this.at, 0, ...typed);
        this.at += typed.length;
      }
    }
  }

  async draw(): Promise<void> {
    const cols = this.opts.cols ?? 60;
    const width = cols - 4;
    const rows: string[][] = [[]];
    let cursor = { x: 2, y: 0 };
    // Measured on 2.1.353: an emoji's second column shows only once the cursor went right across it.
    const emoji = this.crossed ? 2 : 1;
    const columns = (row: string[]) => row.reduce((n, c) => n + (/\p{Emoji_Presentation}/u.test(c) ? emoji : /[\u3000-\u9fff]/.test(c) ? 2 : 1), 0);
    const words = this.text.split(/(?<=\n)|(?<= )/);
    let i = 0;
    for (const word of words) {
      const row = rows[rows.length - 1];
      if (columns(row) + [...word.trimEnd()].length > width && row.length) rows.push([]);
      for (const ch of word) {
        if (i === this.at) cursor = { x: 2 + columns(rows[rows.length - 1]), y: rows.length - 1 };
        i++;
        if (ch === '\n') rows.push([]);
        else rows[rows.length - 1].push(ch);
      }
    }
    if (this.at === i) cursor = { x: 2 + columns(rows[rows.length - 1]), y: rows.length - 1 };
    const rule = '─'.repeat(cols);
    const body = rows.map((r, n) => (n ? '  ' : '❯ ') + r.join('')).join('\r\n');
    const screen = `\x1b[2J\x1b[H● Done.\r\n\r\n${rule}\r\n${body}\r\n${rule}\r\n  ⏵⏵ accept edits on\x1b[${cursor.y + 4};${cursor.x + 1}H`;
    await new Promise<void>((done) => this.term.write(screen, done));
  }

  io(onWait?: () => void): PromptIo {
    return {
      screen: () => this.term as unknown as Screen,
      send: (data) => this.type(data),
      paste: (text) => this.type(`\x1b[200~${text}\x1b[201~`),
      now: () => this.clock,
      wait: async (ms) => {
        this.clock += ms;
        onWait?.();
        const ready = this.due.filter((d) => d.at <= this.clock);
        this.due = this.due.filter((d) => d.at > this.clock);
        for (const { data } of ready) this.apply(data);
        if (ready.length) await this.draw();
      },
    };
  }
}

const ADD = ' (ease-out, 400 ms)';

async function insertInto(text: string, opts: ConstructorParameters<typeof Editor>[1] = {}, word: string | null = 'smooth') {
  const editor = new Editor(text, opts);
  await editor.draw();
  const io = editor.io();
  const result = await insertAfterWord(io, { word, readText: text, addition: ADD });
  for (let i = 0; i < 30; i++) await io.wait(25); // keys still on their way
  return { editor, result };
}

describe('inserting after the word', () => {
  const WRAPPED = 'go through the settings page and the session list and make sure that the drawer opens smooth on every screen size we support';
  it.each([
    ['at the end', 'make the menu open smooth'],
    ['in the middle', 'make it smooth when the menu opens'],
    ['at the start', 'smooth is what the menu should be'],
    ['in a wrapped prompt', WRAPPED],
    ['in the third line', 'first fix the list\nthen the header\nthen make the card smooth please\nand run the tests'],
    ['after a blank line', 'fix the list\n\nmake the card smooth now'],
    ['after accents, with an emoji on another line', 'ship it 🎉\nhaz el menú más smooth, señor'],
    ['before an emoji', 'make it smooth 🎉 now'],
    ['after wide characters', 'メニュー を smooth にして'],
    ['before punctuation', 'make it "smooth"!'],
    ['deep in 20 lines', [...Array.from({ length: 10 }, (_, i) => `line ${i}`), 'this is smooth ok', ...Array.from({ length: 5 }, (_, i) => `later ${i}`)].join('\n')],
  ])('%s', async (_, text) => {
    const { editor, result } = await insertInto(text);
    expect(result).toEqual({ ok: true });
    expect(editor.text).toBe(text.replace('smooth', `smooth${ADD}`));
    // Where the user was typing: the end.
    expect(editor.at).toBe(editor.chars.length);
  });

  it('works from any cursor position and puts it back', async () => {
    const before = await insertInto('make it smooth when the menu opens', { at: 4 });
    expect(before.editor.text).toBe(`make it smooth${ADD} when the menu opens`);
    expect(before.editor.at).toBe(4);
    const after = await insertInto('make it smooth when the menu opens', { at: 20 });
    expect(after.editor.at).toBe(20 + ADD.length);
  });

  it('does nothing when an emoji comes before the word on its line: the cursor can’t be followed there', async () => {
    for (const text of ['más 🎉 smooth now', '✅ ship it smooth']) {
      const { editor, result } = await insertInto(text);
      expect(result).toMatchObject({ ok: false, why: expect.stringContaining('emoji') });
      expect(editor.text).toBe(text);
      expect(editor.at).toBe(editor.chars.length);
    }
  });

  it('keeps a space typed at the end of the prompt behind the cursor', async () => {
    const { editor } = await insertInto('make it smooth now ');
    expect(editor.at).toBe(editor.chars.length);
  });

  it('writes at the end without a word, and after a free occurrence when one has a term already', async () => {
    expect((await insertInto('make it nicer', {}, null)).editor.text).toBe(`make it nicer${ADD}`);
    const text = 'smooth (spring) menu, smooth list';
    expect((await insertInto(text)).editor.text).toBe(`${text.replace('smooth list', `smooth${ADD} list`)}`);
    const box = await new Promise<PromptBox>((done) => {
      const e = new Editor(text);
      void e.draw().then(() => { const r = readPrompt(e.term as unknown as Screen); if (r.ok) done(r.box); });
    });
    expect(wordSpots(box, 'smooth').map((s) => isBracketed(box, s))).toEqual([true, false]);
  });

  it('waits out a slow link rather than trusting a cursor on its way', async () => {
    const { editor, result } = await insertInto(WRAPPED, { lag: 400 });
    expect(result).toEqual({ ok: true });
    expect(editor.text).toBe(WRAPPED.replace('smooth', `smooth${ADD}`));
  });

  it('leaves a prompt that changed, lost its word or ignores the keys as it was', async () => {
    const editor = new Editor('make it smooth now please');
    await editor.draw();
    expect(await insertAfterWord(editor.io(), { word: 'smooth', readText: 'make it smooth', addition: ADD })).toMatchObject({ ok: false, why: expect.stringContaining('changed') });
    expect((await insertInto('make it smoother')).result.ok).toBe(false);
    const deaf = await insertInto('make it smooth now', { deaf: true });
    expect(deaf.result).toMatchObject({ ok: false, why: expect.stringContaining('never reached') });
    expect(deaf.editor.text).toBe('make it smooth now');
    expect(deaf.editor.log.join('')).not.toContain('ease-out');
  });

  it('holds keys typed meanwhile and sends them after it, in order, where the user was typing', async () => {
    const text = 'make it smooth when the menu opens';
    const editor = new Editor(text, { lag: 60 });
    await editor.draw();
    const hold = new KeyHold();
    hold.start();
    const typing = [' a', 'n', 'd', ' q', 'u', 'i', 'c', 'k'];
    const user = (data: string) => { if (!hold.take(data)) editor.type(data); };
    const io = editor.io(() => { const key = typing.shift(); if (key) user(key); });
    expect(await insertAfterWord(io, { word: 'smooth', readText: text, addition: ADD })).toEqual({ ok: true });
    hold.release((data) => editor.type(data));
    expect(hold.holding).toBe(false);
    for (let i = 0; i < 10; i++) await io.wait(25);
    expect(editor.text).toBe(`make it smooth${ADD} when the menu opens and quick`);
  });

  it('compares prompts without their spaces', () => {
    expect(bare('a b\n  c')).toBe('abc');
  });
});
