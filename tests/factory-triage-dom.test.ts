// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FactoryBoardView } from '../src/client/factory-board.js';
import { triageGroupLabel, triageGroups, UNDO_MS } from '../src/client/factory-triage.js';
import type { FactoryBoard, FactoryBoardUnit, FactoryFiled } from '../src/shared/protocol.js';

/**
 * Triage on the board (project/factory-triage-list.md): the column folded into counts
 * by source, the grouped list with its filters, the drawer that steps through it, and
 * the undo. fetch is a fake whose board drops an item once its triage action arrives.
 */

const DOM = `
  <main id="main-content">
    <div id="factory-board-view" class="hidden">
      <span id="factory-board-status"></span>
      <div id="factory-board-body"></div>
      <div id="factory-drawer-backdrop" class="hidden" data-fb="close"></div>
      <aside id="factory-drawer" class="hidden"></aside>
      <div id="factory-undo" class="hidden" role="status"></div>
    </div>
  </main>`;

const CWD = 'C:\\p\\alpha';

function filed(unitId: string, over: Partial<FactoryFiled> = {}): FactoryFiled {
  return {
    source: 'review',
    severity: 'nice',
    file: 'src/net/fetch.ts',
    line: 42,
    duplicates: [],
    reporters: [{ featureId: 'f-x', source: over.source ?? 'review', fromFeatures: [], unitId, stage: 'review', runId: null, sessionId: null, sessionName: null, at: '2026-12-10T20:24:00.000Z' }],
    ...over,
  };
}

function item(id: string, f: FactoryFiled | null, filedDetail: string | null = null, over: Partial<FactoryBoardUnit> = {}): FactoryBoardUnit {
  return {
    key: id, projectCwd: CWD, projectName: 'alpha', unitId: id, isTrack: false, trackName: 'Inbox', title: `Title of ${id}`, featureIds: [id],
    column: 'intake', status: 'open', step: 'triage', needsYou: true, reviewer: null, escalated: false, triage: true, reason: null, features: [],
    waitsFor: [], mergeId: null, mergeStatus: null, tokens: 0, modelTier: null, stalled: null, heartbeatAt: null, updatedAt: '2026-12-10T20:24:00.000Z',
    claim: null, lane: null, split: null, workflowSteps: [], filed: f, resolution: null, runState: null, queuePos: null,
    runModel: null, small: false, smallFullChecks: null, park: null, since: null, blockerNote: null,
    ...over,
    detail: {
      parkReason: null, verdict: null, questions: [], hasSummary: false, worktreePath: null, branch: null, baseBranch: null, lastCommit: null,
      links: [], reportBlocking: false, reportGate: [], reportsSince: null, filedDetail, filedContext: [], filedImages: [], filedMergedImages: [],
    },
  } as FactoryBoardUnit;
}

/** Two reviews, a lane's find and Add work; f-dup1 and f-dup2 (another source) repeat each other. */
const ITEMS = (): FactoryBoardUnit[] => [
  item('f-a1', filed('track:Search')),
  item('f-a2', filed('track:Search')),
  item('f-dup2', filed('track:Search', { duplicates: ['f-dup1'] })),
  item('f-lane', filed('lane:Search:2', { source: 'discovered', severity: null, file: null, line: null })),
  item('f-dup1', filed('f-esc', { severity: 'important', duplicates: ['f-dup2'] }), 'The worktree keeps `MERGE_HEAD`.\n\n- Land refuses it'),
];

