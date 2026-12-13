// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FactoryBoardView, needsYouList, sinceLabel } from '../src/client/factory-board.js';
import { SettingsModal } from '../src/client/settings-modal.js';
import { unitLogLines } from '../src/server/factory/unit-log.js';
import type { FactoryBoard, FactoryBoardUnit, FactoryMergeSummary, FactoryUnitMetrics } from '../src/shared/protocol.js';

/**
 * Factory board trims (project/factory-board-trims.md): the header's agents chip, token
 * tooltip, ⋯ menu, Since button and needs bar with Next; cards without buttons or repeated
 * text; the drawer's cost chip, feature list and Live controls; Settings → Factory; the
 * phone's one column. fetch is a fake.
 */

const INDEX = readFileSync(join(process.cwd(), 'src', 'client', 'index.html'), 'utf8');
const CSS = readFileSync(join(process.cwd(), 'src', 'client', 'styles.css'), 'utf8');
/** The board's own markup from index.html, so the header is the real one. */
const BOARD_HTML = INDEX.slice(INDEX.indexOf('<div id="factory-board-view"'), INDEX.indexOf('<div id="rollup-view"'));

const CWD = 'C:\\p\\alpha';
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

function unit(key: string, over: Partial<FactoryBoardUnit> = {}): FactoryBoardUnit {
  return {
    key,
    projectCwd: CWD,
    projectName: 'alpha',
    unitId: key,
    isTrack: false,
    trackName: 'Inbox',
    title: `Unit ${key}`,
    featureIds: [key],
    column: 'running',
    status: 'in_progress',
    step: 'implement',
    needsYou: false,
    reviewer: null,
    escalated: false,
    triage: false,
    reason: null,
    features: [],
    waitsFor: [],
    mergeId: null,
    mergeStatus: null,
    tokens: 1200,
    modelTier: 'opus',
    runModel: null,
    stalled: null,
    heartbeatAt: ago(1),
    updatedAt: ago(5),
    claim: null,
    lane: null,
    split: null,
    workflowSteps: ['shape', 'implement', 'verify', 'self-review', 'review', 'merge'],
    filed: null,
    resolution: null,
    runState: 'working',
    queuePos: null,
    ...over,
    detail: {
      parkReason: null,
      verdict: null,
      questions: [],
      hasSummary: false,
      worktreePath: 'C:\\wt\\x',
      branch: 'factory/x',
      baseBranch: 'main',
      lastCommit: 'abcdef1234567',
      links: [],
      reportBlocking: false,
      reportGate: [],
      reportsSince: null,
      ...over.detail,
    },
  } as FactoryBoardUnit;
}

const merge = (id: string, status: FactoryMergeSummary['status'], over: Partial<FactoryMergeSummary> = {}): FactoryMergeSummary =>
  ({
    id,
    projectCwd: CWD,
    projectName: 'alpha',
    kind: 'session-land',
    title: `Land ${id}`,
    branch: 'track/x',
    status,
    detail: null,
    conflictPaths: [],
    featureIds: [],
    mergeSha: null,
    updatedAt: ago(30),
    ...over,
  }) as FactoryMergeSummary;

const BOARD: FactoryBoard = {
  units: [
    unit('f-work', { modelTier: 'opus' }),
    unit('f-cheap', { modelTier: 'sonnet' }),
    unit('track:Search', {
      isTrack: true, title: 'Search', trackName: 'Search', featureIds: ['f-s1', 'f-s2', 'f-s3'], step: 'features',
      features: [
        { id: 'f-s1', title: 'Index', state: 'done' },
        { id: 'f-s2', title: 'API', state: 'now' },
        { id: 'f-s3', title: 'UI', state: 'todo' },
      ],
    }),
    // Two decisions, the older first in Next's order.
    unit('f-new', { column: 'review', status: 'parked', step: 'review', needsYou: true, reason: 'review: escalated: large diff', updatedAt: ago(10) }),
    unit('f-old', { column: 'review', status: 'parked', step: 'review', needsYou: true, reason: 'review: escalated: auth', updatedAt: ago(600) }),
    unit('f-done', { column: 'done', status: 'done', resolution: 'fixed in 61d487e', runState: null }),
    unit('f-tri1', { column: 'intake', status: 'open', step: 'triage', triage: true, needsYou: true }),
    unit('f-tri2', { column: 'intake', status: 'open', step: 'triage', triage: true, needsYou: true }),
  ],
  backlog: [],
  merges: [merge('mq-land', 'parked')],
  counts: { running: 3, reviewing: 0, needsYou: 2, merging: 0, done: 1 },
  dispatch: { started: true, paused: null, capped: {}, seats: 15, running: 3 },
  seats: { used: 3, total: 15, waiting: [], holders: ['f-work', 'f-cheap', 'track:Search'] },
  limits: [],
  tokensToday: 178_000,
  tokensTodayByModel: [{ model: 'claude-opus-5-5', tokens: 178_000 }],
  since: '2026-12-10T23:00:00.000Z',
} as FactoryBoard;

