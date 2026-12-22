// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import xterm from '@xterm/headless';
import type { Screen } from '../src/client/prompt-box.js';
import { isSayShortcut, SayPanel, termText } from '../src/client/say-panel.js';
import type { SaySuggestion } from '../src/shared/say-it-right.js';

/** The Alt+W panel: what each key does while it is open, and that it stays out of the way while it is not. */

const FIRST: SaySuggestion = {
  canDraw: true,
  word: 'smooth',
  options: [
    { term: 'Ease-out', id: null, means: 'Fast start, long soft landing', drawn: null, tune: { min: 100, max: 1000, start: 400, step: 50, unit: 'ms' } },
    { term: 'OKLab', id: null, means: 'Even blend', drawn: null, tune: null },
    { term: 'Spring', id: null, means: 'Overshoots, then settles', drawn: null, tune: null },
  ],
};
const SECOND: SaySuggestion = { canDraw: true, word: null, options: [{ term: 'Snap', id: null, means: 'No travel at all', drawn: null, tune: null }] };

let term: InstanceType<typeof xterm.Terminal>;
let sent: string[];
let session: string | null;
let asked: { offered?: string[]; notQuite?: string; sentence: string }[];
let answers: (() => Promise<Response>)[];
let panel: SayPanel;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const el = () => document.getElementById('say-panel') as HTMLElement;
const own = () => document.getElementById('say-own') as HTMLInputElement;
const status = () => el().querySelector('[role=status]')?.textContent ?? '';
const cards = () => [...el().querySelectorAll('.say-card b')].map((b) => b.textContent);
const selected = () => el().querySelector('.say-card[aria-pressed="true"] b')?.textContent ?? null;
const addition = () => el().querySelector('mark')?.textContent ?? null;
const key = (k: string, init: KeyboardEventInit = {}) => own().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
const type = (text: string) => { own().value = text; own().dispatchEvent(new Event('input', { bubbles: true })); };

/** Claude Code's box with `text` in it and the cursor at its end. */
async function draw(text: string, box = true): Promise<void> {
  const rule = '─'.repeat(60);
  await new Promise<void>((done) => term.write(`\x1b[2J\x1b[H${box ? rule : 'Yes or no?'}\r\n❯ ${text}\r\n${box ? rule : ''}\x1b[2;${text.length + 3}H`, done));
}

beforeEach(async () => {
  document.body.innerHTML = '<div id="terminal-container"></div><div id="say-panel" class="hidden"></div><button id="say-btn"></button>';
  term = new xterm.Terminal({ cols: 60, rows: 12, allowProposedApi: true });
  await draw('make it smooth');
  sent = [];
  asked = [];
  session = 's1';
  answers = [async () => json(FIRST), async () => json(SECOND)];
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    // The underline's own traffic (say-underline-dom.test.ts): off here.
    if (!/say\/(suggest|draw)$/.test(url)) return json({});
    asked.push(JSON.parse(String(init.body)));
    const reply = answers.shift();
    if (!reply) throw new Error('a request too many');
    return reply();
  }));
  panel = new SayPanel({
    sessionId: () => session,
    screen: () => term as unknown as Screen,
    grid: () => null,
    send: (data) => { sent.push(data); },
    paste: (text) => {
      // As xterm: the paste comes back as input, then the program draws it.
      if (!panel.takeInput(text)) sent.push(text);
      void draw(`make it smooth${text}`);
    },
    scrollToBottom: () => {},
    focusTerminal: () => {},
  });
  panel.attach();
});

afterEach(() => {
  vi.useRealTimers();
  panel.close();
  vi.unstubAllGlobals();
});

const opened = async () => {
  panel.toggle();
  await vi.waitFor(() => expect(cards()).toHaveLength(3));
};

