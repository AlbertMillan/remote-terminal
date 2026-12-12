// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FactoryBoardView, modelName, renderMarkdown } from '../src/client/factory-board.js';
import { fixRounds, renderRuns } from '../src/client/factory-metrics.js';
import type { FactoryBoard, FactoryBoardUnit, FactoryBuildReport, FactoryRunMetrics, FactoryUnitMetrics } from '../src/shared/protocol.js';

/**
 * Board v2 (project/factory-board-v2.md): the header's seat meter, the cards, and
 * the drawer's tabs drawn from GET /api/factory/metrics. fetch is a fake.
 */

const DOM = `
  <main id="main-content">
    <div id="factory-board-view" class="hidden">
      <span id="factory-board-status"></span>
      <button data-fb="settings">Settings</button>
      <button id="factory-board-more" data-fb="more">⋯</button>
      <div id="factory-board-menu" class="hidden"></div>
      <div id="factory-board-body"></div>
      <div id="factory-drawer-backdrop" class="hidden" data-fb="close"></div>
      <aside id="factory-drawer" class="hidden"></aside>
    </div>
  </main>`;

const CWD = 'C:\\p\\alpha';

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
    step: 'fix',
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
    stalled: null,
    heartbeatAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    claim: null,
    lane: null,
    split: null,
    workflowSteps: over.isTrack
      ? ['features', 'verify', 'self-review', 'fix', 'summary', 'review', 'review-fix', 'next-feature', 'merge']
      : ['shape', 'mockup', 'implement', 'verify', 'self-review', 'fix', 'summary', 'review', 'review-fix', 'merge'],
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
  };
}

const at = (min: number) => new Date(Date.UTC(2026, 10, 29, 12, min)).toISOString();

const BOARD: FactoryBoard = {
  units: [
    unit('f-work'),
    unit('track:Search', { isTrack: true, title: 'Search', trackName: 'Search', featureIds: ['f-s1', 'f-s2'], step: 'features', modelTier: 'sonnet',
      features: [{ id: 'f-s1', title: 'Index', state: 'done' }, { id: 'f-s2', title: 'API', state: 'now' }] }),
    unit('f-esc', {
      column: 'review', status: 'parked', step: 'review', needsYou: true, reviewer: 'you', escalated: true,
      reason: 'review: escalated: touches auth/access-gate.ts',
      detail: { parkReason: 'review: escalated: touches auth/access-gate.ts', hasSummary: true } as FactoryBoardUnit['detail'],
    }),
    unit('f-tri1', {
      column: 'intake', status: 'open', step: 'triage', triage: true, needsYou: true, title: 'Name the retry limit',
      filed: {
        source: 'review', severity: 'important', file: 'src/net/fetch.ts', line: 42, duplicates: ['f-tri2'],
        reporters: [
          { featureId: 'f-tri1', source: 'review', fromFeatures: ['f-s1'], unitId: 'track:Search', stage: 'review', runId: null, sessionId: null, sessionName: null, at: at(5) },
          { featureId: 'f-tri2', source: 'discovered', fromFeatures: ['f-work'], unitId: 'f-work', stage: 'implement', runId: null, sessionId: null, sessionName: null, at: at(3) },
        ],
      },
    }),
  ],
  backlog: [
    { projectCwd: CWD, projectName: 'alpha', featureId: 'f-bk1', title: 'Cache board titles', trackName: 'Inbox', backloggedAt: at(0),
      filed: { source: 'discovered', severity: null, file: 'src/board.ts', line: null, duplicates: [], reporters: [] } },
  ],
  merges: [],
  counts: { running: 2, reviewing: 0, needsYou: 1, merging: 0, done: 0 },
  dispatch: { started: true, paused: null, capped: { [CWD]: 'five-hour window at 86%' }, seats: 3, running: 2 },
  seats: { used: 2, total: 3, waiting: [], holders: ['f-work', 'track:Search'] },
  limits: [],
  tokensToday: 10_210_000,
  tokensTodayByModel: [{ model: 'claude-opus-5-5', tokens: 10_200_000 }, { model: 'claude-haiku-5-5', tokens: 10_000 }],
  since: new Date().toISOString(),
};


function run(runId: number, step: string, startMin: number, durMin: number, over: Partial<FactoryRunMetrics> = {}): FactoryRunMetrics {
  return {
    runId,
    step,
    featureId: null,
    model: 'claude-opus-5-5',
    startedAt: at(startMin),
    endedAt: at(startMin + durMin),
    durationMs: durMin * 60_000,
    running: false,
    calls: 10,
    tokens: { input: 1000, output: 2000, cacheRead: 900_000, cacheWrite: 50_000 },
    costUsd: 1.5,
    unpriced: false,
    startContext: 40_000,
    peakContext: 120_000,
    sessionMode: 'resumed',
    queuedMinutes: 0,
    ...over,
  };
}