let units: FactoryBoardUnit[];
let posts: { url: string; body: { action?: string }; keepalive: boolean }[];
let refuse: string | null;
let view: FactoryBoardView;
const drawer = () => document.getElementById('factory-drawer')!;
const undo = () => document.getElementById('factory-undo')!;
const column = () => document.querySelector<HTMLElement>('[data-column="triage"]')!;
const flush = async () => {
  for (let i = 0; i < 8; i++) await vi.advanceTimersByTimeAsync(0);
};
async function click(selector: string, within: ParentNode = document) {
  const el = within.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`no ${selector}`);
  el.click();
  await flush();
}
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const rows = () => [...document.querySelectorAll<HTMLElement>('.fb-trow')].map((r) => r.dataset.unitKey);
const pager = () => text(drawer().querySelector('.fb-pager > span'));
const openId = () => text(drawer().querySelector('h3')).replace('Title of ', '');
const action = (a: string) => click(`[data-fb="triage"][data-action="${a}"]`, drawer());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  localStorage.clear();
  document.body.innerHTML = DOM;
  units = ITEMS();
  posts = [];
  refuse = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body as string);
        posts.push({ url, body, keepalive: init.keepalive === true });
        if (refuse) return new Response(JSON.stringify({ error: refuse }), { status: 409 });
        const id = url.split('/').pop();
        if (['accept', 'backlog', 'dismiss', 'resolve'].includes(body.action)) units = units.filter((u) => u.unitId !== id);
        return new Response('{}', { status: 200 });
      }
      const board = {
        units, merges: [], backlog: [], counts: { running: 0, reviewing: 0, needsYou: units.length, merging: 0, done: 0 },
        dispatch: { started: true, paused: null, capped: {}, seats: 3, running: 0, pause: null }, seats: { used: 0, total: 3, waiting: [], holders: [] },
        limits: [], tokensToday: 0, tokensTodayByModel: [], since: '2026-12-11T00:00:00.000Z',
      } as unknown as FactoryBoard;
      const report = { since: '2026-12-11T00:00:00.000Z', landed: [], stalls: [], tokens: [], totalTokens: 0 };
      return new Response(JSON.stringify(url.startsWith('/api/factory/board') ? board : report), { status: 200 });
    })
  );
  view = new FactoryBoardView({ takeMainArea: vi.fn(), returnToMain: vi.fn(), syncOverlay: vi.fn() });
  view.attach();
});
afterEach(() => {
  view.hide();
  vi.useRealTimers();
});

async function openList() {
  await view.show();
  await flush();
  await click('[data-fb="triage-list"]');
}

describe('the Triage column', () => {
  it('folds into counts by source that add up to its header, a line per severity, and no cards', async () => {
    await view.show();
    await flush();
    expect(text(column().querySelector('h3'))).toBe('Triage 5');
    expect([...column().querySelectorAll('.fb-tri li')].map((li) => [...li.children].map((c) => c.textContent))).toEqual([
      // f-dup2 folds under f-dup1, the more severe of the two.
      ['Review of f-esc', '2'],
      ['Review of Search', '2'],
      ['Search lane 2', '1'],
    ]);
    expect([...column().querySelectorAll('.fb-sev')].map((s) => s.textContent)).toEqual(['1 Important', '3 Nice']);
    expect(column().querySelector('[data-unit-key]')).toBeNull();
    expect(text(column())).not.toMatch(/groups|items|duplicate/);
  });

  it('says so when nothing waits', async () => {
    units = [];
    await view.show();
    await flush();
    expect(text(column())).toBe('Triage 0 Nothing to triage.');
  });
});

