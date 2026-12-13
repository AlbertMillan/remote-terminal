// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionListView, type SessionListViewHost } from '../src/client/session-list-view.js';
import type { SessionInfo, CategoryInfo } from '../src/client/session-types.js';
import type { FactoryManagerInfo } from '../src/shared/protocol.js';
import { managerStatusText, type ManagerView } from '../src/client/manager-setting.js';

/**
 * The factory manager's pinned sidebar row (project/factory-manager.md, feature 1): above
 * every category and the "Needs you" strip, its own icon, its state word and escalation
 * badge, never dragged, no delete while it is on. Every other row renders as before.
 */

function info(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    name: id,
    shell: 'pwsh',
    cwd: 'C:\\p',
    createdAt: '2026-12-13T10:00:00.000Z',
    lastAccessedAt: '2026-12-13T10:00:00.000Z',
    status: 'active',
    cols: 80,
    rows: 24,
    attachable: true,
    categoryId: null,
    sortOrder: 0,
    isFork: false,
    claudeSessionId: null,
    spawnedBy: null,
    permissionMode: null,
    ...overrides,
  };
}

let sessions: Map<string, SessionInfo>;
let manager: FactoryManagerInfo | null;
let host: SessionListViewHost;

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '<input id="session-filter"><ul id="session-list"></ul><div id="session-toast" hidden></div>';
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  sessions = new Map();
  manager = null;
  const categories = new Map<string, CategoryInfo>([['cat', { id: 'cat', name: 'Work', sortOrder: 0, collapsed: false }]]);
  host = {
    sessions,
    categories,
    sessionNotifications: new Map(),
    getCurrentSessionId: () => null,
    attachToSession: vi.fn(),
    reviveSession: vi.fn(),
    deleteSession: vi.fn(),
    moveSession: vi.fn(),
    toggleCategory: vi.fn(),
    deleteCategory: vi.fn(),
    showCategoryModal: vi.fn(),
    reorderSessions: vi.fn(),
    managerInfo: () => manager,
  };
  sessions.set('work', info('work', { categoryId: 'cat', sortOrder: 0 }));
  sessions.set('loose', info('loose', { sortOrder: 1 }));
});

afterEach(() => vi.unstubAllGlobals());

function render(): void {
  new SessionListView(host).render();
}

const ids = () => [...document.querySelectorAll<HTMLElement>('.session-item')].map((li) => li.dataset.sessionId);

describe('the pinned manager row', () => {
  it('without a manager, the sidebar is as before', () => {
    render();
    expect(document.querySelector('.manager-section')).toBeNull();
    expect(ids()).toEqual(['work', 'loose']);
  });

  it('sits first, once, outside the categories, with its icon, state word and escalations', () => {
    sessions.set('m', info('m', { name: 'Manager', role: 'manager', sortOrder: -5, categoryId: 'cat' }));
    manager = { sessionId: 'm', state: 'acting', escalations: 2, workingOn: 1 };
    render();
    expect(ids()).toEqual(['m', 'work', 'loose']);
    const row = document.querySelector('.manager-section .session-item') as HTMLElement;
    expect(row.dataset.sessionId).toBe('m');
    expect(row.querySelector('.manager-glyph')).not.toBeNull();
    expect(row.querySelector('.manager-state')?.textContent).toBe('acting');
    expect(row.querySelector('.manager-escalations')?.textContent).toBe('2');
    expect(row.querySelector('.session-drag-handle')).toBeNull();
    expect(row.getAttribute('draggable')).not.toBe('true');
    expect(row.querySelector('.session-delete-btn')).toBeNull();
    expect(document.querySelector('.category-section[data-category-id="cat"] [data-session-id="m"]')).toBeNull();
  });

  it('off: says so, no badge, and offers delete', () => {
    sessions.set('m', info('m', { name: 'Manager', role: 'manager', attachable: false, status: 'idle' }));
    manager = { sessionId: 'm', state: 'off', escalations: 0, workingOn: 0 };
    render();
    const row = document.querySelector('.manager-section .session-item') as HTMLElement;
    expect(row.querySelector('.manager-state')?.textContent).toBe('off');
    expect(row.querySelector('.manager-escalations')).toBeNull();
    expect(row.querySelector('.session-delete-btn')).not.toBeNull();
    // Parked, it stays pinned: never in the Stopped drawer.
    expect(document.querySelector('.stopped-section [data-session-id="m"]')).toBeNull();
  });
});

describe('Settings → Manager status line', () => {
  const view = (over: Partial<ManagerView> = {}): ManagerView => ({
    settings: { enabled: true, account: 'personal', interventionsPerItem: 2, mockups: 'ask', questions: 'ask', paused: false },
    session: { id: 'm', running: true, account: 'personal' },
    info: null,
    accounts: ['personal', 'work'],
    interventionsRange: { min: 1, max: 10 },
    ...over,
  });

  it('names its state and account', () => {
    expect(managerStatusText(view({ session: null, settings: { ...view().settings, enabled: false } }))).toBe('No manager yet.');
    expect(managerStatusText(view())).toBe('On, under the personal account.');
    expect(managerStatusText(view({ settings: { ...view().settings, enabled: false } }))).toMatch(/^Off/);
    expect(managerStatusText(view({ settings: { ...view().settings, paused: true } }))).toMatch(/^Paused/);
  });
});