const METRICS: FactoryUnitMetrics = {
  unitId: 'f-work',
  runs: [
    run(1, 'implement', 0, 14, { featureId: 'f-work' }),
    run(2, 'self-review', 15, 2),
    // 55 minutes waiting for a seat before the fix.
    run(3, 'fix', 72, 12, { costUsd: 7.92, peakContext: 340_000 }),
    run(4, 'self-review', 85, 2),
  ],
  totals: { runs: 4, costUsd: 12.42, costInResumedSessionUsd: 9, coldCostUsd: 0, peakContext: 340_000, unpriced: false },
  checks: [
    { id: 11, step: 'self-review', featureId: 'f-work', runId: 2, verdict: 'changes', round: 0, stuck: false, createdAt: at(17),
      findings: [{ severity: 'important', title: 'Races the dying process', file: 'src/a.ts', line: 12, detail: 'Await the run first.' }] },
    { id: 12, step: 'self-review', featureId: 'f-work', runId: 4, verdict: 'pass', round: 1, stuck: false, createdAt: at(87), findings: [] },
  ],
  steps: [
    { step: 'implement', runCount: 1, sentBackCount: 0 },
    { step: 'self-review', runCount: 2, sentBackCount: 1 },
    { step: 'fix', runCount: 1, sentBackCount: 0 },
  ],
};

const REVIEW_METRICS: FactoryUnitMetrics = {
  ...METRICS,
  unitId: 'f-esc',
  checks: [
    { id: 21, step: 'review', featureId: 'f-esc', runId: null, verdict: 'approve', round: 0, stuck: false, createdAt: at(90),
      findings: [
        { severity: 'nice', title: 'Rename a helper', file: null, line: null, detail: '' },
        { severity: 'critical', title: 'Admits the LAN', file: 'src/auth.ts', line: 3, detail: 'The gate is skipped.' },
      ] },
  ],
};

let calls: string[];
let posts: { url: string; body: unknown }[];
let replies: Record<string, unknown>;
let host: { takeMainArea: ReturnType<typeof vi.fn>; returnToMain: ReturnType<typeof vi.fn>; syncOverlay: ReturnType<typeof vi.fn>; openSettings: ReturnType<typeof vi.fn> };
let view: FactoryBoardView;
const flush = () => new Promise((r) => setTimeout(r, 0));
const drawer = () => document.getElementById('factory-drawer')!;
async function click(selector: string, within: ParentNode = document) {
  const el = within.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`no ${selector}`);
  el.click();
  await flush();
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = DOM;
  calls = [];
  posts = [];
  replies = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(url);
      if (init?.method === 'POST') posts.push({ url, body: JSON.parse(init.body as string) });
      const path = url.split('?')[0];
      const body =
        path in replies ? replies[path]
        : path === '/api/factory/board' ? BOARD
        : path === '/api/factory/metrics' ? (url.includes('unit=f-esc') ? REVIEW_METRICS : METRICS)
        : path === '/api/factory/summary' ? { markdown: '# Summary\n- Adds `auth.allowedTags`, **on by default**' }
        : { ok: true };
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
  host = { takeMainArea: vi.fn(), returnToMain: vi.fn(), syncOverlay: vi.fn(), openSettings: vi.fn() };
  view = new FactoryBoardView(host);
  view.attach();
});

describe('the header', () => {
  it('shows agents running / at most, the other limits in its tooltip, and opens Settings', async () => {
    await view.show();
    await flush();
    const chip = document.querySelector<HTMLElement>('#factory-board-status .fb-agents')!;
    expect(chip.querySelector('b')!.textContent).toBe('2/3');
    expect(chip.title.split('\n')[0]).toBe('Agents running / at most');
    expect(chip.title).toContain('Capped by plan usage: five-hour window at 86%');
    expect([...document.querySelectorAll('#factory-board-status .fb-tok')].map((c) => [c.className, c.textContent])).toEqual([
      ['fb-chip fb-tok opus', 'Opus 5.5 · 10M'],
      ['fb-chip fb-tok haiku', 'Haiku 5.5 · 10k'],
    ]);
    await click('#factory-board-status .fb-agents');
    await click('[data-fb="settings"]');
    expect(host.openSettings).toHaveBeenCalledTimes(2);
  });
});

describe('cards', () => {
  it('carry a status dot, a short status, a step bar, the model and a copy icon with no id text', async () => {
    await view.show();
    await flush();
    const card = document.querySelector<HTMLElement>('[data-unit-key="f-work"]')!;
    expect(card.querySelector('.fb-dot')!.className).toBe('fb-dot working');
    // The park-history status line: the step (and its age, when the server sends `since`).
    expect(card.querySelector('.fb-st-text')!.textContent).toBe('fix');
    expect(card.querySelectorAll('.fb-steps i').length).toBe(10);
    expect(card.querySelector('.fb-steps i.now')!.getAttribute('title')).toBe('fix');
    // Opus is the default model: no chip for it (board trims).
    expect(card.querySelector('.fb-model')).toBeNull();
    const copy = card.querySelector<HTMLElement>('.fb-copy')!;
    expect(copy.dataset.copy).toBe('f-work');
    expect(copy.textContent!.trim()).toBe('');
    const track = document.querySelector<HTMLElement>('[data-unit-key="track:Search"] .fb-copy')!;
    expect(track.dataset.copy).toBe('track:Search f-s1 f-s2');
    // Escalation reads as a wait on you; why is in the drawer, never on the card (park history).
    expect(document.querySelector('[data-unit-key="f-esc"] .fb-st-text')!.textContent).toBe('waiting on you');
  });

  it('copies without opening the drawer', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await view.show();
    await flush();
    await click('[data-unit-key="f-work"] .fb-copy');
    expect(writeText).toHaveBeenCalledWith('f-work');
    expect(drawer().classList.contains('hidden')).toBe(true);
    expect(document.querySelector('.fb-notice')!.textContent).toBe('Copied f-work');
  });
});