const METRICS: FactoryUnitMetrics = {
  unitId: 'track:Search',
  runs: [],
  totals: { runs: 3, costUsd: 2.35, costInResumedSessionUsd: 0, coldCostUsd: 0, peakContext: 96_000, unpriced: false },
  checks: [],
  steps: [],
};

let posts: string[];
let host: {
  takeMainArea: ReturnType<typeof vi.fn>;
  returnToMain: ReturnType<typeof vi.fn>;
  syncOverlay: ReturnType<typeof vi.fn>;
  openSettings: ReturnType<typeof vi.fn>;
  openTerminal: ReturnType<typeof vi.fn>;
};
let view: FactoryBoardView;
let report: unknown;
const flush = () => new Promise((r) => setTimeout(r, 0));
const drawer = () => document.getElementById('factory-drawer')!;
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
async function click(selector: string) {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`no ${selector}`);
  el.click();
  await flush();
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  document.body.className = '';
  document.body.innerHTML = `<main id="main-content">${BOARD_HTML}</main>`;
  posts = [];
  report = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(url);
      const path = url.split('?')[0];
      const body =
        path === '/api/factory/board' ? BOARD
        : path === '/api/factory/metrics' ? METRICS
        : path === '/api/factory/report' ? report
        : { ok: true };
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
  host = { takeMainArea: vi.fn(), returnToMain: vi.fn(), syncOverlay: vi.fn(), openSettings: vi.fn(), openTerminal: vi.fn() };
  view = new FactoryBoardView(host);
  view.attach();
});

