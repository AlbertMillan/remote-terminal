// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FactoryBoardView, hasDecision, needsYouList } from '../src/client/factory-board.js';
import { renderRuns } from '../src/client/factory-metrics.js';
import { ageText, pauseBarText } from '../src/client/factory-status.js';
import type { FactoryBoard, FactoryBoardUnit, FactoryDispatchState, FactoryRunMetrics, FactoryUnitMetrics } from '../src/shared/protocol.js';

/**
 * Park history on the board (project/factory-park-history.md): each card's status
 * line, the drawer's failure line with Retry (and no Decision tab) for a failure park,
 * the Runs tab's failed row, and the header's Pause switch and bar. fetch is a fake.
 */

const DOM = `
  <main id="main-content">
    <div id="factory-board-view" class="hidden">
      <span id="factory-board-status"></span>
      <div id="factory-board-body"></div>
      <div id="factory-drawer-backdrop" class="hidden" data-fb="close"></div>
      <aside id="factory-drawer" class="hidden"></aside>
    </div>
  </main>`;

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
    stalled: null,
    heartbeatAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    claim: null,
    lane: null,
    split: null,
    workflowSteps: ['shape', 'mockup', 'implement', 'verify', 'self-review', 'fix', 'summary', 'review', 'review-fix', 'merge'],
    runModel: null,
    small: false,
    smallFullChecks: null,
    filed: null,
    resolution: null,
    runState: 'working',
    queuePos: null,
    park: null,
    since: null,
    blockerNote: null,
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

const RUNNING = unit('f-run', { step: 'implement', since: ago(12) });
const WAITING = unit('f-wait', {
  column: 'ready', status: 'open', step: null, runState: 'between', waitsFor: ['f-xzkuyw'], since: ago(6 * 24 * 60 + 5), blockerNote: 'f-xzkuyw not started',
});
const YOURS = unit('f-esc', {
  column: 'review', status: 'parked', step: 'review', needsYou: true, reviewer: 'you', escalated: true, runState: 'yourCall',
  reason: 'review: escalated: touches auth', since: ago(8 * 60 + 3),
  park: { kind: 'review-escalated', failure: false, step: 'review', detail: null, file: null, since: ago(8 * 60 + 3) },
  detail: { parkReason: 'review: escalated: touches auth' } as FactoryBoardUnit['detail'],
});
const FAILED = unit('track:Code factory', {
  isTrack: true, title: 'Code factory', trackName: 'Code factory', featureIds: ['f-a1', 'f-a2'],
  workflowSteps: ['features', 'verify', 'self-review', 'fix', 'summary', 'review', 'review-fix', 'next-feature', 'merge'],
  column: 'review', status: 'parked', step: 'review', needsYou: true, reviewer: 'you', runState: 'yourCall',
  reason: 'review failed: claude exited with code 3221225794: ', since: ago(111),
  park: { kind: 'failed-launch', failure: true, step: 'review', detail: 'killed at logoff (0xC0000142)', file: null, since: ago(111) },
  detail: { parkReason: 'review failed: claude exited with code 3221225794: ' } as FactoryBoardUnit['detail'],
});

const DISPATCH: FactoryDispatchState = { started: true, paused: null, capped: {}, seats: 3, running: 1, pause: null };

function board(over: Partial<FactoryBoard> = {}): FactoryBoard {
  return {
    units: [RUNNING, WAITING, YOURS, FAILED],
    backlog: [],
    merges: [],
    counts: { running: 1, reviewing: 0, needsYou: 2, merging: 0, done: 0 },
    dispatch: DISPATCH,
    seats: { used: 1, total: 3, waiting: [], holders: ['f-run'] },
    limits: [],
    tokensToday: 0,
    tokensTodayByModel: [],
    since: new Date().toISOString(),
    ...over,
  };
}

function run(runId: number, step: string, over: Partial<FactoryRunMetrics> = {}): FactoryRunMetrics {
  return {
    runId,
    step,
    featureId: null,
    model: 'claude-opus-5-5',
    startedAt: ago(200 - runId * 10),
    endedAt: ago(195 - runId * 10),
    durationMs: 5 * 60_000,
    running: false,
    calls: 10,
    tokens: { input: 1000, output: 2000, cacheRead: 9000, cacheWrite: 5000 },
    costUsd: 1.18,
    unpriced: false,
    startContext: 17_000,
    peakContext: 96_000,
    sessionMode: 'fresh',
    queuedMinutes: 0,
    failure: null,
    ...over,
  };
}