describe('the drawer', () => {
  it('closes on Escape even after a click left the focus outside the board, but not while Settings is open', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="settings-modal"></div>');
    await view.show('f-work');
    await flush();
    await click('[data-fb="tab"][data-tab="runs"]', drawer());
    (document.activeElement as HTMLElement | null)?.blur();
    const esc = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    esc();
    expect(drawer().classList.contains('hidden')).toBe(false);
    document.getElementById('settings-modal')!.classList.add('hidden');
    esc();
    expect(drawer().classList.contains('hidden')).toBe(true);
  });

  it('fetches the metrics when it opens, not on a board push', async () => {
    await view.show();
    await flush();
    await click('[data-unit-key="f-work"] .fb-hit');
    await flush();
    const metricsCalls = () => calls.filter((c) => c.startsWith('/api/factory/metrics')).length;
    expect(metricsCalls()).toBe(1);
    view.onSummary();
    await flush();
    await flush();
    expect(metricsCalls()).toBe(1);
    expect(document.getElementById('factory-drawer-backdrop')!.classList.contains('hidden')).toBe(false);
  });

  it('Overview: a stepper with run counts and sent-back marks, then fix rounds newest first', async () => {
    await view.show('f-work');
    await flush();
    await flush();
    const steps = [...drawer().querySelectorAll('.fb-stepper li')].map((li) => `${li.className}:${li.querySelector('.fb-sd')!.textContent}`);
    expect(steps).toEqual([
      'done:✓', 'skipped:–', 'done:✓', 'done:✓', 'back:2', 'now:1', 'todo:·', 'todo:·', 'todo:·', 'todo:·',
    ]);
    expect(drawer().querySelector('.fb-stepper .back small')!.textContent).toBe('sent back ×1');
    const rounds = [...drawer().querySelectorAll('.fb-round')];
    expect(rounds.map((r) => r.querySelector('.fb-verd')!.textContent)).toEqual(['pass', 'changes']);
    // The round that sent it back starts open, with what followed.
    expect(rounds[1].classList.contains('open')).toBe(true);
    expect(rounds[1].textContent).toContain('→ fix 12m · $7.92');
    expect(rounds[1].querySelector('.fb-finding')!.textContent).toContain('src/a.ts:12');
    await click('.fb-round.back .fb-round-head', drawer());
    expect(drawer().querySelector('.fb-round.back')!.classList.contains('open')).toBe(false);
  });

  it('Runs: totals, a row per run with the waits between, and no session mode', async () => {
    await view.show('f-work');
    await flush();
    await click('[data-fb="tab"][data-tab="runs"]', drawer());
    const text = drawer().querySelector('.fb-tabbody')!.textContent!;
    expect(text).toContain('$12.42');
    expect(text).toContain('Agent time');
    expect([...drawer().querySelectorAll('.fb-gap')].map((g) => g.textContent)).toEqual(['55m waiting']);
    expect(drawer().querySelectorAll('.fb-ctx i.grow.over').length).toBe(1);
    expect(text).not.toMatch(/resumed|fresh|cold/);
    expect(text).toContain('implement');
  });

  it('Decision: opens first on an escalated review, findings by severity, the summary with inline markdown', async () => {
    await view.show('f-esc');
    await flush();
    await flush();
    expect(drawer().querySelector('.fb-tab.on')!.textContent).toBe('Decision');
    expect([...drawer().querySelectorAll('.fb-findings .fb-sev')].map((s) => s.textContent)).toEqual(['Critical', 'Nice']);
    expect(drawer().querySelector('.fb-brief-verdict')!.textContent).toBe('Approve2 open findings');
    expect(drawer().querySelector('.fb-md li code')!.textContent).toBe('auth.allowedTags');
    expect(drawer().querySelector('.fb-md li b')!.textContent).toBe('on by default');
    expect(drawer().querySelector('[data-fb="approve"]')).not.toBeNull();
  });
});

describe('runs of a track', () => {
  it('name the feature a features run worked on in place of the step', () => {
    const html = renderRuns(
      { ...METRICS, runs: [run(1, 'features', 0, 14, { featureId: 'f-s1' })] },
      undefined
    ).value;
    expect(html).toContain('<span class="fb-mono">f-s1</span>');
  });
});

describe('helpers', () => {
  it('renders inline code and bold, escaped, and leaves an unclosed marker as typed', () => {
    expect(renderMarkdown('Use `a<b>` and **bold** and __also__ then **open').value).toBe(
      '<p>Use <code>a&lt;b&gt;</code> and <b>bold</b> and <b>also</b> then **open</p>'
    );
  });

  it('says who sent a check back: the check itself, or you after an approve', () => {
    const m: FactoryUnitMetrics = {
      ...METRICS,
      runs: [run(1, 'review', 0, 2), run(2, 'review-fix', 10, 9)],
      checks: [{ id: 1, step: 'review', featureId: null, runId: 1, verdict: 'approve', round: 0, stuck: false, createdAt: at(2), findings: [] }],
    };
    expect(fixRounds(m)[0]).toMatchObject({ sentBack: true, after: 'you sent it back → review-fix 9m · $1.50' });
  });
});