describe('header', () => {
  it('shows "3/15" agents, the token chip with a tooltip without the UTC time, + Add work as primary and ✕', async () => {
    await view.show();
    await flush();
    const chip = $('#factory-board-status .fb-agents');
    expect(chip.querySelector('b')!.textContent).toBe('3/15');
    expect(chip.title.split('\n')[0]).toBe('Agents running / at most');
    expect(chip.textContent).not.toContain('Seats');
    expect(chip.querySelector('.fb-seat-dots')).toBeNull();
    const tok = $('#factory-board-status .fb-tok');
    expect(tok.textContent).toBe('Opus 5.5 · 178k');
    expect(tok.title).toBe('Factory tokens today: 178k');
    expect(tok.title).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    const add = $('[data-fb="add"]');
    expect(add.className).toContain('btn-primary');
    expect(add.textContent).toBe('+ Add work');
    const close = $('[data-fb="back"]');
    expect(close.textContent).toBe('✕');
    expect(close.getAttribute('aria-label')).toBe('Close factory');
    // Settings and Refresh are no header buttons any more.
    expect(document.querySelector('.project-log-actions > [data-fb="settings"]')).toBeNull();
    expect(document.querySelector('.project-log-actions > [data-fb="refresh"]')).toBeNull();
  });

  it('puts the status items on one row with the title and buttons, except on a phone', () => {
    // happy-dom lays nothing out, so this holds the markup and the rules that make the row.
    const titles = $('#factory-board-status').parentElement!;
    expect(titles.className).toBe('project-log-titles');
    expect(titles.querySelector('h2')!.textContent).toBe('Factory');
    expect(titles.nextElementSibling!.className).toBe('project-log-actions');

    const desktop = CSS.replace(/@media[^{]*\{[\s\S]*?\n\}/g, '');
    expect(desktop).toMatch(/\.factory-board-view \.project-log-header \{ align-items: center; \}/);
    expect(desktop).toMatch(/\.factory-board-view \.project-log-titles \{ display: flex; align-items: center;/);
    // The chips shrink and wrap among themselves rather than pushing the row apart.
    const status = desktop.match(/\n\.fb-status \{([^}]*)\}/)![1];
    expect(status).toContain('min-width: 0');
    expect(status).not.toContain('margin-top');
    expect(desktop).toMatch(/\.factory-board-view \.project-log-actions \{ align-items: center; flex-shrink: 0; \}/);

    const phone = [...CSS.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
    expect(phone).toMatch(/\.factory-board-view \.project-log-titles \{ display: contents; \}/);
    expect(phone).toMatch(/\.factory-board-view \.fb-status \{ flex-basis: 100%; order: 3; \}/);
  });

  it('keeps Settings, Backlog and Refresh in ⋯, closing it on a pick, a click outside or Escape', async () => {
    await view.show();
    await flush();
    const menu = $('#factory-board-menu');
    expect(menu.classList.contains('hidden')).toBe(true);
    await click('[data-fb="more"]');
    expect($('[data-fb="more"]').getAttribute('aria-expanded')).toBe('true');
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual(['Settings', 'Backlog (0)', 'Cancelled (0)', 'Refresh']);
    await click('#factory-board-menu [data-fb="settings"]');
    expect(host.openSettings).toHaveBeenCalledTimes(1);
    expect($('#factory-board-menu').classList.contains('hidden')).toBe(true);
    await click('[data-fb="more"]');
    document.body.click();
    await flush();
    expect($('#factory-board-menu').classList.contains('hidden')).toBe(true);
    await click('[data-fb="more"]');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect($('#factory-board-menu').classList.contains('hidden')).toBe(true);
  });

  it('"Since …" reopens the summary panel after it is dismissed', async () => {
    localStorage.setItem('factoryBoardLastOpened', ago(60 * 30));
    report = { since: ago(60 * 30), landed: [{ id: 'm1', title: 'Search', projectName: 'alpha', mergeSha: 'abc1234' }], stalls: [], tokens: [], totalTokens: 1000 };
    await view.show();
    await flush();
    await flush();
    const since = $('#factory-board-since');
    expect(since.classList.contains('hidden')).toBe(false);
    expect(since.textContent).toMatch(/^Since .+ · 1$/);
    expect(document.querySelector('.fb-report')).not.toBeNull();
    await click('[data-fb="dismiss-report"]');
    expect(document.querySelector('.fb-report')).toBeNull();
    await click('#factory-board-since');
    expect(document.querySelector('.fb-report')).not.toBeNull();
  });

  it('counts decisions and triage apart, and Next walks what needs you, oldest first', async () => {
    await view.show();
    await flush();
    const bar = $('.fb-needs');
    // f-old, f-new and the parked Land; the two triage items are counted on their own.
    expect(bar.textContent!.replace(/\s+/g, ' ')).toContain('3 need you');
    expect(bar.textContent!.replace(/\s+/g, ' ')).toContain('2 to triage');
    expect(needsYouList(BOARD)).toEqual([
      { kind: 'unit', key: 'f-old' },
      { kind: 'unit', key: 'f-new' },
      { kind: 'merge', id: 'mq-land' },
    ]);
    await click('[data-fb="next"]');
    expect(drawer().querySelector('h3')!.textContent).toBe('Unit f-old');
    await click('[data-fb="next"]');
    expect(drawer().querySelector('h3')!.textContent).toBe('Unit f-new');
    await click('[data-fb="next"]');
    expect(drawer().querySelector('h3')!.textContent).toBe('Land mq-land');
    await click('[data-fb="next"]');
    expect(drawer().querySelector('h3')!.textContent).toBe('Unit f-old');
  });

  it('says when the report counts from in local words', () => {
    const now = new Date(2026, 11, 11, 14, 0);
    expect(sinceLabel(new Date(2026, 11, 10, 22, 0).toISOString(), now)).toBe('yesterday');
    expect(sinceLabel(new Date(2026, 11, 11, 9, 5).toISOString(), now)).toMatch(/09.05|9.05/);
    expect(sinceLabel(new Date(2026, 11, 2, 9, 5).toISOString(), now)).not.toBe('yesterday');
  });
});

describe('cards', () => {
  it('carry no action buttons: only the open hit area and ⧉', async () => {
    await view.show();
    await flush();
    for (const card of document.querySelectorAll<HTMLElement>('.fb-card')) {
      const buttons = [...card.querySelectorAll('button, a')].map((b) => b.className.split(' ')[0]);
      expect(buttons.filter((c) => c !== 'fb-hit' && c !== 'fb-copy'), card.dataset.unitKey ?? card.dataset.mergeCard).toEqual([]);
    }
  });

  it('show the id alone on top, "track" for a track, no "Merged" line, sub-lines or default model', async () => {
    await view.show();
    await flush();
    const card = (key: string) => $(`[data-unit-key="${key}"]`);
    expect(card('f-work').querySelector('.fb-src')!.textContent).toBe('f-work');
    expect(card('track:Search').querySelector('.fb-src')!.textContent).toBe('track');
    expect(card('f-work').querySelector('.fb-model')).toBeNull();
    expect(card('f-cheap').querySelector('.fb-model')!.textContent).toBe('Sonnet');
    const done = card('f-done');
    expect(done.querySelector('.fb-st')).toBeNull();
    expect(done.textContent).not.toContain('Merged');
    expect(done.textContent).not.toContain('Resolved');
    expect(document.querySelectorAll('.fb-card .fb-sub, .fb-card .fb-lanes-of').length).toBe(0);
    // Kept: the project name and the copy icon.
    expect(card('f-work').querySelector('.fb-proj')!.textContent).toBe('alpha');
    expect(card('f-work').querySelector('.fb-copy')).not.toBeNull();
  });
});

describe('drawer Overview', () => {
  it('has one cost chip, an aligned feature list with ⧉, and Live copy / terminal / log controls', async () => {
    await view.show('track:Search');
    await flush();
    await flush();
    const chips = [...drawer().querySelectorAll('.fb-chips .fb-chip')].map((c) => c.textContent);
    expect(chips).toEqual(['$2.35 · 3 runs']);
    expect(drawer().textContent).not.toContain('1 agent');
    expect(drawer().querySelector('.fb-flist-h')!.textContent).toContain('Features · 3');
    const rows = [...drawer().querySelectorAll('.fb-flist li')];
    expect(rows.map((li) => li.querySelector('.fb-fl-dot')!.className)).toEqual(['fb-fl-dot done', 'fb-fl-dot now', 'fb-fl-dot todo']);
    expect(rows.map((li) => li.querySelector('code')!.textContent)).toEqual(['f-s1', 'f-s2', 'f-s3']);
    expect(rows.map((li) => (li.querySelector('.fb-fl-id .fb-copy') as HTMLElement).dataset.copy)).toEqual(['f-s1', 'f-s2', 'f-s3']);
    expect(rows.map((li) => li.querySelector('.fb-fl-title')!.textContent)).toEqual(['Index', 'API', 'UI']);
    // The old two lists are gone: one list.
    expect(drawer().querySelector('.fb-features, .fb-feat-ids')).toBeNull();

    const live = drawer().querySelector('.fb-live')!;
    const copies = [...live.querySelectorAll<HTMLElement>('[data-fb="copy"]')].map((b) => [b.dataset.copy, b.title]);
    expect(copies).toEqual([
      ['C:\\wt\\x', 'Copy the worktree path'],
      ['factory/x', 'Copy the branch name'],
      ['abcdef1234567', 'Copy the commit sha'],
    ]);
    const log = live.querySelector<HTMLAnchorElement>('a.fb-copy')!;
    expect(log.getAttribute('href')).toBe('/api/factory/log?unit=track%3ASearch&features=f-s1%2Cf-s2%2Cf-s3');
    expect(log.target).toBe('_blank');
    await click('.fb-live [data-fb="open-terminal"]');
    expect(host.openTerminal).toHaveBeenCalledWith('C:\\wt\\x', 'Search');
    expect(host.returnToMain).toHaveBeenCalled();
    expect(view.isVisible()).toBe(false);
  });
});

describe('phone', () => {
  it('switches one column at a time, Needs you a column of its own', async () => {
    await view.show();
    await flush();
    const sw = [...document.querySelectorAll<HTMLElement>('.fb-colsw button')];
    expect(sw.map((b) => [b.dataset.col, b.textContent])).toEqual([
      ['tri', 'Triage2'],
      ['you', 'Needs you3'],
      ['run', 'Running3'],
      ['done', 'Done1'],
    ]);
    expect($('.fb-columns').dataset.phoneCol).toBe('you');
    expect($('[data-unit-key="f-old"]').dataset.phone).toBe('you');
    expect($('[data-merge-card="mq-land"]').dataset.phone).toBe('you');
    expect($('[data-column="triage"] .fb-tri').dataset.phone).toBe('tri');
    expect($('[data-unit-key="f-work"]').dataset.phone).toBe('run');
    expect($('[data-unit-key="f-done"]').dataset.phone).toBe('done');
    await click('.fb-colsw [data-col="done"]');
    expect($('.fb-columns').dataset.phoneCol).toBe('done');
    expect($('.fb-colsw [data-col="done"]').getAttribute('aria-pressed')).toBe('true');
  });

  it('hides the key bar while the board is up, and the menu button under an open drawer', async () => {
    await view.show('f-work');
    await flush();
    expect(document.body.classList.contains('fb-board-open')).toBe(true);
    expect(document.body.classList.contains('fb-drawer-open')).toBe(true);
    await click('#factory-drawer [data-fb="close"]');
    expect(document.body.classList.contains('fb-drawer-open')).toBe(false);
    await click('[data-fb="back"]');
    expect(document.body.classList.contains('fb-board-open')).toBe(false);

    const phone = [...CSS.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
    expect(phone).toMatch(/body\.fb-board-open \.mobile-nav-toggle, body\.fb-board-open \.mobile-nav-bar \{ display: none !important; \}/);
    expect(phone).toMatch(/body\.fb-drawer-open \.mobile-menu-btn \{ display: none; \}/);
    expect(phone).toMatch(/\.fb-drawer \{ position: fixed; inset: 0;/);
    expect(phone).toMatch(/\.fb-colsw button \{[^}]*min-height: 44px/);
    expect(phone).toMatch(/\.fb-drawer \.fb-acts \{ flex-direction: column;/);
    expect(phone).toMatch(/\.fb-columns\[data-phone-col="you"\] \[data-phone\]:not\(\[data-phone="you"\]\)/);
  });
});

describe('Settings → Factory', () => {
  const SETTINGS = INDEX.slice(INDEX.indexOf('<div id="settings-modal"'), INDEX.indexOf('<!-- Restart / build & restart'));

  it('is about 780 px wide, uses plain names, and has no per-step models', () => {
    const rule = CSS.match(/\.modal-content\.settings-content \{([^}]*)\}/)![1];
    expect(rule).toContain('width: 780px');
    const factory = SETTINGS.slice(SETTINGS.indexOf('id="settings-panel-factory"'));
    expect(factory).toContain('Agents at once');
    expect(factory).toContain("Keep a running item's agent warm");
    expect(factory).toContain('Pause when decisions waiting reach');
    expect(factory).not.toMatch(/Model per step|Formerly seats|≈ 3M|>\s*Seats\s*</);
  });

  it('puts help behind ⓘ and nests the line limit under its checkbox, off while it is', async () => {
    document.body.innerHTML = `${SETTINGS}</div></div></div>`;
    const modal = new SettingsModal({
      notificationPreferences: () => ({ browserEnabled: true, visualEnabled: true, notifyOnInput: true, notifyOnCompleted: true }),
      setNotificationPreferences: vi.fn(),
      notificationPermission: () => 'granted',
      requestNotificationPermission: async () => 'granted',
      factoryOverlay: { isEnabled: () => true, getPlacement: () => 'below', setPreferences: vi.fn() },
      syncFactoryOverlay: vi.fn(),
      renderSessionList: vi.fn(),
      buildBehind: () => false,
    } as never);
    modal.bind();
    const help = document.querySelector<HTMLButtonElement>('#settings-panel-factory .setting-help-btn')!;
    const section = help.closest('.settings-section')!;
    expect(help.getAttribute('aria-expanded')).toBe('false');
    expect(section.classList.contains('show-help')).toBe(false);
    help.click();
    expect(help.getAttribute('aria-expanded')).toBe('true');
    expect(section.classList.contains('show-help')).toBe(true);
    expect(CSS).toContain('#settings-panel-factory .settings-section:not(.show-help) :is(.setting-description, .settings-panel-note)');

    // The line limit sits right under "The diff is large", indented.
    const box = document.getElementById('setting-factory-rule-large-diff')!.closest('.setting-item')!;
    expect(box.nextElementSibling!.id).toBe('setting-factory-large-diff-row');
    expect(box.nextElementSibling!.classList.contains('setting-sub')).toBe(true);
  });
});

describe('unit log (server factory/unit-log.ts)', () => {
  it('keeps the lines whose fields name the unit or a feature exactly, formatted', () => {
    const text = [
      JSON.stringify({ level: 30, time: Date.UTC(2026, 11, 11, 14, 5, 9), pid: 1, hostname: 'h', component: 'factory-runner', cwd: 'C:\\p', unit: 'track:Search', msg: 'factory: parked' }),
      JSON.stringify({ level: 40, time: Date.UTC(2026, 11, 11, 14, 6, 0), unit: 'track:Search2', msg: 'other track' }),
      JSON.stringify({ level: 30, time: Date.UTC(2026, 11, 11, 14, 7, 0), featureId: 'f-s1', msg: 'feature line' }),
      JSON.stringify({ level: 30, time: Date.UTC(2026, 11, 11, 14, 8, 0), note: 'mentions track:Search in prose', msg: 'prose' }),
      'not json "track:Search"',
    ].join('\n');
    const lines = unitLogLines(text, ['track:Search', 'f-s1']);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^2026-12-11 14:05:09 INFO {2}factory: parked {2}\{"component":"factory-runner","cwd":"C:\\\\p","unit":"track:Search"\}$/);
    expect(lines[1]).toContain('feature line');
    expect(unitLogLines(text, [])).toEqual([]);
  });
});