describe('the board: chip, "manager on N", decision log and drawer lines', async () => {
  const { renderManagerChip, renderManagerOn, ManagerLog } = await import('../src/client/factory-manager-log.js');
  const { setHtml } = await import('../src/client/html-utils.js');
  const box = () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    return el;
  };

  it('the chip names the state and its questions; nothing without a manager', () => {
    const el = box();
    setHtml(el, renderManagerChip({ sessionId: 'm', state: 'acting', escalations: 2, workingOn: 1 }));
    expect(el.textContent?.replace(/\s+/g, ' ').trim()).toBe('Manager · acting2');
    expect(el.querySelector('[data-fb="manager-log"]')).not.toBeNull();
    setHtml(el, renderManagerChip(null));
    expect(el.textContent).toBe('');
    setHtml(el, renderManagerOn({ sessionId: 'm', state: 'watching', escalations: 0, workingOn: 3 }));
    expect(el.textContent).toBe('manager on 3');
    setHtml(el, renderManagerOn({ sessionId: 'm', state: 'off', escalations: 0, workingOn: 3 }));
    expect(el.textContent).toBe('');
  });

  it('the log lists its decisions with time, id, verb and reason, filtered; the drawer shows its lines', async () => {
    const rows = [
      { id: 2, at: new Date().toISOString(), projectCwd: 'C:\\p', project: 'p', unitId: 'f-a', featureIds: ['f-a'], action: 'escalate', past: 'asked you', reason: '2 of 2 used', note: 'I would go with 12', kind: 'asked', actor: 'manager' },
      { id: 1, at: new Date().toISOString(), projectCwd: 'C:\\p', project: 'p', unitId: 'f-a', featureIds: ['f-a'], action: 'release', past: 'released', reason: 'The test resets the list', note: null, kind: 'decided', actor: 'manager' },
    ];
    const fetchMock = vi.fn(async (url: string) =>
      new Response(JSON.stringify(url.startsWith('/api/factory/manager') ? { spendToday: { day: 'x', runs: 2, tokens: 1500000, costUsd: 1.25, note: null } } : { decisions: url.includes('kind=asked') ? rows.slice(0, 1) : rows }), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);
    let renders = 0;
    const log = new ManagerLog(() => void renders++);
    log.show();
    await vi.waitFor(() => expect(renders).toBeGreaterThan(0));
    const el = box();
    setHtml(el, log.render());
    const items = [...el.querySelectorAll('.fb-log-row')];
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('.fb-log-id')?.textContent).toBe('f-a');
    expect(items[0].querySelector('b')?.textContent).toBe('Asked you');
    expect(items[1].textContent).toContain('The test resets the list');
    expect(el.querySelector('.fb-log-spend')?.textContent).toBe('Today: 2 runs after its actions · 1.5M tokens · $1.25');
    log.setFilter('asked');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('kind=asked'))).toBe(true));
    await log.loadUnit('k', 'C:\\p', 'f-a');
    setHtml(el, log.drawerLines('k'));
    expect(el.querySelectorAll('.fb-manager-line')).toHaveLength(2);
    expect(el.textContent).toContain('Manager: released — The test resets the list');
  });
});

describe('an escalation on the board', async () => {
  const { renderManagerAsk } = await import('../src/client/factory-manager-log.js');
  const { cardStatusLine } = await import('../src/client/factory-status.js');
  const { setHtml } = await import('../src/client/html-utils.js');
  const ask = { id: 7, question: 'Raise the size budget to 12 KB?', suggestion: 'Yes: the early paint needs it', at: new Date().toISOString() };

  it('the drawer shows the question, the suggestion, an answer box and both buttons', () => {
    const el = document.createElement('div');
    setHtml(el, renderManagerAsk(ask, 'draft', false));
    expect(el.querySelector('.fb-ask-q')?.textContent).toBe(ask.question);
    expect(el.querySelector('.fb-ask-s')?.textContent).toBe(`It suggests: ${ask.suggestion}`);
    expect((el.querySelector('textarea') as HTMLTextAreaElement).value).toBe('draft');
    expect(el.querySelector('[data-fb="ask-answer"]')?.getAttribute('data-ask-id')).toBe('7');
    expect(el.querySelector('[data-fb="ask-suggestion"]')).not.toBeNull();
    setHtml(el, renderManagerAsk({ ...ask, suggestion: null }, '', true));
    expect(el.querySelector('[data-fb="ask-suggestion"]')).toBeNull();
    expect((el.querySelector('[data-fb="ask-answer"]') as HTMLButtonElement).disabled).toBe(true);
    setHtml(el, renderManagerAsk(null, '', false));
    expect(el.textContent).toBe('');
  });

  it('the card says the manager asks you, with its question', () => {
    const line = cardStatusLine({ managerAsks: ask, triage: false, claim: null, waitsFor: [], status: 'parked' } as never, 'you');
    expect(line).toMatchObject({ tone: 'you', text: expect.stringMatching(/^manager asks you/), sub: ask.question });
  });
});

describe('an answered escalation in the log', async () => {
  const { ManagerLog } = await import('../src/client/factory-manager-log.js');
  const { setHtml } = await import('../src/client/html-utils.js');
  it('shows what the user answered', async () => {
    const row = { id: 3, at: new Date().toISOString(), projectCwd: 'C:\\p', project: 'p', unitId: 'f-a', featureIds: ['f-a'], action: 'escalate', past: 'asked you', reason: 'Fix the test or the view?', note: null, kind: 'asked', actor: 'manager', answeredAt: new Date().toISOString(), answer: 'The view' };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url.startsWith('/api/factory/manager') ? {} : { decisions: [row] }), { status: 200 })));
    const log = new ManagerLog(() => {});
    await log.load();
    const el = document.createElement('div');
    setHtml(el, log.render());
    expect(el.querySelector('.fb-log-answer')?.textContent).toBe('You answered: The view');
    await log.loadUnit('k', 'C:\\p', 'f-a');
    setHtml(el, log.drawerLines('k'));
    expect(el.querySelector('.fb-log-answer')?.textContent).toBe('You answered: The view');
  });
});