describe('triage', () => {
  it('shows what a reopened item ran before under its decision', async () => {
    await view.show('f-tri1');
    await flush();
    expect(drawer().querySelector('[data-fb="triage"][data-action="accept"]')!.textContent).toBe('Accept');
    expect(drawer().textContent).toContain('Earlier runs');
  });

  it('merges a duplicate group from the drawer, after listing who reported it', async () => {
    await view.show('f-tri1');
    await flush();
    const lines = [...drawer().querySelectorAll('.fb-reports li')].map((li) => [...li.children].slice(1).map((c) => c.textContent));
    expect(lines).toEqual([
      ['review · Search · review', 'f-tri1'],
      ['filed by an agent · f-work · implement', 'f-tri2'],
    ]);
    expect(drawer().textContent).toContain('src/net/fetch.ts:42');
    expect(drawer().querySelector('.fb-dhead .fb-path')!.textContent).toBe('Review of Search · alpha');
    expect(drawer().querySelector<HTMLElement>('.fb-dhead .fb-copy')!.dataset.copy).toBe('f-tri1 f-tri2');
    await click('[data-fb="triage"][data-action="merge"]', drawer());
    expect(posts.at(-1)).toEqual({ url: '/api/factory/triage/f-tri1', body: { cwd: CWD, action: 'merge' } });
  });

  it('opens the backlog from the column header and sends an item on, or back to triage', async () => {
    await view.show();
    await flush();
    // Backlog moved from the Triage header into the header's ⋯ menu (board trims).
    expect(document.querySelector('[data-column="triage"] [data-fb="open-backlog"]')).toBeNull();
    await click('[data-fb="more"]');
    expect(document.querySelector('#factory-board-menu [data-fb="open-backlog"]')!.textContent).toBe('Backlog (1)');
    await click('#factory-board-menu [data-fb="open-backlog"]');
    expect(drawer().querySelector('.fb-backlog li b')!.textContent).toBe('Cache board titles');
    await click('[data-fb="backlog-item"][data-action="send"]', drawer());
    expect(posts.at(-1)).toEqual({ url: '/api/factory/backlog/f-bk1', body: { cwd: CWD, action: 'send' } });
    await click('[data-fb="backlog-item"][data-action="triage"]', drawer());
    expect(posts.at(-1)).toEqual({ url: '/api/factory/backlog/f-bk1', body: { cwd: CWD, action: 'triage' } });
  });
});

describe('File follow-up', () => {
  it('files one finding into triage and marks it filed; a critical one has no button', async () => {
    replies['/api/factory/followups'] = [{ index: 0, featureId: 'f-new111', filed: true }];
    await view.show('f-esc');
    await flush();
    await flush();
    const rows = () => [...drawer().querySelectorAll('.fb-findings li')];
    expect(rows()[0].querySelector('[data-fb="file-followup"]')).toBeNull();
    await click('.fb-findings [data-fb="file-followup"]', drawer());
    expect(posts.at(-1)).toEqual({
      url: '/api/factory/followups',
      body: { cwd: CWD, from: ['f-esc'], unitId: 'f-esc', stage: 'review', items: [{ title: 'Rename a helper', severity: 'nice' }] },
    });
    // Only open findings stay listed: the filed one moves to the line under them.
    expect(rows().map((r) => r.querySelector('b')!.textContent)).toEqual(['Admits the LAN']);
    expect(drawer().querySelector('.fb-filed')!.textContent).toBe('✓ Filed to triage: f-new111');
  });

  it('files every non-critical finding, at most five per request', async () => {
    const many: FactoryUnitMetrics = {
      ...REVIEW_METRICS,
      checks: [
        {
          ...REVIEW_METRICS.checks[0],
          findings: Array.from({ length: 7 }, (_, i) => ({ severity: 'important' as const, title: `Finding ${i}`, file: 'a.ts', line: i + 1, detail: 'd' })),
        },
      ],
    };
    replies['/api/factory/metrics'] = many;
    let n = 0;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const u = String(url);
      calls.push(u);
      const path = u.split('?')[0];
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body as string) as { items: unknown[] };
        posts.push({ url: u, body });
        return new Response(JSON.stringify(body.items.map((_x, index) => ({ index, featureId: `f-fu${n++}`, filed: true }))), { status: 200 });
      }
      return new Response(JSON.stringify(path === '/api/factory/metrics' ? many : path === '/api/factory/board' ? BOARD : { markdown: '' }), { status: 200 });
    });
    await view.show('f-esc');
    await flush();
    await flush();
    await click('[data-fb="file-followup"][data-index="all"]', drawer());
    await flush();
    const filed = posts.filter((p) => p.url === '/api/factory/followups').map((p) => (p.body as { items: unknown[] }).items.length);
    expect(filed).toEqual([5, 2]);
    expect(drawer().querySelector('.fb-filed')!.textContent).toBe(`✓ Filed to triage: ${Array.from({ length: 7 }, (_, i) => `f-fu${i}`).join(', ')}`);
    expect(drawer().querySelector('.fb-findings')).toBeNull();
    expect(drawer().querySelector('[data-index="all"]')).toBeNull();
  });
});

