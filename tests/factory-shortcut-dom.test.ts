// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import '../src/client/session-manager.js';
import { SHORTCUT_GROUPS } from '../src/client/shortcuts.js';
import type { FactoryBoard, FactoryBoardUnit } from '../src/shared/protocol.js';
import type { SessionInfo } from '../src/client/session-types.js';
import { FakeCapture } from './helpers/fake-capture.js';
import { trackBugReportWork } from './helpers/bug-report-work.js';

/**
 * Alt+F and the header's Factory button (project/factory-board-shortcut.md), through the
 * real page: index.html, the session manager and its terminal manager, over a fake socket
 * and a stand-in xterm that keeps its own focused textarea, as the real one does.
 */

const CWD = 'C:\\p\\alpha';

const session = (id: string): SessionInfo =>
  ({ id, name: `Session ${id}`, cwd: CWD, status: 'active', cols: 80, rows: 24, attachable: true, categoryId: null, sortOrder: 0, account: 'default' }) as SessionInfo;

const unit = (key: string, over: Partial<FactoryBoardUnit> = {}): FactoryBoardUnit =>
  ({
    key, projectCwd: CWD, projectName: 'alpha', unitId: key, isTrack: false, trackName: 'Inbox', title: `Unit ${key}`, featureIds: [key],
    column: 'running', status: 'in_progress', step: 'implement', needsYou: false, features: [], waitsFor: [], workflowSteps: [], tokens: 0,
    updatedAt: new Date().toISOString(), claim: null, lane: null, split: null, filed: null, park: null,
    detail: { parkReason: null, verdict: null, questions: [], hasSummary: false, worktreePath: 'C:\\wt\\x', branch: 'b', baseBranch: 'main', lastCommit: null },
    ...over,
  }) as unknown as FactoryBoardUnit;

const board = (needsYou: number, units: FactoryBoardUnit[] = []): FactoryBoard =>
  ({
    units, merges: [], backlog: [], counts: { running: 0, reviewing: 0, needsYou, merging: 0, done: 0 },
    dispatch: { started: true, paused: null, capped: {}, seats: 3, running: 0, pause: null }, seats: { used: 0, total: 3, waiting: [], holders: [] },
    limits: [], tokensToday: 0, tokensTodayByModel: [], since: new Date().toISOString(),
  }) as unknown as FactoryBoard;

let sent: { type: string; payload?: unknown }[] = [];
let socket: FakeSocket;
let current = board(0);
/** What filing a bug report answers. */
let reportAnswer: unknown = null;
let fits = 0;

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor() {
    socket = this;
  }
  send(raw: string) {
    sent.push(JSON.parse(raw));
  }
  close() {}
}

/** xterm's part: a textarea in the container, and the custom handler asked before a key is typed. */
class FakeTerminal {
  cols = 80;
  rows = 24;
  modes = { mouseTrackingMode: 'none' };
  buffer = { active: { baseY: 0, viewportY: 0 } };
  parser = { registerCsiHandler() {} };
  private textarea = document.createElement('textarea');
  private handler: (e: KeyboardEvent) => boolean = () => true;
  private data: (d: string) => void = () => {};
  open(el: HTMLElement) {
    this.textarea.className = 'xterm-helper-textarea';
    this.textarea.addEventListener('keydown', (e) => {
      if (this.handler(e) !== false) this.data(e.key);
    });
    el.appendChild(this.textarea);
  }
  attachCustomKeyEventHandler(h: (e: KeyboardEvent) => boolean) {
    this.handler = h;
  }
  onData(cb: (d: string) => void) {
    this.data = cb;
  }
  focus() {
    this.textarea.focus();
  }
  write(_: string, done?: () => void) {
    done?.();
  }
  writeln() {}
  resize() {}
  dispose() {
    this.textarea.remove();
  }
  onResize() {}
  loadAddon() {}
  registerLinkProvider() {}
  scrollLines() {}
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const shown = (id: string) => !$(id).classList.contains('hidden');
const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};
const push = (type: string, payload: unknown) => socket.onmessage?.({ data: JSON.stringify({ type, payload }) });
const summary = (b: FactoryBoard) => {
  current = b;
  push('factory.summary', b);
};