describe('a bug report (project/bug-reporter.md)', () => {
  const BUG = () => {
    const u = item('f-bug', filed('', { source: 'bug', severity: null, file: null, line: null }), 'It *jumps*\n- <b>not markup</b>');
    u.detail.filedContext = [{ label: 'View', value: 'Factory board' }];
    u.detail.filedImages = ['2026-a', '2026-b'];
    return u;
  };

  it('has its own group, whose rows say how many images came with it', async () => {
    units = [...ITEMS(), BUG()];
    await openList();
    const group = [...document.querySelectorAll('.fb-tg')].find((g) => text(g.querySelector('h4')).startsWith('Bug reports'))!;
    expect(text(group)).toBe('Bug reports 1 BugTitle of f-bug2 images');
  });

  it('opens over the list with the description as written, its images and its context', async () => {
    units = [...ITEMS(), BUG()];
    await view.showInTriage('f-bug');
    await flush();
    expect(document.querySelector('.fb-tl')).not.toBeNull();
    expect(text(drawer().querySelector('.fb-tri-head'))).toContain('Bug reports · alpha');
    expect(drawer().querySelector('.fb-tri-report')!.textContent).toBe('It *jumps*\n- <b>not markup</b>');
    const cwd = encodeURIComponent(CWD);
    expect([...drawer().querySelectorAll<HTMLAnchorElement>('.fb-imgs a')].map((a) => a.getAttribute('href'))).toEqual([
      `/api/factory/items/f-bug/images/2026-a?cwd=${cwd}`,
      `/api/factory/items/f-bug/images/2026-b?cwd=${cwd}`,
    ]);
    expect(text(drawer().querySelector('.br-ctx dl'))).toBe('ViewFactory board');
    expect([...drawer().querySelectorAll('.fb-acts button')].map(text)).toEqual(['Accept', 'Auto', 'Quick', 'Full', 'Backlog', 'Resolve…', 'Dismiss']);
  });

  it('shows the images of a merged duplicate apart from its own, under that duplicate’s id and title', async () => {
    const u = BUG();
    u.detail.filedMergedImages = [{ featureId: 'f-dupe', title: 'Input hidden', images: ['2026-c'] }];
    units = [...ITEMS(), u];
    await view.showInTriage('f-bug');
    await flush();
    const groups = [...drawer().querySelectorAll('.fb-imgs')].map((g) => [...g.querySelectorAll<HTMLElement>('a')].map((a) => a.dataset.image));
    expect(groups).toEqual([['2026-a', '2026-b'], ['2026-c']]);
    expect([...drawer().querySelectorAll('.fb-sec-head h4')].map(text)).toContain('Images from merged f-dupe Input hidden');
  });

  it.each([
    ['intake', null],
    ['intake', 'Seen on the board.'],
    ['discovered', 'Seen on the board.'],
    ['bug', null],
  ] as const)('shows the own images of an item filed as %s with detail %s', async (source, detail) => {
    const u = item('f-own', filed('', { source, severity: null, file: null, line: null }), detail);
    u.detail.filedImages = ['2026-a'];
    units = [u];
    await view.showInTriage('f-own');
    await flush();
    expect([...drawer().querySelectorAll<HTMLElement>('.fb-imgs a')].map((a) => a.dataset.image)).toEqual(['2026-a']);
    if (detail) expect(text(drawer().querySelector('.fb-tri-body'))).toBe(detail);
  });

  it('shows them on an item that is no bug report and has no detail', async () => {
    const u = item('f-plain', filed('', { source: 'intake', severity: null, file: null, line: null }));
    u.detail.filedMergedImages = [{ featureId: 'f-dupe', title: 'Input hidden', images: ['2026-c'] }];
    units = [u];
    await view.showInTriage('f-plain');
    await flush();
    expect(drawer().querySelector('.fb-imgs a')!.getAttribute('href')).toBe(`/api/factory/items/f-plain/images/2026-c?cwd=${encodeURIComponent(CWD)}`);
  });
});

describe('the triage list', () => {
  it('groups rows by source, the worst first, with a duplicate group as one ×N row and its ids on hover', async () => {
    await openList();
    expect([...document.querySelectorAll('.fb-tg h4')].map(text)).toEqual(['Review of f-esc 2', 'Review of Search 2', 'Search lane 2 1']);
    expect(rows()).toEqual(['f-dup1', 'f-a1', 'f-a2', 'f-lane']);
    const badge = document.querySelector<HTMLElement>('.fb-trow .fb-dup')!;
    expect([badge.textContent, badge.title]).toEqual(['×2', 'f-dup1, f-dup2']);
    expect(text(document.querySelector('[data-unit-key="f-a1"] code'))).toBe('fetch.ts:42');
    expect(document.querySelector('.fb-columns')).toBeNull();
    await click('[data-fb="triage-board"]');
    expect(document.querySelector('.fb-columns')).not.toBeNull();
  });

  it('filters to the important and to the ×N ones', async () => {
    units.push(item('f-b1', filed('f-other', { severity: 'critical' })));
    await openList();
    await click('[data-filter="important"]');
    expect(rows()).toEqual(['f-b1', 'f-dup1']);
    expect(document.querySelector('[data-filter="important"]')!.getAttribute('aria-pressed')).toBe('true');
    await click('[data-filter="dup"]');
    expect(rows()).toEqual(['f-dup1']);
    await click('[data-filter="all"]');
    expect(rows()).toHaveLength(5);
  });

  it('never repeats an item, even when a payload lists it as its own duplicate', () => {
    const self = item('f-me', filed('f-x', { duplicates: ['f-me'] }));
    expect(triageGroups([self]).flatMap((g) => g.rows).map((r) => r.members.length)).toEqual([1]);
  });

  it('keeps the same source of two projects apart', () => {
    const other = item('f-a1', filed('track:Search'), null, { key: 'beta|f-a1', projectCwd: 'C:\\p\\beta', projectName: 'beta' });
    expect(triageGroups([item('f-a1', filed('track:Search')), other]).map((g) => [g.label, g.projectName, g.count])).toEqual([
      ['Review of Search', 'alpha', 1],
      ['Review of Search', 'beta', 1],
    ]);
  });

  it('names the project only when there are several, with its parent folder when two share a name', async () => {
    await openList();
    expect(document.querySelector('.fb-tg h4 .fb-path')).toBeNull();
    units.push(item('f-n1', filed('track:Search'), null, { key: 'n1', projectCwd: 'C:\\q\\alpha' }));
    view.onSummary();
    await flush();
    expect(new Set([...document.querySelectorAll('.fb-tg h4 .fb-path')].map(text))).toEqual(new Set(['p/alpha', 'q/alpha']));
  });

  it('names a source by its unit, its session, or you', () => {
    expect(triageGroupLabel(filed('f-x', { source: 'intake' }))).toBe('Added by you');
    const bySession = filed('', { source: 'discovered' });
    bySession.reporters[0].sessionName = 'builder';
    expect(triageGroupLabel(bySession)).toBe('builder');
    // A row from before units were recorded.
    const old = filed('', { source: 'discovered' });
    expect(triageGroupLabel(old)).toBe('An agent');
    old.reporters[0].fromFeatures = ['f-old'];
    expect(triageGroupLabel(old)).toBe('Found on f-old');
  });
});