describe('seats (Factory seats payload)', () => {
  const seated = (): FactoryBoard => ({
    ...BOARD,
    units: BOARD.units.map((u) =>
      u.key === 'f-work'
        ? { ...u, runState: 'working', queuePos: null }
        : u.key === 'track:Search'
          ? { ...u, status: 'in_progress', runState: 'queued', queuePos: 1 }
          : u
    ),
    seats: { used: 1, total: 1, waiting: ['track:Search'], holders: ['f-work'] },
    limits: [
      { key: 'seats', label: 'Seats', value: 1, used: 1, settingPath: 'factory.seats.total', limiting: true },
      { key: 'pauseWhenParked', label: 'Pause when parked', value: 15, used: 2, settingPath: 'factory.limits.pauseWhenParked', limiting: false },
      { key: 'fiveHourCapPct', label: '5-hour window', value: 85, used: 40, settingPath: 'factory.limits.fiveHourCapPct', limiting: false },
    ],
  });

  it('the agents chip says how many wait and who waits behind whom', async () => {
    replies['/api/factory/board'] = seated();
    await view.show();
    await flush();
    const meter = document.querySelector<HTMLElement>('.fb-agents')!;
    expect(meter.classList.contains('waiting')).toBe(true);
    expect(meter.querySelector('b')!.textContent).toBe('1/1');
    expect(meter.textContent).toContain('· 1 waiting');
    expect(meter.title).toContain('Search waiting behind Unit f-work.');
    expect(meter.title).toContain('Pause when parked: 2 of 15');
    expect(meter.title).toContain('5-hour window: 40% of 85%');
  });

  it('cards take their dot from runState and their place in line from queuePos', async () => {
    replies['/api/factory/board'] = seated();
    await view.show();
    await flush();
    const card = (key: string) => document.querySelector<HTMLElement>(`[data-unit-key="${key}"]`)!;
    expect(card('f-work').querySelector('.fb-dot')!.className).toBe('fb-dot working');
    expect(card('track:Search').querySelector('.fb-dot')!.className).toBe('fb-dot queued');
    expect(card('track:Search').querySelector('.fb-st-text')!.textContent).toBe('Queued #1 · features');
  });

  it('the In progress header counts a unit waiting on another item as waiting, not verifying', async () => {
    const between = { column: 'running', status: 'in_progress', runState: 'between' } as const;
    const header = async (units: FactoryBoardUnit[]) => {
      replies['/api/factory/board'] = { ...BOARD, units };
      await view.show();
      await flush();
      return [...document.querySelectorAll('.fb-col > h3')].find((h) => h.textContent!.includes('In progress'))!.textContent!.replace(/\s+/g, ' ');
    };
    const waiting = unit('f-wait', { ...between, status: 'open', waitsFor: ['f-work'] });
    expect(await header([unit('f-work'), waiting])).toContain('1 working · 1 waiting');
    expect(await header([unit('f-work'), waiting])).not.toContain('verifying');
    expect(await header([unit('f-check', between)])).toContain('1 verifying');
  });
});

describe('escalation', () => {
  it('puts every reason on the brief\'s why line; the card only says it waits on you', async () => {
    const reason = 'review: escalated: touches auth / migrations; 9 assumptions';
    replies['/api/factory/board'] = {
      ...BOARD,
      units: BOARD.units.map((u) => (u.key === 'f-esc' ? { ...u, reason, detail: { ...u.detail, parkReason: `${reason}\n\nReviewer: approve` } } : u)),
    };
    await view.show('f-esc');
    await flush();
    await flush();
    expect(drawer().querySelector('.fb-why-line span')!.textContent).toBe('touches auth / migrations · 9 assumptions');
    expect(document.querySelector('[data-unit-key="f-esc"] .fb-st-text')!.textContent).toBe('waiting on you');
  });
});