describe('SayPanel', () => {
  it('opens at once saying it reads, then shows the terms with the first chosen', async () => {
    panel.toggle();
    expect(status()).toBe('Reading your prompt…');
    expect(document.activeElement).toBe(own());
    await vi.waitFor(() => expect(cards()).toEqual(['Ease-out', 'OKLab', 'Spring']));
    expect(asked).toEqual([{ sessionId: 's1', sentence: 'make it smooth' }]);
    expect(status()).toBe('Fast start, long soft landing');
    expect(el().querySelector('.say-preview u')?.textContent).toBe('smooth');
    expect(addition()).toBe(' (ease-out, 400 ms)');
  });

  it('chooses with ← →, tunes with ↑ ↓ inside the range, and keeps an acronym’s capitals', async () => {
    await opened();
    key('ArrowUp');
    expect(addition()).toBe(' (ease-out, 450 ms)');
    for (let i = 0; i < 30; i++) key('ArrowDown');
    expect(addition()).toBe(' (ease-out, 100 ms)');
    key('ArrowRight');
    expect([selected(), addition()]).toEqual(['OKLab', ' (OKLab)']);
    key('ArrowLeft');
    key('ArrowLeft');
    expect(selected()).toBe('Spring');
    expect(termText({ term: 'Motion blur', id: null, means: '', drawn: null, tune: { min: 0, max: 100, start: 40, step: 10, unit: '%' } }, 40)).toBe('motion blur, 40%');
  });

  it('writes the term on Enter, holding keys typed meanwhile until it is there', async () => {
    await opened();
    key('Enter');
    expect(el().classList.contains('hidden')).toBe(true);
    expect(panel.takeInput('a')).toBe(true);
    expect(panel.takeInput('b')).toBe(true);
    await vi.waitFor(() => expect(sent).toEqual([' (ease-out, 400 ms)', 'a', 'b']), { timeout: 3000 });
    expect(panel.takeInput('\r')).toBe(false);
  });

  it('leaves the prompt as it was on Esc, Alt+W, or a letter typed in the terminal', async () => {
    await opened();
    key('Escape');
    expect(el().classList.contains('hidden')).toBe(true);
    answers = [async () => json(FIRST)];
    await opened();
    key('w', { altKey: true });
    expect(el().classList.contains('hidden')).toBe(true);
    answers = [async () => json(FIRST)];
    await opened();
    expect(panel.takeInput('x')).toBe(false);
    expect(el().classList.contains('hidden')).toBe(true);
    expect(sent).toEqual([]);
  });

  it('lets the phone’s arrow keys work the panel, and every key through once it is closed', async () => {
    await opened();
    expect(panel.takeInput('\x1b[C')).toBe(true);
    expect(selected()).toBe('OKLab');
    // A focus report, replies to the program's queries and the mouse moving close nothing.
    for (const data of ['\x1b[I', '\x1b[12;40R', '\x1b[0n', '\x1b[?2004;1$y', '\x1b[<35;10;5M']) expect(panel.takeInput(data)).toBe(false);
    expect(panel.isOpen).toBe(true);
    expect(panel.takeInput('\x1b')).toBe(true);
    for (const data of ['\x1b[C', '\x1b', '\r', 'a']) expect(panel.takeInput(data)).toBe(false);
  });

  it('uses own words at once, and asks for one second set after a pause, never a third', async () => {
    await opened();
    // Faked only from here, so the pause after typing takes no real time.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    type('like it stops dead');
    expect([selected(), addition()]).toEqual([null, ' (like it stops dead)']);
    await vi.advanceTimersByTimeAsync(1099);
    expect(asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(cards()).toEqual(['Snap']));
    expect(asked[1]).toMatchObject({ offered: ['Ease-out', 'OKLab', 'Spring'], notQuite: 'like it stops dead' });
    expect(addition()).toBe(' (like it stops dead)');
    type('like it stops dead now');
    await vi.advanceTimersByTimeAsync(1300); // past the pause that would ask again
    expect(asked).toHaveLength(2);
  });

  it('fetches the opposite of the chosen term in one click', async () => {
    await opened();
    (el().querySelector('[data-say=opposite]') as HTMLElement).click();
    await vi.waitFor(() => expect(cards()).toEqual(['Snap']));
    expect(asked[1].notQuite).toBe('the opposite of ease-out');
    expect(el().querySelector('[data-say=opposite]')).toBeNull();
  });

  it('says nothing is vague and takes own words for the end of the prompt', async () => {
    answers = [async () => json({ canDraw: true, word: null, options: [] })];
    panel.toggle();
    await vi.waitFor(() => expect(status()).toContain('Nothing vague'));
    expect(addition()).toBeNull();
    type('gently');
    expect(addition()).toBe(' (gently)');
  });

  it('shows why Claude could not be asked and keeps own words working', async () => {
    answers = [async () => json({ error: 'Claude took too long to read it' }, 502)];
    panel.toggle();
    await vi.waitFor(() => expect(status()).toContain('took too long'));
    type('soft');
    expect(addition()).toBe(' (soft)');
  });

  it('escapes what Claude wrote', async () => {
    answers = [async () => json({ word: 'smooth', options: [{ term: '<img src=x>', id: null, means: '<b>x</b>', drawn: null, tune: null }] })];
    panel.toggle();
    await vi.waitFor(() => expect(cards()).toEqual(['<img src=x>']));
    expect(el().querySelector('img')).toBeNull();
  });

  it('does nothing but say why without a prompt box, and the next key closes that', async () => {
    await draw('Yes', false);
    panel.toggle();
    expect(status()).toContain('No prompt to read');
    expect(asked).toEqual([]);
    expect(panel.takeInput('\r')).toBe(false);
    expect(el().classList.contains('hidden')).toBe(true);
  });

  it('writes nothing when the prompt changed since it was read, and says so', async () => {
    await opened();
    await draw('make it smooth and quick');
    key('Enter');
    await vi.waitFor(() => expect(status()).toContain('changed'));
    expect(sent).toEqual([]);
  });

  it('drops keys held for a session that is no longer on screen', async () => {
    await opened();
    key('Enter');
    panel.takeInput('a');
    session = 's2';
    // Held until the insert gives up; the release, which drops 'a', is what ends the hold.
    await vi.waitFor(() => expect(panel.takeInput('b')).toBe(false));
    expect(sent).not.toContain('a');
  });

  const drawButtons = () => [...el().querySelectorAll<HTMLElement>('[data-say=draw]')];

  it('draws a missing picture on request, without choosing the card, and shows it only as an <img>', async () => {
    let finish = (_: Response) => {};
    answers = [async () => json(FIRST), () => new Promise((done) => { finish = done; })];
    await opened();
    expect(drawButtons()).toHaveLength(3);
    drawButtons()[1].click();
    expect(el().querySelector('.say-drawing')).not.toBeNull();
    expect(drawButtons()).toHaveLength(2);
    expect(selected()).toBe('Ease-out');
    expect(asked[1]).toMatchObject({ term: 'OKLab', means: 'Even blend', sentence: 'make it smooth' });
    finish(json({ drawn: 7 }));
    await vi.waitFor(() => expect(el().querySelector('img')?.getAttribute('src')).toBe('/api/say/pictures/oklab.svg?v=7'));
    expect(el().querySelector('.say-mark')).not.toBeNull();
    expect(drawButtons()[1].getAttribute('aria-label')).toBe('Draw it again: OKLab');
  });

  it('keeps the old picture until the new one arrives, and gives the button back with the reason on a failure', async () => {
    const drawn = { ...FIRST, options: FIRST.options.map((o) => ({ ...o, drawn: 3 })) };
    answers = [async () => json(drawn), async () => json({ error: 'it is empty' }, 502)];
    await opened();
    drawButtons()[0].click();
    expect(el().querySelectorAll('img')).toHaveLength(3);
    await vi.waitFor(() => expect(status()).toBe('“Ease-out” was not drawn: it is empty.'));
    expect(el().querySelectorAll('img')).toHaveLength(3);
    expect(drawButtons()).toHaveLength(3);
  });

  it('goes on drawing while the panel is closed and shows it on the next open', async () => {
    let finish = (_: Response) => {};
    answers = [async () => json(FIRST), () => new Promise((done) => { finish = done; }), async () => json(FIRST)];
    await opened();
    drawButtons()[1].click();
    key('Escape');
    await opened();
    expect(el().querySelector('.say-drawing')).not.toBeNull();
    finish(json({ drawn: 7 }));
    await vi.waitFor(() => expect(el().querySelector('img')).not.toBeNull());
  });

  it('offers no drawing with the setting off, and still shows saved pictures; a broken one gives the text back', async () => {
    answers = [async () => json({ ...FIRST, canDraw: false, options: FIRST.options.map((o) => ({ ...o, drawn: 3 })) })];
    await opened();
    expect(drawButtons()).toEqual([]);
    const images = el().querySelectorAll('img');
    expect(images).toHaveLength(3);
    images[0].dispatchEvent(new Event('error'));
    expect(el().querySelectorAll('img')).toHaveLength(2);
    expect(el().querySelector('.say-means')?.textContent).toBe('Fast start, long soft landing');
  });

  it('opens on Alt+W alone', () => {
    const press = (init: KeyboardEventInit) => isSayShortcut(new KeyboardEvent('keydown', { key: 'w', ...init }));
    expect(press({ altKey: true })).toBe(true);
    expect(press({ altKey: true, ctrlKey: true })).toBe(false); // AltGr
    expect(press({ ctrlKey: true })).toBe(false);
  });
});
