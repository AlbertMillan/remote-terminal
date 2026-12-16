// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProjectWorkspace, type WorkspaceProject } from '../src/client/project-workspace.js';
import { unitPill } from '../src/client/project-factory-status.js';
import type { FactorySummary, FactoryUnitSummary } from '../src/shared/protocol.js';

/**
 * The project workspace's factory polish (project/workspace-factory-polish.md): done
 * tracks hidden, ⋯ menus in place of Delete, × and the one-click status toggle, and a
 * factory status pill per track and feature that opens its unit on the board.
 */

const CWD = 'C:\\p\\demo';

const project: WorkspaceProject = {
  cwd: CWD,
  name: 'demo',
  nested: [],
  registered: true,
  favorite: false,
  account: { own: null, effective: 'personal', source: 'default' },
  vcs: { kind: 'git', canDispatch: true, needsInit: false, canPush: false, note: null },
  hasDoc: true,
  revision: 'r1',
  docPath: 'PROJECT.md',
  status: null,
  verify: [],
  tracks: [
    { name: 'Shipped', features: [{ id: 'f-111111', status: 'done', priority: null, title: 'Old work', spec: null }], branch: null },
    {
      name: 'Building',
      features: [
        { id: 'f-222222', status: 'done', priority: null, title: 'First', spec: null },
        { id: 'f-333333', status: 'pending', priority: 2, title: 'Second', spec: null },
        { id: 'f-444444', status: 'pending', priority: null, title: 'Third', spec: null },
      ],
      branch: null,
    },
    {
      name: 'Branched',
      features: [{ id: 'f-555555', status: 'done', priority: null, title: 'Awaiting land', spec: null }],
      branch: { name: 'track/branched', worktreePath: 'C:\\wt\\b', baseBranch: 'main' },
      revision: 'wt-r1',
    },
  ],
  orphanBranches: [],
  counts: { total: 5, done: 3, in_progress: 0, pending: 2, blocked: 0 },
  lastActivity: null,
  lastModified: null,
  transcriptCount: 0,
};

function unit(over: Partial<FactoryUnitSummary>): FactoryUnitSummary {
  return {
    key: 'c:\\p\\demo|track:Building',
    projectCwd: 'c:/p/demo', // the registry's spelling: matched like the server's pathKey()
    projectName: 'demo',
    unitId: 'track:Building',
    isTrack: true,
    trackName: 'Building',
    title: 'Building',
    featureIds: ['f-222222', 'f-333333', 'f-444444'],
    column: 'running',
    status: 'in_progress',
    step: 'build',
    needsYou: false,
    reviewer: null,
    escalated: false,
    triage: false,
    reason: null,
    features: [
      { id: 'f-222222', title: 'First', state: 'done' },
      { id: 'f-333333', title: 'Second', state: 'now' },
      { id: 'f-444444', title: 'Third', state: 'todo' },
    ],
    waitsFor: [],
    mergeId: null,
    mergeStatus: null,
    tokens: 0,
    modelTier: null,
    stalled: null,
    heartbeatAt: null,
    updatedAt: new Date().toISOString(),
    claim: null,
    lane: null,
    split: null,
    filed: null,
    resolution: null,
    runState: 'working',
    queuePos: null,
    ...over,
  } as FactoryUnitSummary;
}

function summary(units: FactoryUnitSummary[]): FactorySummary {
  return { units } as unknown as FactorySummary;
}

let calls: { url: string; init?: RequestInit }[] = [];

async function mount(opened: (string | undefined)[] = []) {
  const ws = new ProjectWorkspace(() => {}, () => {}, () => {}, (key) => opened.push(key));
  await ws.loadBoard();
  ws.setSelected(CWD);
  const container = document.getElementById('project-features')!;
  ws.renderFeatures(container, CWD);
  ws.attach(container);
  // The first render asks for the unbranched work. Its answer (no tracks) draws nothing, so
  // there is nothing on screen to wait for.
  const { unbranched } = ws as unknown as { unbranched: Map<string, unknown> };
  await vi.waitFor(() => expect(unbranched.get(CWD)).toEqual({}));
  return { ws, container };
}

const trackNames = (c: HTMLElement) =>
  [...c.querySelectorAll<HTMLElement>('.pw-track-head')].map((h) => h.dataset.track);

