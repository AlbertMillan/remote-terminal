// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import xterm from '@xterm/headless';
import type { Screen } from '../src/client/prompt-box.js';
import { SayPanel } from '../src/client/say-panel.js';
import { SERVER_SETTINGS_EVENT } from '../src/client/say-underline.js';

/** The dotted line under a vague word: when it asks, when it shows, and what becomes of it. */

const ANSWER = { canDraw: true, word: 'smooth', options: [{ term: 'Ease-out', id: null, means: 'Soft landing', tune: null, drawn: null }] };

let term: InstanceType<typeof xterm.Terminal>;
let session: string | null;
let on: boolean;
let asked: { underline?: string; sentence: string }[];
let events: { event: string; word: string; term: string | null }[];
let answer: () => Promise<unknown>;
let panel: SayPanel;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const lines = () => [...document.querySelectorAll<HTMLElement>('#say-underline i')];

async function draw(text: string): Promise<void> {
  const rule = '─'.repeat(60);
  const rows = text.split('\n');
  // xterm parses on a timer, which is a fake one here.
  const drawn = new Promise<void>((done) =>
    term.write(`\x1b[2J\x1b[H${rule}\r\n❯ ${rows.join('\r\n  ')}\r\n${rule}\x1b[${rows.length + 1};${rows[rows.length - 1].length + 3}H`, done)
  );
  await vi.advanceTimersByTimeAsync(1);
  await drawn;
}

/** What Claude Code shows after the person typed, and the pause after it. */
async function type(text: string, input = 'h'): Promise<void> {
  await draw(text);
  panel.takeInput(input);
  await vi.advanceTimersByTimeAsync(1100);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
  document.body.innerHTML = '<div id="terminal-container"></div><div id="say-underline"></div><div id="say-panel" class="hidden"></div>';
  Object.defineProperty(document.getElementById('say-underline'), 'offsetParent', { value: document.body });
  term = new xterm.Terminal({ cols: 60, rows: 12, allowProposedApi: true });
  session = 's1';
  on = true;
  asked = [];
  events = [];
  answer = async () => ANSWER;
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/settings')) return json({ underlineWords: on });
    const body = JSON.parse(String(init?.body));
    if (url.endsWith('/word')) {
      events.push(body);
      return json({ ok: true });
    }
    asked.push(body);
    return json(await answer());
  });
  panel = new SayPanel({
    sessionId: () => session,
    screen: () => term as unknown as Screen,
    grid: () => ({ rect: { left: 0, top: 0, width: 600 }, rowHeight: 20, colWidth: 10 }),
    send: () => {},
    paste: (text) => void draw(`make it smooth${text}`),
    scrollToBottom: () => {},
    focusTerminal: () => {},
  });
  panel.attach();
  await vi.advanceTimersByTimeAsync(0);
});

afterEach(() => {
  panel.leaveSession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the underline', () => {
  it('shows under the word once Haiku agrees, after a pause, and Alt+W then opens at once', async () => {
    await type('make it smooth');
    expect(asked).toMatchObject([{ underline: 'smooth', sentence: 'make it smooth' }]);
    expect(events).toMatchObject([{ event: 'shown', word: 'smooth' }]);
    expect(lines().map((l) => l.style.cssText)).toEqual([expect.stringMatching(/left: 100px; top: 37px; width: 60px/)]);

    panel.toggle();
    expect(document.querySelector('.say-card b')?.textContent).toBe('Ease-out');
    expect(asked).toHaveLength(1);
    expect(lines()).toEqual([]);
  });

  it('asks nothing before the pause, for ordinary words, or while the setting is off', async () => {
    await draw('make it smooth');
    panel.takeInput('h');
    await vi.advanceTimersByTimeAsync(700);
    panel.takeInput(' ');
    await vi.advanceTimersByTimeAsync(700);
    expect(asked).toEqual([]);
    await type('fix the login test');
    expect(asked).toEqual([]);
    on = false;
    window.dispatchEvent(new window.Event(SERVER_SETTINGS_EVENT));
    await vi.advanceTimersByTimeAsync(0);
    await type('make it smooth');
    expect(asked).toEqual([]);
  });

  it('shows nothing when Haiku disagrees, and does not ask about that word again', async () => {
    answer = async () => ({ ...ANSWER, word: null, options: [] });
    await type('make it smooth');
    await type('make it smooth now');
    expect(asked).toHaveLength(1);
    expect(lines()).toEqual([]);
    expect(events).toEqual([]);
  });

  it('leaves commands, pastes, bracketed words and words after an emoji alone', async () => {
    await type('/smooth it');
    await type('make it smooth (ease-out)');
    await type('🎉 make it smooth');
    await type('make it smooth', '\x1b[200~make it smooth\x1b[201~');
    await type('make it smooth now');
    expect(asked).toEqual([]);
    // Sent: the next prompt is typed again.
    panel.takeInput('\r');
    await type('make it smooth');
    expect(asked).toHaveLength(1);
  });

  it('counts a prompt sent with the underline as ignored, and a term put in as used', async () => {
    await type('make it smooth');
    expect(panel.takeInput('\r')).toBe(false);
    expect(events.map((e) => e.event)).toEqual(['shown', 'ignored']);
    expect(lines()).toEqual([]);

    events = [];
    session = 's2';
    await type('make it smooth');
    panel.toggle();
    document.getElementById('say-own')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.advanceTimersByTimeAsync(500);
    expect(events).toMatchObject([{ event: 'shown' }, { event: 'used', word: 'smooth', term: 'Ease-out' }]);
  });

  it('follows the word when the prompt moves, and goes when the word does', async () => {
    await type('make it smooth');
    await draw('first line\nmake it smooth');
    await vi.advanceTimersByTimeAsync(150);
    expect(lines()[0].style.top).toBe('57px');
    await draw('make it');
    await vi.advanceTimersByTimeAsync(150);
    expect(lines()).toEqual([]);
    panel.takeInput('\r');
    expect(events.map((e) => e.event)).toEqual(['shown']);
  });

  it('drops an answer for another session or a prompt typed on', async () => {
    let finish = (_: unknown) => {};
    answer = () => new Promise((done) => { finish = done; });
    await type('make it smooth');
    session = 's2';
    finish(ANSWER);
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toEqual([]);
    expect(events).toEqual([]);
  });
});