describe('the triage drawer', () => {
  it('defaults to Auto and sends no size with it', async () => {
    await view.show('f-a1');
    await flush();
    expect(drawer().querySelector('[data-size="auto"]')!.getAttribute('aria-pressed')).toBe('true');
    await action('accept');
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await flush();
    expect(posts.at(-1)!.body).toEqual({ cwd: CWD, action: 'accept' });
  });

  it.each([['small', 'Quick'], ['normal', 'Full']])('sends the size %s with an accept delayed by the Undo toast', async (size, label) => {
    await view.show('f-a1');
    await flush();
    await click(`[data-size="${size}"]`, drawer());
    expect(text(drawer().querySelector('[data-size][aria-pressed="true"]'))).toBe(label);
    await action('accept');
    expect(posts).toEqual([]);
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await flush();
    expect(posts).toMatchObject([{ url: '/api/factory/triage/f-a1', body: { cwd: CWD, action: 'accept', size } }]);
  });

  it('offers the sizes next to Release for a held item, and sends the choice', async () => {
    units = [item('f-held', filed('', { source: 'intake' }), null, { held: true } as Partial<FactoryBoardUnit>)];
    await view.show('f-held');
    await flush();
    await click('[data-size="small"]', drawer());
    await action('accept');
    expect(posts).toMatchObject([{ url: '/api/factory/triage/f-held', body: { cwd: CWD, action: 'accept', size: 'small' } }]);
  });

  it('shows the body, the file and a dated time, with no status chip and no explanation line', async () => {
    await openList();
    await click('[data-unit-key="f-dup1"]');
    expect(text(drawer().querySelector('.fb-tri-head .fb-path'))).toBe('Review of f-esc · alpha');
    expect(drawer().querySelector('.fb-tri-body code')!.textContent).toBe('MERGE_HEAD');
    expect(drawer().querySelector('.fb-tri-file')!.textContent).toBe('src/net/fetch.ts:42');
    expect(text(drawer().querySelector('.fb-chips .fb-chip'))).toMatch(/10.* · \d\d:24$/);
    expect(text(drawer())).not.toMatch(/your call|needs triage|likely|similar|its line is deleted/i);
  });

  it('lists only the other items in the ×N block, with Merge secondary and Accept the one primary', async () => {
    await view.show('f-dup1');
    await flush();
    expect([...drawer().querySelectorAll('.fb-tri-dups li')].map(text)).toEqual(['f-dup2 Title of f-dup2']);
    expect([...drawer().querySelectorAll('.btn-primary')].map(text)).toEqual(['Accept']);
    expect(drawer().querySelector('[data-action="dismiss"]')!.classList.contains('fb-danger')).toBe(true);
    await action('merge');
    expect(posts.at(-1)).toMatchObject({ url: '/api/factory/triage/f-dup1', body: { cwd: CWD, action: 'merge' } });
    await action('separate');
    expect(posts.at(-1)).toMatchObject({ url: '/api/factory/triage/f-dup1', body: { cwd: CWD, action: 'separate' } });
  });

  it('steps through the list with ‹ › without closing, and stops at either end', async () => {
    await openList();
    await click('[data-unit-key="f-dup1"]');
    const step = (n: number) => drawer().querySelector<HTMLButtonElement>(`[data-step="${n}"]`)!;
    expect([pager(), step(-1).disabled]).toEqual(['1 of 4', true]);
    await click('[data-step="1"]', drawer());
    expect([pager(), openId()]).toEqual(['2 of 4', 'f-a1']);
    expect(document.querySelector('.fb-trow.open')!.getAttribute('data-unit-key')).toBe('f-a1');
    expect((document.activeElement as HTMLElement).dataset.step).toBe('1');
    await click('[data-step="1"]', drawer());
    await click('[data-step="1"]', drawer());
    expect([pager(), openId(), step(1).disabled]).toEqual(['4 of 4', 'f-lane', true]);
    await click('[data-step="-1"]', drawer());
    expect(openId()).toBe('f-a2');
  });

  it('walks only the filtered rows', async () => {
    await openList();
    await click('[data-filter="dup"]');
    await click('[data-unit-key="f-dup1"]');
    expect(pager()).toBe('1 of 1');
  });
});