const METRICS: FactoryUnitMetrics = {
  unitId: 'track:Code factory',
  runs: [
    run(1, 'review'),
    run(2, 'review-fix'),
    run(3, 'review', { calls: 0, costUsd: 0, durationMs: 0, startContext: null, peakContext: null, failure: { kind: 'failed-launch', detail: 'killed at logoff (0xC0000142)' } }),
  ],
  totals: { runs: 3, costUsd: 2.35, costInResumedSessionUsd: 0, coldCostUsd: 0, peakContext: 96_000, unpriced: false },
  checks: [],
  steps: [{ step: 'review', runCount: 2, sentBackCount: 0 }],
};

let posts: { url: string; body: unknown }[];
let replies: Record<string, unknown>;
let view: FactoryBoardView;
const flush = () => new Promise((r) => setTimeout(r, 0));
const drawer = () => document.getElementById('factory-drawer')!;
const card = (key: string) => document.querySelector<HTMLElement>(`[data-unit-key="${key}"]`)!;

beforeEach(() => {
  // The board shows a "since you last looked" report from the second visit on.
  localStorage.clear();
  document.body.innerHTML = DOM;
  posts = [];
  replies = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push({ url, body: JSON.parse(init.body as string) });
      const path = url.split('?')[0];
      const body = path in replies ? replies[path] : path === '/api/factory/board' ? board() : path === '/api/factory/metrics' ? METRICS : { ok: true };
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
  view = new FactoryBoardView({ takeMainArea: vi.fn(), returnToMain: vi.fn(), syncOverlay: vi.fn() });
  view.attach();
});

describe('card status line', () => {
  it('running: the step and how long it has run, in the running colour', async () => {
    await view.show();
    await flush();
    const st = card('f-run').querySelector('.fb-st')!;
    expect(st.classList.contains('run')).toBe(true);
    expect(st.querySelector('.fb-st-text')!.textContent).toBe('implement · 12m');
    // The step bar's names are on hover only.
    expect(card('f-run').querySelector('.fb-steps i.now')!.getAttribute('title')).toBe('implement');
  });

  it('waiting on another item: what it waits for, the age, and a sub-line only when the blocker is not moving', async () => {
    await view.show();
    await flush();
    const c = card('f-wait');
    expect(c.querySelector('.fb-st')!.classList.contains('wait')).toBe(true);
    expect(c.querySelector('.fb-st-icon')!.textContent).toBe('◷');
    expect(c.querySelector('.fb-st-text')!.textContent).toBe('after f-xzkuyw · 6d');
    expect(c.querySelector('.fb-line-sub')!.textContent).toBe('f-xzkuyw not started');
  });

  it('a moving blocker gets no sub-line', async () => {
    replies['/api/factory/board'] = board({ units: [{ ...WAITING, blockerNote: null }] });
    await view.show();
    await flush();
    expect(card('f-wait').querySelector('.fb-line-sub')).toBeNull();
  });

  it('waiting on you: no reason text on the card, the age keeps counting', async () => {
    await view.show();
    await flush();
    const c = card('f-esc');
    expect(c.querySelector('.fb-st')!.classList.contains('you')).toBe(true);
    expect(c.querySelector('.fb-st-text')!.textContent).toBe('waiting on you · 8h');
    expect(c.textContent).not.toContain('auth');
  });

  it("a failure park: ✕ didn't start, with no exit code or button on the card", async () => {
    await view.show();
    await flush();
    const c = card('track:Code factory');
    expect(c.querySelector('.fb-st')!.classList.contains('bad')).toBe(true);
    expect(c.querySelector('.fb-st-icon')!.textContent).toBe('✕');
    expect(c.querySelector('.fb-st-text')!.textContent).toBe("didn't start · 1h51m");
    expect(c.textContent).not.toContain('0xC0000142');
    expect(c.querySelector('button:not(.fb-hit):not(.fb-copy)')).toBeNull();
  });

  it('a stuck park names the file it is stuck on, and nothing but "stuck" when no finding named one', async () => {
    const stuck = (file: string | null) => ({
      ...YOURS, since: ago(30),
      park: { kind: 'stuck' as const, failure: false, step: 'review', detail: null, file, since: ago(30) },
    });
    replies['/api/factory/board'] = board({ units: [stuck('src\\queue/merge_queue.rs')] });
    await view.show();
    await flush();
    const line = () => card('f-esc').querySelector('.fb-st')!;
    expect(line().classList.contains('bad')).toBe(true);
    expect(line().querySelector('.fb-st-icon')!.textContent).toBe('⟳');
    expect(line().querySelector('.fb-st-text')!.textContent).toBe('stuck · merge_queue.rs');
    replies['/api/factory/board'] = board({ units: [stuck(null)] });
    await view.load();
    await flush();
    expect(line().querySelector('.fb-st-text')!.textContent).toBe('stuck · 30m');
  });

  it('ages read as the mockup does', () => {
    const now = Date.parse('2026-12-11T12:00:00Z');
    const back = (min: number) => new Date(now - min * 60_000).toISOString();
    expect([ageText(back(12), now), ageText(back(111), now), ageText(back(8 * 60), now), ageText(back(6 * 24 * 60), now)]).toEqual(['12m', '1h51m', '8h', '6d']);
  });
});