/** A key as the browser sends it: to whatever has the focus, bubbling to the document. */
async function altF(init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { key: 'f', altKey: true, bubbles: true, cancelable: true, ...init });
  (document.activeElement ?? document.body).dispatchEvent(event);
  await flush();
  return event;
}

/** The browser takes the focus off a field once it is hidden; happy-dom doesn't. */
const dropFocus = () => (document.activeElement as HTMLElement | null)?.blur();

const attach = (id: string) => push('session.attached', { session: session(id), scrollback: '' });

beforeAll(async () => {
  const page = readFileSync('src/client/index.html', 'utf8');
  document.body.innerHTML = page.slice(page.indexOf('<body>') + 6, page.indexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('Terminal', FakeTerminal);
  vi.stubGlobal('FitAddon', { FitAddon: class { fit() { fits++; } } });
  vi.stubGlobal('WebLinksAddon', { WebLinksAddon: class {} });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/factory/board')) return new Response(JSON.stringify(current), { status: 200 });
    if (url === '/api/factory/report') return new Response(JSON.stringify(reportAnswer), { status: 200 });
    if (url.startsWith('/api/projects/registry')) {
      return new Response(JSON.stringify({ registry: { projects: [{ cwd: CWD, name: 'alpha' }] } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }));
  document.dispatchEvent(new Event('DOMContentLoaded'));
  socket.onopen?.();
  push('session.list', { sessions: [session('s1'), session('s2')] });
  await flush();
}, 30_000);

beforeEach(async () => {
  // Off the board, no drawer left on it, attached to s1 with its terminal focused.
  for (const m of document.querySelectorAll('.modal')) m.classList.add('hidden');
  summary(board(0));
  if (!shown('factory-board-view')) $('open-factory-btn').click();
  document.querySelector<HTMLElement>('#factory-drawer [data-fb="close"]')?.click();
  document.querySelector<HTMLElement>('#factory-board-view [data-fb="back"]')?.click();
  attach('s1');
  document.querySelector<HTMLElement>('.xterm-helper-textarea')?.focus();
  await flush();
  sent = [];
  fits = 0;
});

describe('Alt+F', () => {
  it('opens the board from inside the terminal and returns to the same session, without a re-attach', async () => {
    const there = await altF();
    expect(there.defaultPrevented).toBe(true);
    expect(shown('factory-board-view')).toBe(true);
    expect(shown('terminal-container')).toBe(false);

    dropFocus();
    const back = await altF();
    expect(back.defaultPrevented).toBe(true);
    expect(shown('factory-board-view')).toBe(false);
    expect(shown('terminal-container')).toBe(true);
    expect(shown('terminal-header')).toBe(true);
    expect($('session-name').textContent).toBe('Session s1');
    expect(document.activeElement?.className).toBe('xterm-helper-textarea');
    expect(fits).toBeGreaterThan(0);
    // Nothing typed into the shell either.
    expect(sent.filter((m) => /^session\.|^terminal\.data/.test(m.type))).toEqual([]);
  });

  it('opens it from outside the terminal too, but not from a text field', async () => {
    dropFocus();
    await altF();
    expect(shown('factory-board-view')).toBe(true);
    await altF();
    expect(shown('factory-board-view')).toBe(false);

    $('session-filter').focus();
    const event = await altF();
    expect(shown('factory-board-view')).toBe(false);
    expect(event.defaultPrevented).toBe(true);
  });

  it('toggles once for a key held down', async () => {
    await altF();
    dropFocus();
    await altF({ repeat: true });
    expect(shown('factory-board-view')).toBe(true);
  });

  it('leaves AltGr+F and Alt+Shift+F alone', async () => {
    expect((await altF({ ctrlKey: true })).defaultPrevented).toBe(false);
    expect((await altF({ shiftKey: true })).defaultPrevented).toBe(false);
    expect(shown('factory-board-view')).toBe(false);
  });

  it('does nothing while a modal is open, from the terminal or the page', async () => {
    $('settings-modal').classList.remove('hidden');
    expect((await altF()).defaultPrevented).toBe(true);
    dropFocus();
    expect((await altF()).defaultPrevented).toBe(true);
    expect(shown('factory-board-view')).toBe(false);
    expect(shown('terminal-container')).toBe(true);
  });

  it('goes back to the welcome screen when there was no session', async () => {
    push('session.terminated', { sessionId: 's1' });
    dropFocus();
    await altF();
    expect(shown('factory-board-view')).toBe(true);
    expect(shown('welcome-screen')).toBe(false);
    await altF();
    expect(shown('factory-board-view')).toBe(false);
    expect(shown('welcome-screen')).toBe(true);
    expect(shown('terminal-header')).toBe(false);
  });

  it('is listed with the other shortcuts', () => {
    expect(SHORTCUT_GROUPS.flatMap((g) => g.shortcuts).filter((s) => s.keys.join('+') === 'Alt+F')).toHaveLength(1);
  });
});

describe('what the board opens on', () => {
  const addText = () => document.querySelector<HTMLTextAreaElement>('#factory-drawer [data-draft="add:text"]');

  it('keeps Add work open with what was typed, the caret back in it', async () => {
    await altF();
    dropFocus();
    document.querySelector<HTMLElement>('#factory-board-view [data-fb="add"]')!.click();
    await flush();
    addText()!.focus();
    addText()!.value = 'fork loses the title';
    await altF();
    expect(shown('factory-board-view')).toBe(false);

    await altF();
    expect(addText()?.value).toBe('fork loses the title');
    expect(document.activeElement).toBe(addText());
  });

  it("opens the drawer of the unit the session holds, and keeps another drawer's draft", async () => {
    await altF();
    dropFocus();
    document.querySelector<HTMLElement>('#factory-board-view [data-fb="add"]')!.click();
    await flush();
    addText()!.value = 'half an idea';
    addText()!.focus();
    await altF();

    summary(board(0, [unit('f-other'), unit('f-mine', { claim: { sessionId: 's1', sessionName: 'Session s1', live: true } })]));
    $('open-factory-btn').click();
    await flush();
    expect($('factory-drawer').textContent).toContain('Unit f-mine');

    document.querySelector<HTMLElement>('#factory-board-view [data-fb="add"]')!.click();
    await flush();
    expect(addText()?.value).toBe('half an idea');
  });

  it("comes back to the tab its own unit's drawer was left on", async () => {
    summary(board(0, [unit('f-mine', { claim: { sessionId: 's1', sessionName: 'Session s1', live: true } })]));
    await altF();
    const tab = (name: string) => document.querySelector<HTMLElement>(`#factory-drawer [data-fb="tab"][data-tab="${name}"]`);
    tab('runs')!.click();
    await flush();
    const runs = $('factory-drawer').innerHTML;
    dropFocus();
    await altF();
    await altF();
    expect($('factory-drawer').innerHTML).toBe(runs);
    tab('overview')!.click();
    await flush();
    expect($('factory-drawer').innerHTML).not.toBe(runs);
  });

  it('opens plain for a session that holds nothing', async () => {
    summary(board(0, [unit('f-mine', { claim: { sessionId: 's2', sessionName: 'Session s2', live: true } })]));
    await altF();
    expect(shown('factory-drawer')).toBe(false);
  });
});

describe('the header button', () => {
  it('counts the units that need you, and drops the badge at 0 or with the socket down', () => {
    expect(shown('open-factory-count')).toBe(false);
    expect($('open-factory-btn').title).toBe('Factory board (Alt+F)');

    summary(board(2));
    expect(shown('open-factory-count')).toBe(true);
    expect($('open-factory-count').textContent).toBe('2');
    expect($('open-factory-btn').title).toBe('Factory board (Alt+F) · 2 need you');
    expect($('open-factory-btn').getAttribute('aria-label')).toBe('Open the factory board, 2 items need you');

    summary(board(1));
    expect($('open-factory-btn').title).toBe('Factory board (Alt+F) · 1 needs you');

    summary(board(0));
    expect(shown('open-factory-count')).toBe(false);
  });

  it('is first in the terminal controls', () => {
    expect(document.querySelector('.terminal-controls')?.firstElementChild).toBe($('open-factory-btn'));
  });
});

describe('beside the bug reporter (project/bug-reporter.md)', () => {
  const capture = new FakeCapture();
  const open = () => !!document.getElementById('bug-modal') && shown('bug-modal');
  let work: ReturnType<typeof trackBugReportWork>;
  const settle = () => work.settle();
  async function pressF2(): Promise<void> {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }));
    await settle();
  }
  const click = async (selector: string) => {
    document.querySelector<HTMLElement>(selector)!.click();
    await settle();
  };
  beforeEach(() => {
    capture.install();
    work = trackBugReportWork();
  });
  afterEach(async () => {
    if (open()) await click('[data-br="cancel"]');
    work.restore();
    capture.uninstall();
  });

  it('has both buttons', () => {
    expect($('open-factory-btn').closest('.terminal-controls')).not.toBeNull();
    expect($('bug-btn').closest('.sidebar-header-actions')).not.toBeNull();
  });

  it('reports with F2 from the terminal and from the board, where Alt+F then does nothing', async () => {
    await pressF2();
    expect(open()).toBe(true);
    expect(sent.filter((m) => m.type === 'terminal.data')).toEqual([]);
    expect((await altF()).defaultPrevented).toBe(true); // the caret is in the description
    (document.activeElement as HTMLElement).blur();
    await altF();
    expect(shown('factory-board-view')).toBe(false);
    await click('[data-br="cancel"]');

    await altF();
    dropFocus();
    await pressF2();
    expect(open()).toBe(true);
    expect($('br-ctx').textContent).toContain('factory board');
    dropFocus();
    await altF();
    expect(shown('factory-board-view')).toBe(true);
    expect(open()).toBe(true);
  });

  it('switches views with Alt+F while recording, and F2 marks on the board', async () => {
    await pressF2();
    await click('[data-br="record"]');
    expect(open()).toBe(false);
    await altF();
    expect(shown('factory-board-view')).toBe(true);
    await pressF2();
    expect(open()).toBe(false);
    expect($('br-rec').textContent).toContain('1 marked');
    await altF();
    expect(shown('factory-board-view')).toBe(false);
    expect(shown('br-rec')).toBe(true);
    await click('[data-br-rec="stop"]');
    expect(open()).toBe(true);
    expect(capture.live).toBe(0);
  });

  it("shows the filed item from the toast, over a drawer the board was left on, and Alt+F comes back to it", async () => {
    // Leave the board on Add work, which resume() would bring back.
    await altF();
    dropFocus();
    await click('#factory-board-view [data-fb="add"]');
    await vi.waitFor(() => expect(document.querySelector('#factory-drawer [data-draft="add:text"]')).not.toBeNull());
    await altF();

    const filed = { source: 'bug', severity: null, file: null, line: null, reporters: [], duplicates: [] };
    const bug = unit('f-bug', { column: 'intake', status: 'open', step: 'triage', triage: true, needsYou: true, filed } as never);
    Object.assign(bug.detail, { links: [], reportBlocking: false, reportGate: [], reportsSince: null, filedDetail: 'It jumps.', filedContext: [], filedImages: [], filedMergedImages: [] });
    reportAnswer = { unitKey: 'f-bug', title: 'Unit f-bug', status: 'triage' };
    await pressF2();
    (document.getElementById('br-text') as HTMLTextAreaElement).value = 'It jumps.';
    await click('[data-br="remove"]');
    await click('[data-br="file"]');
    summary(board(1, [bug]));
    await click('#br-toast [data-br-open]');
    const isOnIt = () => {
      expect(shown('factory-board-view')).toBe(true);
      expect($('factory-drawer').textContent).toContain('Unit f-bug');
      expect($('factory-drawer').textContent).toContain('It jumps.');
      expect(document.querySelector('.fb-tl')).not.toBeNull();
    };
    // Opening the item is the board's work, which fetches: wait for what it shows.
    await vi.waitFor(isOnIt);

    dropFocus();
    await altF();
    expect(shown('factory-board-view')).toBe(false);
    await altF();
    isOnIt();
  });
});