describe('workspace factory polish', () => {
  beforeEach(() => {
    localStorage.clear();
    calls = [];
    document.body.innerHTML = '<ul id="project-list"></ul><div id="project-features"></div>';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url === '/api/projects') return new Response(JSON.stringify({ projects: [project] }));
        if (url.startsWith('/api/projects/unbranched-work')) return new Response(JSON.stringify({ tracks: {} }));
        if (url === '/api/projects/feature') return new Response('{}');
        return new Response('{}', { status: 404 });
      })
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  describe('Hide done tracks', () => {
    it('hides finished tracks by default, but never one with a branch left to land', async () => {
      const { container } = await mount();
      expect(trackNames(container)).toEqual(['Building', 'Branched']);
      expect(container.querySelector('.pw-hidden-done')?.textContent).toContain('1 done track hidden');
      expect(container.querySelector<HTMLInputElement>('.pw-hide-done')?.checked).toBe(true);
    });

    it('shows them from the footer link, and remembers the choice in this browser', async () => {
      const { container } = await mount();
      container.querySelector<HTMLElement>('.pw-show-done')!.click();
      expect(trackNames(container)).toEqual(['Shipped', 'Building', 'Branched']);
      expect(container.querySelector('.pw-hidden-done')).toBeNull();
      expect(localStorage.getItem('pw.hideDoneTracks')).toBe('0');

      const again = await mount();
      expect(trackNames(again.container)).toEqual(['Shipped', 'Building', 'Branched']);
      const box = again.container.querySelector<HTMLInputElement>('.pw-hide-done')!;
      box.checked = true;
      box.dispatchEvent(new Event('change', { bubbles: true }));
      expect(trackNames(again.container)).toEqual(['Building', 'Branched']);
    });

    it('keeps a done track on screen while a factory unit still works it', async () => {
      const { ws, container } = await mount();
      ws.onFactorySummary(
        summary([unit({ key: 'k|track:Shipped', unitId: 'track:Shipped', trackName: 'Shipped', featureIds: ['f-111111'], features: [], column: 'merging', mergeStatus: 'running' })])
      );
      expect(trackNames(container)).toEqual(['Shipped', 'Building', 'Branched']);
    });
  });

  describe('⋯ menus', () => {
    it('puts Delete track in the track menu, below a separator, and labels Send ▶', async () => {
      const { container } = await mount();
      const head = container.querySelector<HTMLElement>('.pw-track-head[data-track="Building"]')!;
      const send = head.querySelector<HTMLElement>('.pw-track-factory:not([data-one-agent])')!;
      expect(send.textContent?.trim()).toBe('Send ▶');
      expect(send.closest('.pw-menu')).toBeNull();

      const del = head.querySelector<HTMLButtonElement>('.pw-track-delete')!;
      const menu = del.closest<HTMLElement>('.pw-menu')!;
      expect(menu).not.toBeNull();
      expect(menu.hidden).toBe(true);
      expect(del.previousElementSibling?.tagName).toBe('HR');
      expect(del.textContent).toBe('Delete track…');

      const kebab = head.querySelector<HTMLElement>('.pw-kebab')!;
      kebab.click();
      expect(menu.hidden).toBe(false);
      expect(kebab.getAttribute('aria-expanded')).toBe('true');
      // Opening the menu doesn't fold the track it sits in.
      expect(head.closest('.pw-track')?.classList.contains('collapsed')).toBe(false);
      document.body.click();
      expect(menu.hidden).toBe(true);
    });

    it('has no bare × or one-click status button on a feature', async () => {
      const { container } = await mount();
      const row = container.querySelector<HTMLElement>('[data-feature="f-333333"]')!;
      expect(row.querySelector('button.pw-status')).toBeNull();
      expect([...row.querySelectorAll('button')].some((b) => b.textContent?.trim() === '×')).toBe(false);
      const items = [...row.querySelectorAll<HTMLElement>('.pw-menu .pw-menu-item')].map((b) => b.textContent?.trim());
      expect(items).toEqual(['Mark in progress', 'Mark done', 'Mark blocked', 'Rename…', 'Remove…']);
    });

    it('sets the picked status, with the revision of the file the feature lives in', async () => {
      const { container } = await mount();
      container.querySelector<HTMLElement>('[data-feature="f-333333"] .pw-set-status[data-status="done"]')!.click();
      const patch = await vi.waitFor(() => {
        const call = calls.find((c) => c.url === '/api/projects/feature' && c.init?.method === 'PATCH');
        expect(call).toBeDefined();
        return call;
      });
      expect(JSON.parse(String(patch?.init?.body))).toEqual({ cwd: CWD, revision: 'r1', id: 'f-333333', status: 'done' });
    });

    it("offers no Remove on a branched track's feature", async () => {
      const { container } = await mount();
      const row = container.querySelector<HTMLElement>('[data-feature="f-555555"]')!;
      expect(row.querySelector('.pw-delete')).toBeNull();
      expect(row.querySelector('.pw-rename')).not.toBeNull();
    });
  });

  describe('factory status', () => {
    it('shows a pill on the track and its features that opens the unit on the board', async () => {
      const opened: (string | undefined)[] = [];
      const { ws, container } = await mount(opened);
      expect(container.querySelector('.pw-factory-status')).toBeNull();

      ws.onFactorySummary(summary([unit({})]));
      const trackPill = container.querySelector<HTMLElement>('.pw-track-head[data-track="Building"] .pw-factory-status')!;
      expect(trackPill.textContent?.trim()).toBe('build');
      expect(trackPill.dataset.unitKey).toBe('c:\\p\\demo|track:Building');

      const pillOf = (id: string) => container.querySelector<HTMLElement>(`[data-feature="${id}"] .pw-factory-status`);
      expect(pillOf('f-222222')).toBeNull(); // done in the unit: the row says so already
      expect(pillOf('f-333333')?.textContent?.trim()).toBe('build');
      expect(pillOf('f-444444')?.textContent?.trim()).toBe('queued');

      trackPill.click();
      pillOf('f-444444')!.click();
      expect(opened).toEqual(['c:\\p\\demo|track:Building', 'c:\\p\\demo|track:Building']);
      // The pill sits in the heading: clicking it opens the board, never folds the track.
      expect(container.querySelector('.pw-track-head[data-track="Building"]')?.closest('.pw-track')?.classList.contains('collapsed')).toBe(false);
    });

    it('opens the board from Open factory →', async () => {
      const opened: (string | undefined)[] = [];
      const { container } = await mount(opened);
      container.querySelector<HTMLElement>('.pw-open-factory')!.click();
      expect(opened).toEqual([undefined]);
    });

    it('ages in place: the minute ticking over never re-renders over a half-typed title', async () => {
      const { ws, container } = await mount();
      const parked = (minutes: number) =>
        summary([unit({ column: 'running', status: 'parked', step: 'verify', needsYou: true, updatedAt: new Date(Date.now() - minutes * 60_000).toISOString() })]);
      ws.onFactorySummary(parked(5));
      const pill = container.querySelector<HTMLElement>('.pw-track-head[data-track="Building"] .pw-factory-status')!;
      expect(pill.textContent).toContain('5m');
      container.querySelector<HTMLInputElement>('.pw-add-title')!.value = 'half-typed';
      ws.onFactorySummary(parked(6));
      expect(container.querySelector<HTMLInputElement>('.pw-add-title')?.value).toBe('half-typed');
      expect(pill.textContent).toContain('6m');
      expect(container.querySelector('[data-feature="f-444444"] .pw-factory-status')?.textContent).toBe('queued');
    });

    it('does not re-render the board for a push that changes nothing it shows', async () => {
      const { ws, container } = await mount();
      ws.onFactorySummary(summary([unit({})]));
      const input = container.querySelector<HTMLInputElement>('.pw-add-title')!;
      input.value = 'half-typed';
      ws.onFactorySummary(summary([unit({ tokens: 999 })]));
      expect(container.querySelector<HTMLInputElement>('.pw-add-title')?.value).toBe('half-typed');
    });
  });
});

describe('unitPill', () => {
  it('names where a unit is: waiting on you, parked, queued, merged', () => {
    expect(unitPill(unit({ column: 'review', needsYou: true, reviewer: 'you', updatedAt: new Date(Date.now() - 8 * 3600_000).toISOString() })))
      .toMatchObject({ label: 'in review · waiting on you · 8h', tone: 'you' });
    expect(unitPill(unit({ column: 'running', needsYou: true, status: 'parked', step: 'verify', updatedAt: '' })).label).toBe(
      'parked at verify · waiting on you'
    );
    expect(unitPill(unit({ column: 'ready', runState: 'queued' }))).toMatchObject({ label: 'queued', tone: 'wait' });
    expect(unitPill(unit({ column: 'ready', waitsFor: ['f-999999'] })).label).toBe('waiting on f-999999');
    expect(unitPill(unit({ column: 'running', runState: 'queued', queuePos: 2 })).label).toBe('waiting for a seat · #2');
    expect(unitPill(unit({ column: 'done' }))).toMatchObject({ label: 'merged', tone: 'done' });
  });
});