describe('settling an item', () => {
  it('Dismiss goes on to the next item, sends nothing while Undo shows, and Undo puts it back', async () => {
    await openList();
    await click('[data-unit-key="f-a1"]');
    await action('dismiss');
    expect(text(undo())).toBe('Dismissed f-a1Undo');
    expect([openId(), pager()]).toEqual(['f-a2', '2 of 3']);
    expect(rows()).not.toContain('f-a1');
    // A pushed board still holds it: it stays out.
    view.onSummary();
    await flush();
    expect(rows()).not.toContain('f-a1');
    await click('[data-fb="undo"]');
    expect(openId()).toBe('f-a1');
    expect(rows()).toContain('f-a1');
    expect(undo().classList.contains('hidden')).toBe(true);
    await vi.advanceTimersByTimeAsync(UNDO_MS * 2);
    expect(posts).toEqual([]);
  });

  it('sends the dismiss once the toast goes', async () => {
    await view.show('f-a1');
    await flush();
    await action('dismiss');
    await vi.advanceTimersByTimeAsync(UNDO_MS - 1);
    expect(posts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(posts).toEqual([{ url: '/api/factory/triage/f-a1', body: { cwd: CWD, action: 'dismiss' }, keepalive: false }]);
    expect(undo().classList.contains('hidden')).toBe(true);
    expect(text(column().querySelector('h3'))).toBe('Triage 4');
  });

  it('sends the one before when the next is settled, and closes after the last', async () => {
    units = units.slice(0, 2);
    await view.show('f-a1');
    await flush();
    await action('accept');
    expect(posts).toEqual([]);
    await action('backlog');
    expect(posts.map((p) => [p.url.split('/').pop(), p.body.action])).toEqual([['f-a1', 'accept']]);
    expect(drawer().classList.contains('hidden')).toBe(true);
    expect(text(undo())).toBe('Backlogged f-a2Undo');
  });

  it('sends it when the board closes or the page goes away', async () => {
    await view.show('f-a1');
    await flush();
    await action('dismiss');
    view.hide();
    await flush();
    expect(posts).toHaveLength(1);
    await view.show('f-a2');
    await flush();
    await action('dismiss');
    window.dispatchEvent(new Event('pagehide'));
    await flush();
    expect(posts.at(-1)).toMatchObject({ url: '/api/factory/triage/f-a2', keepalive: true });
  });

  it('puts a refused item back and says why', async () => {
    refuse = 'the project is busy';
    await openList();
    await click('[data-unit-key="f-a1"]');
    await action('dismiss');
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await flush();
    expect(rows()).toContain('f-a1');
    expect(text(document.querySelector('.fb-notice.error'))).toBe('f-a1: the project is busy');
  });

  it('a dismissed duplicate leaves the ×N of the other, and is sent before a merge', async () => {
    units.push(item('f-dup3', filed('track:Search', { duplicates: ['f-dup1', 'f-dup2'] })));
    for (const u of units) if (u.unitId === 'f-dup1' || u.unitId === 'f-dup2') u.filed!.duplicates.push('f-dup3');
    await view.show('f-dup3');
    await flush();
    await action('dismiss');
    // Its place is its own group's row.
    expect(openId()).toBe('f-dup1');
    expect(text(drawer().querySelector('.fb-tri-dups'))).not.toContain('f-dup3');
    await action('merge');
    expect(posts.map((p) => [p.url.split('/').pop(), p.body.action])).toEqual([['f-dup3', 'dismiss'], ['f-dup1', 'merge']]);
  });

  it('Resolve goes on to the next item', async () => {
    await view.show('f-a1');
    await flush();
    await click('[data-view="resolve"]', drawer());
    drawer().querySelector<HTMLInputElement>('input')!.value = 'fixed in 61d487e';
    await click('[data-fb="resolve"]', drawer());
    expect(posts.at(-1)!.body).toEqual({ cwd: CWD, action: 'resolve', note: 'fixed in 61d487e' });
    expect(openId()).toBe('f-a2');
    expect(text(drawer().querySelector('.fb-notice'))).toBe('Resolved f-a1: fixed in 61d487e');
  });
});

describe('held items beside ordinary ones (project/factory-stuck-and-hold.md)', () => {
  const heldItem = (id = 'f-held') => item(id, filed('', { source: 'intake', severity: null, file: null, line: null }), null, { held: true, needsYou: false });
  beforeEach(() => {
    units.push(heldItem());
  });

  it('is a card above the folded counts, and in none of them', async () => {
    await view.show();
    await flush();
    expect(text(column().querySelector('h3'))).toBe('Triage 5 · 1 held');
    expect([...column().children].map((c) => c.className.split(' ')[0])).toEqual(['', 'fb-card', 'fb-tri']);
    expect([...column().querySelectorAll<HTMLElement>('[data-unit-key]')].map((c) => c.dataset.unitKey)).toEqual(['f-held']);
    expect(text(column().querySelector('.fb-tri'))).not.toContain('Added by you');
    expect(text(document.querySelector('.fb-needs'))).toContain('5 to triage');
  });

  it('shows alone, without an empty fold under it', async () => {
    units = [heldItem()];
    await view.show();
    await flush();
    expect(column().querySelector('.fb-card.held')).not.toBeNull();
    expect(column().querySelector('.fb-tri, .fb-col-empty')).toBeNull();
  });

  it('is in no row, filter or ‹ › step of the list', async () => {
    // Even if a payload named it as a duplicate or gave it a severity.
    Object.assign(units.at(-1)!.filed!, { severity: 'critical', duplicates: ['f-dup1'] });
    await openList();
    expect(text(document.querySelector('.fb-tl-head h3'))).toBe('Triage 5');
    for (const f of ['important', 'dup', 'all']) {
      await click(`[data-filter="${f}"]`);
      expect(rows()).not.toContain('f-held');
    }
    await click('[data-unit-key="f-dup1"]');
    expect(pager()).toBe('1 of 4');
  });

  it('Release is its one primary action, sent at once with nothing to undo', async () => {
    await view.show('f-held');
    await flush();
    expect(drawer().querySelector('.fb-pager')).toBeNull();
    expect(text(drawer())).toContain('Nothing runs until you release it.');
    expect([...drawer().querySelectorAll('.btn-primary')].map(text)).toEqual(['Release']);
    await action('accept');
    expect(posts).toEqual([{ url: '/api/factory/triage/f-held', body: { cwd: CWD, action: 'accept' }, keepalive: false }]);
    expect(undo().classList.contains('hidden')).toBe(true);
  });

  it('Dismiss can be undone, and goes back to the board, not on to an ordinary item', async () => {
    await view.show('f-held');
    await flush();
    await action('dismiss');
    expect(drawer().classList.contains('hidden')).toBe(true);
    expect(column().querySelector('.fb-card.held')).toBeNull();
    expect(posts).toEqual([]);
    await click('[data-fb="undo"]');
    expect(openId()).toBe('f-held');
    expect(column().querySelector('.fb-card.held')).not.toBeNull();
  });

  it('merging an ordinary duplicate group names only its own items', async () => {
    await view.show('f-dup1');
    await flush();
    expect([...drawer().querySelectorAll('.fb-tri-dups li')].map(text)).toEqual(['f-dup2 Title of f-dup2']);
    await action('merge');
    expect(posts).toHaveLength(1);
    expect(column().querySelector('.fb-card.held')).not.toBeNull();
  });
});