describe('escalation brief (project/factory-escalation-brief.md)', () => {
  const AREAS = {
    range: 'main...HEAD',
    totalLines: 760,
    totalFiles: 9,
    areas: [
      { area: 'src/server/factory', lines: 400, files: 4, other: false },
      { area: 'tests', lines: 300, files: 4, other: false },
      { area: 'project', lines: 60, files: 1, other: false },
    ],
  };
  const parkedAt = new Date(Date.now() - (8 * 60 + 12) * 60_000).toISOString();
  const escalated = (): FactoryBoard => ({
    ...BOARD,
    units: BOARD.units.map((u) =>
      u.key === 'f-esc'
        ? { ...u, updatedAt: parkedAt, detail: { ...u.detail, parkReason: 'review: escalated: Diff over 600 lines\n\nReviewer: approve' } }
        : u
    ),
  });

  it("an escalated unit's Decision tab shows why, the verdict, open findings only, areas and one primary button", async () => {
    replies['/api/factory/board'] = escalated();
    replies['/api/factory/areas'] = AREAS;
    replies['/api/factory/followups'] = [{ index: 0, featureId: 'f-new333', filed: true }];
    await view.show('f-esc');
    await flush();
    await flush();
    await flush();
    const d = drawer();
    expect(d.querySelector('.fb-tab.on')!.textContent).toBe('Decision');
    // 1. why and how long, on one line, first in the tab.
    const why = d.querySelector('.fb-tabbody')!.firstElementChild!;
    expect(why.className).toBe('fb-why-line');
    expect(why.textContent).toBe('Diff over 600 lines' + 'waiting 8h 12m');
    // 2. the reviewer: verdict first, then the open findings.
    const heads = [...d.querySelectorAll('.fb-tabbody .fb-sec-head h4')].map((h) => h.textContent);
    expect(heads.slice(0, 2)).toEqual(['Reviewer', 'Changed']);
    expect(d.querySelector('.fb-brief-verdict b')!.textContent).toBe('Approve');
    expect(d.querySelectorAll('.fb-findings li').length).toBe(2);
    await click('.fb-findings [data-fb="file-followup"]', d);
    expect([...drawer().querySelectorAll('.fb-findings li b')].map((b) => b.textContent)).toEqual(['Admits the LAN']);
    expect(drawer().querySelector('.fb-brief-verdict')!.textContent).toBe('Approve1 open finding');
    // 3. changed, by area with line counts; the raw diff a button away.
    expect(calls.some((c) => c.startsWith('/api/factory/areas?') && c.includes('unit=f-esc'))).toBe(true);
    const rows = [...drawer().querySelectorAll('.fb-areas li')].map((li) => [...li.children].slice(0, 2).map((c) => c.textContent));
    expect(rows).toEqual([['src/server/factory', '400'], ['tests', '300'], ['project', '60']]);
    expect(drawer().querySelector<HTMLElement>('.fb-areas li .fb-area-bar i')!.style.width).toBe('100%');
    expect(drawer().textContent).toContain('760 lines · 9 files');
    expect(drawer().querySelector('.fb-sec-head [data-view="diff"]')).not.toBeNull();
    // 4. one primary action, then Send back… and Ask an agent.
    const acts = drawer().querySelector('.fb-tabbody > .fb-acts')!;
    expect(acts.querySelectorAll('.btn-primary').length).toBe(1);
    expect(drawer().querySelectorAll('.fb-tabbody .btn-primary').length).toBe(1);
    expect([...acts.querySelectorAll('button')].map((b) => b.textContent!.trim()).slice(0, 3)).toEqual(['Approve', 'Send back…', 'Ask an agent']);
    // The worker's summary stays, below the brief.
    expect(acts.nextElementSibling!.textContent).toBe("Worker's report");
  });

  it('Ask an agent opens a briefed session and leaves the board for its terminal', async () => {
    const openSession = vi.fn();
    view = new FactoryBoardView({ ...host, openSession });
    view.attach();
    replies['/api/factory/board'] = escalated();
    replies['/api/factory/areas'] = AREAS;
    replies['/api/factory/items/f-esc/ask'] = { sessionId: 's-ask', name: 'Ask: Unit f-esc', unitId: 'f-esc' };
    await view.show('f-esc');
    await flush();
    await flush();
    await click('[data-fb="ask-agent"]', drawer());
    expect(posts.at(-1)).toEqual({ url: '/api/factory/items/f-esc/ask', body: { cwd: CWD } });
    expect(openSession).toHaveBeenCalledWith('s-ask');
  });

  it('says why the areas are missing rather than drawing none', async () => {
    replies['/api/factory/board'] = escalated();
    vi.mocked(fetch).mockImplementation(async (url) => {
      const u = String(url);
      calls.push(u);
      const path = u.split('?')[0];
      if (path === '/api/factory/areas') return new Response(JSON.stringify({ error: 'This unit has no worktree yet' }), { status: 404 });
      const body = path === '/api/factory/board' ? escalated() : path === '/api/factory/metrics' ? REVIEW_METRICS : { markdown: '' };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    await view.show('f-esc');
    await flush();
    await flush();
    await flush();
    expect(drawer().querySelector('.fb-areas')).toBeNull();
    expect(drawer().textContent).toContain('This unit has no worktree yet');
  });
});

describe('code-review fixes', () => {
  it('a fix after a self-review pass (verify failed) is no send-back, yours or the check\'s', () => {
    const m: FactoryUnitMetrics = {
      ...METRICS,
      runs: [run(1, 'self-review', 0, 2), run(2, 'fix', 5, 8)],
      checks: [{ id: 1, step: 'self-review', featureId: null, runId: 1, verdict: 'pass', round: 0, stuck: false, createdAt: at(2), findings: [] }],
    };
    expect(fixRounds(m)[0]).toMatchObject({ sentBack: false, after: '→ fix 8m · $1.50' });
  });

  it('a queued card marks its current step on the bar and in the stepper, with its place in line', async () => {
    replies['/api/factory/board'] = {
      ...BOARD,
      units: BOARD.units.map((u) => (u.key === 'f-work' ? { ...u, status: 'in_progress', runState: 'queued', queuePos: 2 } : u)),
    };
    await view.show('f-work');
    await flush();
    await flush();
    const bar = [...document.querySelectorAll('[data-unit-key="f-work"] .fb-steps i')].map((i) => i.className);
    expect(bar[5]).toBe('next');
    expect(drawer().querySelector('.fb-stepper .next small')!.textContent).toBe('queued #2 · Opus');
  });

  it('files follow-ups from the feature the review checked, not every feature of the track', async () => {
    replies['/api/factory/followups'] = [{ index: 0, featureId: 'f-new222', filed: true }];
    replies['/api/factory/metrics'] = {
      ...REVIEW_METRICS,
      checks: [{ ...REVIEW_METRICS.checks[0], featureId: 'f-s2' }],
    };
    replies['/api/factory/board'] = {
      ...BOARD,
      units: BOARD.units.map((u) => (u.key === 'f-esc' ? { ...u, isTrack: true, unitId: 'track:Esc', featureIds: ['f-s1', 'f-s2'] } : u)),
    };
    await view.show('f-esc');
    await flush();
    await flush();
    await click('.fb-findings [data-fb="file-followup"]', drawer());
    expect((posts.at(-1)!.body as { from: string[] }).from).toEqual(['f-s2']);
  });

  it('names a model id with a date or a context suffix', () => {
    expect(modelName('claude-opus-5-5')).toEqual({ label: 'Opus 5.5', family: 'opus' });
    expect(modelName('claude-opus-5-5[1m]')).toEqual({ label: 'Opus 5.5', family: 'opus' });
    expect(modelName('claude-haiku-4-5-20251001')).toEqual({ label: 'Haiku 4.5', family: 'haiku' });
    expect(modelName('claude-sonnet-4-20250514')).toEqual({ label: 'Sonnet 4', family: 'sonnet' });
    expect(modelName('gpt-x')).toEqual({ label: 'gpt-x', family: '' });
  });
});

describe('build reports (f-4g7aor)', () => {
  const item = (text: string, criterion: string | null = null) => ({ text, criterion });
  function report(id: number, featureId: string, over: Partial<FactoryBuildReport> = {}): FactoryBuildReport {
    return {
      id,
      step: 'implement',
      featureId,
      runId: null,
      createdAt: at(20 + id),
      summary: `Report ${id}: adds **retry** to \`fetch()\``,
      closed: [item('C1 retries on 503', 'C1')],
      openBlocking: [],
      unverified: [item('Android build not run')],
      openNote: [item('Filed f-x1 for later')],
      toReview: [],
      criteria: [
        { id: 'C1', text: 'Retries on 503', status: 'closed' },
        { id: 'C2', text: 'Stops after three tries', status: 'closed' },
      ],
      missingHeadings: [],
      blocking: false,
      ...over,
    };
  }
  const BLOCKING = report(3, 'f-work', {
    openBlocking: [item('C2 has no limit yet', 'C2')],
    criteria: [
      { id: 'C1', text: 'Retries on 503', status: 'closed' },
      { id: 'C2', text: 'Stops after three tries', status: 'open-blocking' },
      { id: 'C3', text: 'Logs each retry', status: 'unanswered' },
    ],
    blocking: true,
  });
  const gated = (over: Partial<FactoryBoardUnit> = {}) =>
    unit('f-work', {
      status: 'parked', step: 'merge', needsYou: true, runState: 'yourCall',
      reason: 'build report leaves work open (f-work: open: C2 has no limit yet)',
      ...over,
      detail: {
        parkReason: 'build report leaves work open (f-work: open: C2 has no limit yet; f-work: not answered: C3 Logs each retry); release to merge anyway',
        reportBlocking: true,
        reportGate: [3],
      } as FactoryBoardUnit['detail'],
    });

  it("Overview: each feature's newest report, Summary first, then Closed / Open·blocking / Unverified / Open·note", async () => {
    // f-work's first report is superseded by its third; f-s2 has one of its own.
    replies['/api/factory/metrics'] = { ...METRICS, reports: [report(1, 'f-work'), report(2, 'f-s2'), BLOCKING] };
    replies['/api/factory/board'] = { ...BOARD, units: BOARD.units.map((u) => (u.key === 'f-work' ? { ...u, featureIds: ['f-work', 'f-s2'] } : u)) };
    await view.show('f-work');
    await flush();
    await flush();
    const sec = drawer().querySelector<HTMLElement>('.fb-reports-sec')!;
    expect(sec.querySelector('.fb-sec-head')!.textContent).toContain('newest per feature · 1 blocking');
    const reps = [...sec.querySelectorAll<HTMLElement>('.fb-rep')];
    expect(reps.map((r) => r.dataset.report)).toEqual(['3', '2']);
    const first = reps[0];
    expect(first.classList.contains('blocking')).toBe(true);
    expect(first.querySelector('.fb-rep-flag')!.textContent).toBe('blocking');
    // The summary comes before the boxes, with its inline markdown.
    expect(first.children[1].classList.contains('fb-rep-summary')).toBe(true);
    expect(first.querySelector('.fb-rep-summary code')!.textContent).toBe('fetch()');
    const boxes = [...first.querySelectorAll<HTMLElement>('.fb-rep-box')];
    expect(boxes.map((b) => b.querySelector('b')!.textContent)).toEqual(['Closed · 1', 'Open · blocking · 2', 'Unverified · 1', 'Open · note · 1']);
    // Blocking ones are highlighted: the open item and the criterion nowhere in the report.
    expect(boxes[1].classList.contains('hot')).toBe(true);
    expect([...boxes[1].querySelectorAll('.fb-rep-item')].map((i) => i.textContent)).toEqual(['OpenC2 has no limit yet', 'Not answeredC3 Logs each retry']);
    expect(reps[1].classList.contains('blocking')).toBe(false);
    expect(reps[1].querySelector('.fb-rep-box.blocking')!.classList.contains('hot')).toBe(false);
    // The stepper, then the reports, then the fix rounds.
    const order = [...drawer().querySelectorAll('.fb-stepper, .fb-reports-sec, .fb-round')].map((e) => e.className);
    expect(order[0]).toBe('fb-stepper');
    expect(order[1]).toContain('fb-reports-sec');
    expect(order[2]).toContain('fb-round');
  });

  it("leaves out an earlier send's reports, as the gate and the card marker do", async () => {
    replies['/api/factory/metrics'] = { ...METRICS, reports: [BLOCKING, report(4, 'f-s2')] };
    replies['/api/factory/board'] = {
      ...BOARD,
      // This run state began after report 3 (at(23)) and before report 4 (at(24)).
      units: BOARD.units.map((u) => (u.key === 'f-work' ? { ...u, featureIds: ['f-work', 'f-s2'], detail: { ...u.detail, reportsSince: new Date(Date.parse(at(23)) + 30_000).toISOString() } } : u)),
    };
    await view.show('f-work');
    await flush();
    await flush();
    expect([...drawer().querySelectorAll<HTMLElement>('.fb-rep')].map((r) => r.dataset.report)).toEqual(['4']);
    expect(drawer().querySelector('.fb-reports-sec .fb-sec-head')!.textContent).not.toContain('blocking');
  });

  it('draws no report section for a unit with no reports, or a server that sends none', async () => {
    await view.show('f-work');
    await flush();
    await flush();
    expect(drawer().querySelector('.fb-stepper')).not.toBeNull();
    expect(drawer().querySelector('.fb-reports-sec')).toBeNull();
  });

  it('Decision, when the report gate parked the merge: which criteria block, and Release to merge', async () => {
    replies['/api/factory/metrics'] = { ...METRICS, reports: [report(1, 'f-work'), BLOCKING] };
    replies['/api/factory/board'] = { ...BOARD, units: BOARD.units.map((u) => (u.key === 'f-work' ? gated() : u)) };
    await view.show('f-work');
    await flush();
    await flush();
    expect(drawer().querySelector('.fb-tab.on')!.textContent).toBe('Decision');
    const body = drawer().querySelector<HTMLElement>('.fb-tabbody')!;
    expect(body.querySelector('h4')!.textContent).toBe('The build report leaves work open');
    const gate = body.querySelectorAll<HTMLElement>('.fb-gate');
    expect([...gate].map((g) => g.dataset.report)).toEqual(['3']);
    expect([...gate[0].querySelectorAll('.fb-rep-item')].map((i) => i.textContent)).toEqual(['OpenC2 has no limit yet', 'Not answeredC3 Logs each retry']);
    expect(body.querySelector('[data-fb="approve"]')).toBeNull();
    await click('[data-fb="release"]', body);
    expect(posts.at(-1)).toEqual({ url: '/api/factory/items/f-work/release', body: { cwd: CWD } });
    expect(document.querySelector('.fb-notice')!.textContent).toBe('Released to merge');
    // The Overview says why it waits and leaves the button to Decision.
    await click('[data-fb="tab"][data-tab="overview"]', drawer());
    expect(drawer().querySelector('.fb-tabbody .fb-verdict')!.textContent).toContain('Parked before merge');
    expect(drawer().querySelector('.fb-tabbody [data-fb="release"]')).toBeNull();
  });

  it('Decision falls back to the park reason while the reports are not there', async () => {
    replies['/api/factory/metrics'] = { ...METRICS, reports: [] };
    replies['/api/factory/board'] = { ...BOARD, units: BOARD.units.map((u) => (u.key === 'f-work' ? gated() : u)) };
    await view.show('f-work');
    await flush();
    await flush();
    expect(drawer().querySelector('.fb-tabbody .fb-pre')!.textContent).toContain('not answered: C3');
    expect(drawer().querySelector('.fb-tabbody [data-fb="release"]')).not.toBeNull();
  });

  it('marks a card whose newest report is blocking, and no other', async () => {
    replies['/api/factory/board'] = { ...BOARD, units: BOARD.units.map((u) => (u.key === 'f-work' ? gated() : u)) };
    await view.show();
    await flush();
    const mark = document.querySelector<HTMLElement>('[data-unit-key="f-work"] .fb-rep-mark')!;
    expect(mark.textContent).toBe('report');
    expect(mark.title).toContain('leaves work open');
    expect(document.querySelectorAll('.fb-rep-mark').length).toBe(1);
  });

  it('stacks the report boxes in one column at phone width', () => {
    const css = readFileSync(join(__dirname, '..', 'src', 'client', 'styles.css'), 'utf8');
    const phone = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
    expect(phone).toMatch(/\.fb-rep-grid \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  });
});

describe('the model chip (f-6n164m)', () => {
  it('shows the summary model during a summary run, falling back to the tier', async () => {
    replies['/api/factory/board'] = {
      ...BOARD,
      units: BOARD.units.map((u) => (u.key === 'f-work' ? { ...u, step: 'summary', modelTier: 'opus', runModel: 'haiku' } : u)),
    };
    await view.show('f-work');
    await flush();
    await flush();
    const chip = document.querySelector<HTMLElement>('[data-unit-key="f-work"] .fb-model')!;
    expect(chip.textContent).toBe('Haiku');
    expect(chip.classList.contains('haiku')).toBe(true);
    // The drawer has no model chip (board trims); the stepper names it.
    expect(drawer().querySelector('.fb-chips .fb-model')).toBeNull();
    expect(drawer().querySelector('.fb-stepper .now small')!.textContent).toBe('now · Haiku');
    // The track has no runModel (a server from before it): its tier.
    expect(document.querySelector('[data-unit-key="track:Search"] .fb-model')!.textContent).toBe('Sonnet');
  });
});