describe('with the trimmed board (main)', () => {
  it('the id stays alone on top and the status line is the one line under the title', async () => {
    await view.show();
    await flush();
    const kids = [...card('f-run').children].map((el) => el.className.split(' ')[0]);
    expect(kids).toEqual(['fb-hit', 'fb-src', 'fb-title', 'fb-st', 'fb-steps', 'fb-card-foot']);
  });

  it("a merge verify's block is the single status line while it runs", async () => {
    const merge = {
      id: 'mq-1', projectCwd: CWD, projectName: 'alpha', kind: 'factory', title: 'M', branch: 'b', status: 'running', detail: null,
      conflictPaths: [], featureIds: ['f-run'], mergeSha: null, updatedAt: ago(5),
      verify: {
        command: 'npm test', running: true, startedAt: ago(4), timeoutMs: 0, timeoutLastPassMs: null, timeoutMultiplier: null,
        passed: null, failed: null, expected: null, runningFile: null, failures: [], output: '', flaky: [],
        steps: [{ command: 'npm test', status: 'running', startedAt: ago(4), durationMs: null, passed: null, failed: null, rerunFiles: null }],
      },
    } as unknown as FactoryBoard['merges'][number];
    replies['/api/factory/board'] = board({ units: [{ ...RUNNING, column: 'merging', runState: 'between', mergeId: 'mq-1', mergeStatus: 'running', step: 'merge' }], merges: [merge] });
    await view.show();
    await flush();
    expect(card('f-run').querySelector('.fb-vf-st')!.textContent).toBe('npm test · 4m');
    expect(card('f-run').querySelector('.fb-st')).toBeNull();
  });

  it('needs you counts failure parks, not waits on a blocker, and Next goes by when each parked', async () => {
    // Both were written to just now; only the park start says which waited longer.
    await view.show();
    await flush();
    expect(document.querySelector('.fb-needs-you')!.textContent).toBe('2 need you');
    expect(needsYouList(board())).toEqual([
      { kind: 'unit', key: 'f-esc' },
      { kind: 'unit', key: 'track:Code factory' },
    ]);
  });

  it("the brief's wait counts from the park, not the unit's last update", async () => {
    await view.show('f-esc');
    await flush();
    await flush();
    expect(drawer().querySelector('.fb-why-line')!.textContent).toContain('waiting 8h 3m');
  });
});

describe('failure park drawer', () => {
  it('shows the failure line with Retry above the tabs, and no Decision tab', async () => {
    await view.show('track:Code factory');
    await flush();
    await flush();
    expect(hasDecision(FAILED)).toBe(false);
    expect(hasDecision(YOURS)).toBe(true);
    const line = drawer().querySelector('.fb-failline')!;
    expect(line.textContent).toContain("Review didn't start · killed at logoff (0xC0000142)");
    const retry = line.querySelector<HTMLButtonElement>('[data-fb="retry"]')!;
    expect(retry.textContent).toBe('↻ Retry review');
    expect(retry.className).toContain('btn-secondary');
    // Before the tab bar, so every tab shows it.
    const nav = drawer().querySelector('.fb-tabnav')!;
    expect(line.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...nav.querySelectorAll('[role="tab"]')].map((t) => t.textContent)).toEqual(['Overview', 'Runs']);
    expect(drawer().querySelector('[data-fb="approve"]')).toBeNull();
    // The stepper says what happened under the step, not a count.
    const stepped = drawer().querySelector('.fb-stepper li.fail')!;
    expect(stepped.textContent).toContain("didn't start");

    drawer().querySelector<HTMLElement>('[data-tab="runs"]')!.click();
    await flush();
    expect(drawer().querySelector('.fb-failline [data-fb="retry"]')).not.toBeNull();
    // The failed row links to the server log filtered to this unit.
    const log = drawer().querySelector<HTMLAnchorElement>('.fb-runfail a')!;
    expect(log.textContent).toBe('↗');
    expect(log.getAttribute('href')).toBe('/api/factory/log?unit=track%3ACode%20factory&features=f-a1%2Cf-a2');
  });

  it('Retry releases the unit with no outcome and closes the drawer', async () => {
    await view.show('track:Code factory');
    await flush();
    await flush();
    drawer().querySelector<HTMLElement>('[data-fb="retry"]')!.click();
    await flush();
    await flush();
    expect(posts).toEqual([{ url: '/api/factory/items/f-a1/release', body: { cwd: CWD } }]);
    expect(drawer().classList.contains('hidden')).toBe(true);
  });

  it('a review waiting on you still opens on Decision, with no failure line', async () => {
    await view.show('f-esc');
    await flush();
    await flush();
    expect(drawer().querySelector('.fb-failline')).toBeNull();
    expect(drawer().querySelector('[data-tab="decision"]')).not.toBeNull();
  });
});

describe('Runs tab', () => {
  it('says why a run failed in a few words instead of 0 · — · $0.00, and keeps the rest', () => {
    const el = document.createElement('div');
    el.innerHTML = renderRuns(METRICS, undefined).value;
    const failed = el.querySelector('.fb-runfail')!;
    expect(failed.textContent!.trim()).toBe("✕ didn't start · 0xC0000142");
    expect(failed.getAttribute('title')).toBe('killed at logoff (0xC0000142)');
    expect(el.textContent).not.toContain('$0.00');
    // Today's tiles and columns stay.
    expect([...el.querySelectorAll('.fb-th')].map((t) => t.textContent)).toEqual(['Start', 'Step', 'Min', 'Tokens', 'Cost', 'Context in → peak']);
    expect(el.querySelectorAll('.fb-ctx').length).toBe(2);
  });
});

describe('pause', () => {
  it('the header switch reads Running and pauses on a click', async () => {
    await view.show();
    await flush();
    const sw = document.querySelector<HTMLElement>('#factory-board-status [data-fb="pause"]')!;
    expect(sw.getAttribute('role')).toBe('switch');
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(sw.textContent).toBe('Running');
    expect(document.querySelector('.fb-pausebar')).toBeNull();
    sw.click();
    await flush();
    await flush();
    expect(posts).toEqual([{ url: '/api/factory/pause', body: { paused: true } }]);
  });

  it('paused: the bar says what still runs, then safe to shut down; the switch resumes', async () => {
    const finishBy = new Date(Date.now() + 12 * 60_000 + 20_000).toISOString();
    replies['/api/factory/board'] = board({ dispatch: { ...DISPATCH, paused: 'paused from the board', pause: { since: ago(1), running: 3, finishBy, safe: false } } });
    await view.show();
    await flush();
    const sw = document.querySelector<HTMLElement>('#factory-board-status [data-fb="pause"]')!;
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(sw.textContent).toBe('Paused');
    // The agents chip beside it doesn't say it a second time.
    expect(document.querySelector('.fb-agents')!.textContent!.trim()).toBe('1/3');
    expect(document.querySelector('.fb-pausebar')!.textContent).toBe("Paused. 3 running steps finish in about 12 min, then it's safe to shut down.");
    sw.click();
    await flush();
    await flush();
    expect(posts).toEqual([{ url: '/api/factory/pause', body: { paused: false } }]);

    const safe: FactoryDispatchState = { ...DISPATCH, pause: { since: ago(5), running: 0, finishBy: null, safe: true } };
    expect(pauseBarText(safe)).toBe('Paused. Safe to shut down.');
    expect(pauseBarText({ ...DISPATCH, pause: { since: ago(5), running: 1, finishBy: null, safe: false } })).toBe(
      "Paused. 1 running step finishes, then it's safe to shut down."
    );
  });
});
