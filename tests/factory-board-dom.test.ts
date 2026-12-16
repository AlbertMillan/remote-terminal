// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FactoryBoardView, LAST_OPENED_KEY, cancellable, joinAnswers, projectLabels, readAddResult, renderMarkdown } from '../src/client/factory-board.js';
import type { FactoryBoard, FactoryBoardUnit, FactoryMergeSummary, FactoryReport } from '../src/shared/protocol.js';
import { silenceIframePageLoads } from './helpers/happy-dom-iframe.js';

silenceIframePageLoads();

/**
 * The factory board (project/code-factory.md, f-5clssc): its columns, each
 * drawer and the route each action calls (the factory's other half's routes —
 * add, answer, triage — are mocked here like ours), Add work, and the morning
 * report. fetch is a fake; nothing reaches a server.
 */

const DOM = `
  <main id="main-content">
    <div id="terminal-container"></div>
    <div id="factory-board-view" class="hidden">
      <span id="factory-board-status"></span>
      <button data-fb="add">Add work</button>
      <button data-fb="back">Back</button>
      <div id="factory-board-body"></div>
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
    modelTier: 'sonnet',
    stalled: null,
    heartbeatAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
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
      ...over.detail,
    },
  };
}

const merge: FactoryMergeSummary = {
  id: 'mq-1',
  projectCwd: CWD,
  projectName: 'alpha',
  kind: 'item',
  title: 'Tab leaves the folder field',
  branch: 'factory/tab-f-z9le4c',
  featureIds: ['f-z9le4c'],
  status: 'parked',
  detail: 'The resolver could not settle the conflict',
  conflictPaths: ['src/client/session-manager.ts'],
  mergeSha: null,
  updatedAt: new Date().toISOString(),
  verify: null,
};

const land: FactoryMergeSummary = { ...merge, id: 'mq-2', kind: 'session-land', title: 'History search', status: 'queued', conflictPaths: [], detail: null };

const UNITS: FactoryBoardUnit[] = [
  unit('f-intake', { column: 'intake', status: 'open', step: null }),
  unit('f-triage', { column: 'intake', status: 'open', triage: true, needsYou: true, step: 'triage' }),
  unit('f-ask', {
    column: 'intake',
    status: 'parked',
    needsYou: true,
    step: 'shape',
    reason: 'shape: a question for you',
    detail: { questions: [{ id: 'q1', question: 'Keep the old title?', options: ['yes', 'no'], default: 'no' }] } as FactoryBoardUnit['detail'],
  }),
  unit('f-ready', { column: 'ready', status: 'open', waitsFor: ['f-intake'] }),
  unit('track:History search', {
    isTrack: true,
    title: 'History search',
    featureIds: ['f-h1', 'f-h2'],
    features: [
      { id: 'f-h1', title: 'Index transcripts', state: 'done' },
      { id: 'f-h2', title: 'Search API', state: 'now' },
    ],
  }),
  unit('f-agent', { column: 'review', step: 'review', reviewer: 'agent' }),
  unit('f-esc', {
    column: 'review',
    status: 'parked',
    step: 'review',
    reviewer: 'you',
    needsYou: true,
    escalated: true,
    title: 'Admit tailnet devices by tag',
    reason: 'review: escalated: touches auth/access-gate.ts',
    detail: {
      parkReason: 'review: escalated: touches auth/access-gate.ts\n\nReviewer: approve',
      verdict: 'Reviewer: approve',
      hasSummary: true,
    } as FactoryBoardUnit['detail'],
  }),
  unit('f-cap', { column: 'running', status: 'parked', step: 'fix', needsYou: true, reason: 'fix ran 2 times', detail: { parkReason: 'fix ran 2 times without settling it' } as FactoryBoardUnit['detail'] }),
  unit('f-merge', { column: 'merging', mergeId: 'mq-1', mergeStatus: 'parked', status: 'parked', needsYou: true }),
  unit('f-done', { column: 'done', status: 'done' }),
];

const BOARD: FactoryBoard = {
  units: UNITS,
  merges: [merge, land],
  counts: { running: 4, reviewing: 1, needsYou: 4, merging: 1, done: 1 },
  dispatch: { started: true, paused: null, capped: {}, seats: 3, running: 2 },
  seats: { used: 2, total: 3, waiting: [], holders: [] },
  limits: [],
  tokensToday: 1_900_000,
  since: new Date().toISOString(),
};

const REPORT: FactoryReport = {
  since: new Date(Date.now() - 10 * 3600_000).toISOString(),
  landed: [{ ...merge, id: 'mq-9', status: 'merged', mergeSha: 'abc1234def', title: 'Revive after Build & restart' }],
  stalls: [unit('f-ready', { stalled: 'ready and unclaimed for 40m with a seat free' })],
  tokens: [{ projectName: 'alpha', title: 'History search', tokens: 640_000 }],
  totalTokens: 640_000,
};

interface Call {
  url: string;
  method: string;
  body: unknown;
}

let calls: Call[];
let responses: Record<string, unknown>;
let host: { takeMainArea: ReturnType<typeof vi.fn>; returnToMain: ReturnType<typeof vi.fn>; syncOverlay: ReturnType<typeof vi.fn> };
let view: FactoryBoardView;

function respond(url: string): unknown {
  const path = url.split('?')[0];
  if (path in responses) return responses[path];
  if (path === '/api/factory/board') return BOARD;
  if (path === '/api/factory/report') return REPORT;
  if (path === '/api/factory/summary') return { markdown: '# Summary\n- New setting auth.allowedTags\n\n## Assumptions\n- Tags match exactly' };
  if (path === '/api/factory/diff') return { range: 'main...HEAD', stat: ' a.ts | 2 +-', patch: 'diff --git a/a.ts b/a.ts', truncated: false };
  if (path === '/api/projects/registry') return { registry: { projects: [{ cwd: CWD, name: 'alpha' }, { cwd: 'C:\\p\\beta' }] } };
  // The add route's real answer (server factory/intake.ts).
  if (path === '/api/factory/add') {
    return {
      features: [{ featureId: 'f-r7qq2e', title: 'Android push retries on 503', requirements: ['back off, no spam'], mockupFirst: false }],
      order: [],
    };
  }
  return { ok: true };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const drawer = () => document.getElementById('factory-drawer')!;
const click = async (selector: string, within: ParentNode = document) => {
  const el = within.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`no ${selector}`);
  el.click();
  await flush();
  await flush();
};
const lastPost = () => calls.filter((c) => c.method === 'POST').pop();

async function open(key?: string) {
  await view.show(key);
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = DOM;
  calls = [];
  responses = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      // A JSON body is parsed; a raw upload (a File) is kept as sent.
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : (init?.body ?? undefined);
      calls.push({ url, method: init?.method ?? 'GET', body });
      return new Response(JSON.stringify(respond(url)), { status: 200 });
    })
  );
  host = { takeMainArea: vi.fn(), returnToMain: vi.fn(), syncOverlay: vi.fn() };
  view = new FactoryBoardView(host);
  view.attach();
});

describe('the board', () => {
  it('takes the main area and lays the units out in six columns', async () => {
    await open();
    expect(host.takeMainArea).toHaveBeenCalled();
    expect(document.getElementById('factory-board-view')!.classList.contains('hidden')).toBe(false);
    const column = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-column="${id}"] [data-unit-key]`)].map((c) => c.dataset.unitKey);
    // Board v2: triage has its own column; shaping is in progress; whatever waits for you (a
    // question, a loop-cap park) is your call in Review; a parked merge stays in Merging.
    // Triage folds into counts (tests/factory-triage-dom.test.ts).
    expect(column('triage')).toEqual([]);
    expect(document.querySelector('[data-column="triage"] h3 em')!.textContent).toBe('1');
    expect(column('ready')).toEqual(['f-ready']);
    expect(column('progress')).toEqual(['f-intake', 'track:History search']);
    expect(column('review')).toEqual(['f-ask', 'f-agent', 'f-esc', 'f-cap']);
    expect(column('merging')).toEqual(['f-merge']);
    expect(column('done')).toEqual(['f-done']);
    expect(document.querySelector('[data-column="review"] h3')!.textContent).toContain('1 reviewing · 3 your call');
    // A session's Land has no unit: its own card in Merging.
    expect(document.querySelector('[data-column="merging"] [data-merge-card="mq-2"]')).not.toBeNull();
    expect(document.querySelector('#factory-board-status .fb-agents b')!.textContent).toBe('2/3');
  });

  it('fetches again on a pushed summary only while on screen, and Back leaves', async () => {
    await open();
    const boards = () => calls.filter((c) => c.url.startsWith('/api/factory/board')).length;
    const before = boards();
    view.onSummary();
    await flush();
    expect(boards()).toBe(before + 1);
    await click('[data-fb="back"]');
    expect(host.returnToMain).toHaveBeenCalled();
    view.onSummary();
    await flush();
    expect(boards()).toBe(before + 1);
  });
});

describe('drawers', () => {
  it('shows an escalated review with its summary page, and Approve releases it as approved', async () => {
    await open('f-esc');
    await flush();
    const text = drawer().textContent!;
    expect(drawer().querySelector('.fb-why-line')!.textContent).toContain('touches auth/access-gate.ts');
    expect(text).toContain('Reviewer: approve');
    expect(drawer().querySelector('.fb-md h4')!.textContent).toBe('Summary');
    expect(drawer().querySelector('.fb-md li')!.textContent).toBe('New setting auth.allowedTags');
    await click('[data-fb="approve"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/items/f-esc/release', method: 'POST', body: { cwd: CWD, outcome: 'approved' } });
  });

  it('requests changes with a note, which survives a pushed re-render', async () => {
    await open('f-esc');
    await click('[data-view="changes"]', drawer());
    const box = drawer().querySelector<HTMLTextAreaElement>('textarea')!;
    box.value = 'Allow tag wildcards';
    box.focus();
    view.onSummary();
    await flush();
    await flush();
    expect(drawer().querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('Allow tag wildcards');
    await click('[data-fb="send-changes"]', drawer());
    expect(lastPost()).toEqual({
      url: '/api/factory/items/f-esc/release',
      method: 'POST',
      body: { cwd: CWD, outcome: 'changes', note: 'Allow tag wildcards' },
    });
  });

  it('opens the diff', async () => {
    await open('f-esc');
    await click('[data-view="diff"]', drawer());
    await flush();
    expect(calls.some((c) => c.url.startsWith('/api/factory/diff?cwd=') && c.url.includes('unit=f-esc'))).toBe(true);
    expect(drawer().querySelector('.fb-diff')!.textContent).toBe('diff --git a/a.ts b/a.ts');
  });

  it('answers a shaping question with its default preselected', async () => {
    await open('f-ask');
    const radios = [...drawer().querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.find((r) => r.checked)?.value).toBe('no');
    expect(drawer().textContent).toContain('(default)');
    await click('[data-fb="answer"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/items/f-ask/answer', method: 'POST', body: { cwd: CWD, answer: 'no' } });
  });

  it('answers with your own words under Other', async () => {
    await open('f-ask');
    drawer().querySelector<HTMLInputElement>('input[value="__other"]')!.checked = true;
    drawer().querySelector<HTMLInputElement>('input[type="text"]')!.value = 'Only on forks';
    await click('[data-fb="answer"]', drawer());
    expect(lastPost()?.body).toEqual({ cwd: CWD, answer: 'Only on forks' });
  });

  it('triages: accept, backlog, dismiss', async () => {
    for (const action of ['accept', 'backlog', 'dismiss']) {
      await open('f-triage');
      await click(`[data-fb="triage"][data-action="${action}"]`, drawer());
      // Sent when its undo window closes, which leaving the board does (tests/factory-triage-dom.test.ts).
      view.hide();
      await flush();
      expect(lastPost()).toEqual({ url: '/api/factory/triage/f-triage', method: 'POST', body: { cwd: CWD, action } });
    }
  });

  it('resolves a triage item with a note asked for inline, refusing an empty one', async () => {
    await open('f-triage');
    await click('[data-fb="view"][data-view="resolve"]', drawer());
    const field = drawer().querySelector<HTMLInputElement>('input[data-draft="resolve:f-triage"]');
    expect(field).not.toBeNull();
    // Empty: refused here, nothing sent.
    const posts = calls.filter((c) => c.method === 'POST').length;
    await click('[data-fb="resolve"]', drawer());
    expect(calls.filter((c) => c.method === 'POST').length).toBe(posts);
    expect(drawer().querySelector('.fb-notice.error')!.textContent).toContain('Say how it was resolved');
    drawer().querySelector<HTMLInputElement>('input[data-draft="resolve:f-triage"]')!.value = ' fixed in 61d487e ';
    await click('[data-fb="resolve"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/triage/f-triage', method: 'POST', body: { cwd: CWD, action: 'resolve', note: 'fixed in 61d487e' } });
  });

  it('shows how a resolved item was closed, on its Done card and in its drawer', async () => {
    responses['/api/factory/board'] = { ...BOARD, units: [...UNITS, unit('f-fixed', { column: 'done', status: 'done', resolution: 'fixed in 61d487e' })] };
    await open('f-fixed');
    // The card stays short (board trims): the resolution is the drawer's.
    expect(document.querySelector('[data-column="done"] [data-unit-key="f-fixed"]')!.textContent).not.toContain('Resolved');
    expect(drawer().textContent).toContain('Resolved: fixed in 61d487e');
  });

  it("shows a running track's features in order, the current one marked", async () => {
    await open('track:History search');
    const items = [...drawer().querySelectorAll('.fb-flist li')].map((li) => [li.className, li.textContent!.replace(/\s+/g, ' ').trim()]);
    expect(items.map(([state]) => state)).toEqual(['done', 'now']);
    expect(items[0][1]).toContain('Index transcripts');
    expect(items[1][1]).toContain('Search API');
    // No "1 agent · Sonnet" chip: the stepper names the model.
    expect(drawer().textContent).not.toContain('1 agent');
  });

  it("shows a merge entry's park and retries it", async () => {
    await open('f-merge');
    expect(drawer().textContent).toContain('The resolver could not settle the conflict');
    expect(drawer().textContent).toContain('src/client/session-manager.ts');
    await click('[data-fb="retry-merge"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/merges/mq-1/retry', method: 'POST', body: {} });
  });

  it('releases a loop-cap park for another round, with no outcome', async () => {
    await open('f-cap');
    expect(drawer().textContent).toContain('fix ran 2 times without settling it');
    await click('[data-fb="release"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/items/f-cap/release', method: 'POST', body: { cwd: CWD } });
  });

  it('sends the optional note with Release, and clears it after', async () => {
    await open('f-cap');
    const note = drawer().querySelector<HTMLTextAreaElement>('textarea.fb-release-note')!;
    expect(note).not.toBeNull();
    note.value = '  Keep the retry count at 3.  ';
    await click('[data-fb="release"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/items/f-cap/release', method: 'POST', body: { cwd: CWD, note: 'Keep the retry count at 3.' } });
    await open('f-cap');
    expect(drawer().querySelector<HTMLTextAreaElement>('textarea.fb-release-note')?.value ?? '').toBe('');
  });

  it('cancels a parked unit after a confirm step, and Keep it backs out', async () => {
    await open('f-cap');
    await click('[data-fb="view"][data-view="cancel"]', drawer());
    expect(drawer().textContent).toContain('Cancel this item?');
    expect(drawer().textContent).toContain('Its worktree and branch are removed');
    await click('[data-fb="view"][data-view="main"]', drawer());
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    await click('[data-fb="view"][data-view="cancel"]', drawer());
    await click('[data-fb="cancel-unit"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/items/f-cap/cancel', method: 'POST', body: { cwd: CWD } });
    expect(drawer().querySelector('[data-fb="cancel-unit"]')).toBeNull();
  });

  it('offers Cancel on a parked merge, a running track and a review, never on a merge under way or claimed work', () => {
    const u = (key: string) => BOARD.units.find((x) => x.key === key)!;
    expect(cancellable(u('f-merge'))).toBe(true);
    expect(cancellable(u('f-esc'))).toBe(true);
    expect(cancellable(u('track:History search'))).toBe(true);
    expect(cancellable(u('f-triage'))).toBe(false);
    expect(cancellable(u('f-done'))).toBe(false);
    expect(cancellable({ ...u('f-merge'), mergeStatus: 'running', status: 'open' })).toBe(false);
    expect(cancellable({ ...u('f-cap'), claim: { sessionId: 's-1', sessionName: 'x', live: true } })).toBe(false);
  });

  it("shows a refusal from the server in the drawer", async () => {
    await open('f-cap');
    vi.mocked(fetch).mockImplementationOnce(async () => new Response(JSON.stringify({ error: 'f-cap is not parked' }), { status: 409 }));
    await click('[data-fb="release"]', drawer());
    expect(drawer().querySelector('.fb-notice.error')!.textContent).toBe('f-cap is not parked');
  });

  it('opens a session Land from its card', async () => {
    await open();
    await click('[data-merge-card="mq-2"]');
    expect(drawer().textContent).toContain('History search');
    expect(drawer().textContent).toContain('queued');
  });

  it('discards a parked loose merge with a reason and a confirmation, but not one a live unit waits on', async () => {
    // mq-1 belongs to the live f-merge unit: Retry merge only.
    await open('f-merge');
    expect(drawer().querySelector('[data-fb="discard-merge-ask"]')).toBeNull();

    const loose: FactoryMergeSummary = { ...land, id: 'mq-3', status: 'parked', title: 'Stale Land' };
    responses['/api/factory/board'] = { ...BOARD, merges: [merge, land, loose] };
    await open();
    await click('[data-merge-card="mq-3"]');
    await click('[data-fb="discard-merge-ask"]', drawer());
    const calls0 = calls.length;
    await click('[data-fb="discard-merge"]', drawer());
    expect(calls.length).toBe(calls0);
    expect(drawer().querySelector('.fb-notice.error')!.textContent).toContain('Say why');
    drawer().querySelector<HTMLTextAreaElement>('textarea[data-draft="discard:mq-3"]')!.value = ' refused Land ';
    await click('[data-fb="discard-merge"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/merges/mq-3/discard', method: 'POST', body: { reason: 'refused Land' } });
  });

  it('sends a verify-failed merge back to the builder with a required note, only when the server offers it', async () => {
    // Not offered (a conflict): Retry merge only.
    await open('f-merge');
    expect(drawer().querySelector('[data-fb="send-back-merge"]')).toBeNull();

    const failed: FactoryMergeSummary = { ...merge, detail: 'Verification failed: npm test', conflictPaths: [], sendBack: true };
    responses['/api/factory/board'] = { ...BOARD, merges: [failed, land] };
    await open('f-merge');
    expect(drawer().querySelector('[data-fb="retry-merge"]')).not.toBeNull();
    expect(drawer().querySelector('[data-fb="send-back-merge"]')!.textContent).toBe('Send back to the builder');
    // No note: refused here, nothing sent.
    const posts = calls.filter((c) => c.method === 'POST').length;
    await click('[data-fb="send-back-merge"]', drawer());
    expect(calls.filter((c) => c.method === 'POST').length).toBe(posts);
    expect(drawer().querySelector('.fb-notice.error')!.textContent).toContain('Say what the builder should fix');

    // A refusal shows the server's message and keeps the draft.
    drawer().querySelector<HTMLTextAreaElement>('textarea[data-draft="send-back:mq-1"]')!.value = ' Fix the sidecar test ';
    vi.mocked(fetch).mockImplementationOnce(async () => new Response(JSON.stringify({ error: 'That merge entry is no longer parked' }), { status: 409 }));
    await click('[data-fb="send-back-merge"]', drawer());
    expect(drawer().querySelector('.fb-notice.error')!.textContent).toBe('That merge entry is no longer parked');
    expect(drawer().querySelector<HTMLTextAreaElement>('textarea[data-draft="send-back:mq-1"]')!.value).toBe(' Fix the sidecar test ');

    await click('[data-fb="send-back-merge"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/merges/mq-1/send-back', method: 'POST', body: { note: 'Fix the sidecar test' } });
    // Sent: the draft is cleared.
    await open('f-merge');
    expect(drawer().querySelector<HTMLTextAreaElement>('textarea[data-draft="send-back:mq-1"]')!.value).toBe('');
  });
});

describe('merge verify (project/factory-verify-retries.md)', () => {
  const started = new Date(Date.now() - 4 * 60_000 - 12_000).toISOString();
  const verifying: FactoryMergeSummary = {
    ...merge,
    status: 'running',
    detail: null,
    conflictPaths: [],
    verify: {
      command: 'npm test',
      running: true,
      startedAt: started,
      timeoutMs: 20 * 60_000,
      timeoutLastPassMs: 580_000,
      timeoutMultiplier: 2,
      passed: 452,
      failed: 1,
      expected: 1190,
      runningFile: 'tests/server/factory/merge-queue.test.ts',
      failures: [{ file: 'tests/sidecar.test.ts', name: 'sidecar > restarts the sidecar after a crash', outsideDiff: null }],
      output: null,
      steps: [
        { command: 'npm run build', rerunFiles: null, status: 'passed', passed: null, failed: null, startedAt: started, durationMs: 130_000 },
        { command: 'npm test', rerunFiles: null, status: 'running', passed: null, failed: null, startedAt: started, durationMs: null },
      ],
      flaky: [{ file: 'tests/sidecar.test.ts', count: 5 }],
    },
  };
  const board = (m: FactoryMergeSummary): FactoryBoard => ({
    ...BOARD,
    units: UNITS.map((u) => (u.key === 'f-merge' ? { ...u, mergeStatus: m.status, status: 'in_progress', needsYou: false } : u)),
    merges: [m, land],
  });

  it('the merging card shows the command and its time, a bar, and ✓ / ✕ / ∑ counts', async () => {
    responses['/api/factory/board'] = board(verifying);
    await open();
    const card = document.querySelector<HTMLElement>('[data-unit-key="f-merge"]')!;
    expect(card.querySelector('.fb-vf-st')?.textContent).toMatch(/npm test · [45]m/);
    expect(card.querySelector('.fb-vf-pass')?.textContent).toBe('✓ 452');
    expect(card.querySelector('.fb-vf-fail')?.textContent).toBe('✕ 1');
    expect(card.querySelector('.fb-vf-total')?.textContent).toBe('∑ 1,190');
    expect(card.querySelector<HTMLElement>('.fb-vf-bar i.p')?.style.width).toBe('38.0%');
  });

  it('the merge drawer shows the Tests block: counts, the file running now, each failure with copy; steps, timeout and flaky files', async () => {
    responses['/api/factory/board'] = board(verifying);
    await open('f-merge');
    const d = drawer();
    expect(d.querySelector('.fb-vf .fb-chips')?.textContent).toMatch(/npm test · [45]m( \d+s)?⏱/);
    expect(d.querySelector('.fb-vf .fb-chips')?.textContent).toContain('⏱ 20m');
    const tests = d.querySelector('.fb-vf-tests')!;
    expect(tests.querySelector('.fb-vf-big')?.textContent).toMatch(/✓ 452.*✕ 1.*∑ 1,190/);
    expect(tests.querySelector('.fb-vf-now')?.textContent).toContain('tests/server/factory/merge-queue.test.ts');
    const failure = tests.querySelector('.fb-vf-ftest')!;
    expect(failure.textContent).toContain('tests/sidecar.test.ts › sidecar > restarts the sidecar after a crash');
    expect(failure.querySelector<HTMLElement>('[data-fb="copy"]')?.dataset.copy).toBe('tests/sidecar.test.ts');
    const steps = [...d.querySelectorAll('.fb-vf-step')].map((s) => s.className.replace('fb-vf-step ', ''));
    expect(steps).toEqual(['passed', 'running']);
    expect(d.textContent).toContain('20m = last pass (9m 40s) ×2');
    expect(d.querySelector('.fb-vf-flaky')?.textContent).toContain('5× tests/sidecar.test.ts');
  });

  it('a failure outside the diff is tagged and its re-run listed last; the failed output opens under Output', async () => {
    const v = verifying.verify!;
    responses['/api/factory/board'] = board({
      ...verifying,
      verify: {
        ...v,
        running: true,
        failures: [{ ...v.failures[0], outsideDiff: true }],
        output: 'AssertionError: expected 1 to be 2',
        steps: [
          { ...v.steps[1], status: 'failed', passed: 1189, failed: 1, durationMs: 580_000 },
          { command: 'npm test -- tests/sidecar.test.ts', rerunFiles: ['tests/sidecar.test.ts'], status: 'running', passed: null, failed: null, startedAt: new Date(Date.now() - 40_000).toISOString(), durationMs: null },
        ],
      },
    });
    await open('f-merge');
    const d = drawer();
    expect(d.querySelector('.fb-vf-tag')?.textContent).toBe('outside diff');
    expect([...d.querySelectorAll('.fb-vf-step')].pop()?.textContent).toContain('re-run sidecar.test.ts');
    expect(d.querySelector('.fb-vf-out pre')?.textContent).toBe('AssertionError: expected 1 to be 2');
    const card = document.querySelector('[data-unit-key="f-merge"] .fb-vf-st')!;
    expect(card.textContent).toContain('re-run · sidecar.test.ts · 40s');
  });

  it('a push while it verifies keeps the Output you opened and the drawer in place', async () => {
    const v = { ...verifying.verify!, output: 'AssertionError: expected 1 to be 2' };
    responses['/api/factory/board'] = board({ ...verifying, verify: v });
    await open('f-merge');
    const out = drawer().querySelector<HTMLDetailsElement>('.fb-vf-out')!;
    out.open = true;
    responses['/api/factory/board'] = board({ ...verifying, verify: { ...v, passed: 460 } });
    await view.load();
    expect(drawer().querySelector('.fb-vf-big')!.textContent).toContain('460');
    expect(drawer().querySelector('.fb-vf-out')).toBe(out);
    expect(out.open).toBe(true);
  });

  it('a card keeps one status line: the verify while it runs, the merge status once parked', async () => {
    const landing: FactoryMergeSummary = { ...verifying, id: 'mq-2', kind: 'session-land', detail: 'Resolving conflicts in a.ts' };
    responses['/api/factory/board'] = { ...board(verifying), merges: [verifying, landing] };
    await open();
    for (const selector of ['[data-unit-key="f-merge"]', '[data-merge-card="mq-2"]']) {
      const card = document.querySelector(selector)!;
      expect(card.querySelectorAll('.fb-st, .fb-vf-st')).toHaveLength(1);
      expect(card.textContent).not.toMatch(/Merge queue|Resolving conflicts/);
      expect(card.querySelectorAll('button:not(.fb-hit):not(.fb-copy)')).toHaveLength(0);
    }
    responses['/api/factory/board'] = board({ ...verifying, status: 'parked', verify: { ...verifying.verify!, running: false } });
    await view.load();
    const parked = document.querySelector('[data-unit-key="f-merge"]')!;
    expect(parked.querySelector('.fb-vf-st')).toBeNull();
    expect(parked.querySelector('.fb-st-text')?.textContent).toBe('Merge parked');
  });

  it('an unknown runner shows elapsed time only, never counts', async () => {
    responses['/api/factory/board'] = board({ ...verifying, verify: { ...verifying.verify!, passed: null, failed: null, expected: null, failures: [], runningFile: null } });
    await open('f-merge');
    const card = document.querySelector<HTMLElement>('[data-unit-key="f-merge"]')!;
    expect(card.querySelector('.fb-vf-st')?.textContent).toMatch(/npm test · [45]m/);
    expect(card.querySelector('.fb-vf-counts')).toBeNull();
    expect(card.querySelector('.fb-vf-bar')).toBeNull();
    expect(drawer().querySelector('.fb-vf-tests')?.textContent).toContain('Elapsed time only');
  });
});

describe('hold and reopen (project/factory-stuck-and-hold.md)', () => {
  const held = unit('f-held', { column: 'intake', status: 'open', step: 'triage', triage: true, held: true, title: 'Wait for me' });

  it('puts a held card on top of Triage, out of the counts, with Release in its drawer', async () => {
    responses['/api/factory/board'] = { ...BOARD, units: [...UNITS, held] };
    await open();
    const cards = [...document.querySelectorAll<HTMLElement>('[data-column="triage"] .fb-card')];
    // The ordinary item is in the fold under it (tests/factory-triage-dom.test.ts).
    expect(cards.map((c) => c.dataset.unitKey)).toEqual(['f-held']);
    expect(cards[0].textContent).toContain('⏸ Held');
    expect(document.querySelector('.fb-needs')!.textContent).toContain('1 to triage');
    await click('[data-unit-key="f-held"] .fb-hit');
    expect(drawer().textContent).toContain('Nothing runs until you release it.');
    await click('[data-fb="triage"][data-action="accept"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/triage/f-held', method: 'POST', body: { cwd: CWD, action: 'accept' } });
    expect(drawer().textContent).toContain('Released');
  });

  it('lists cancelled items from the ⋯ menu and reopens one', async () => {
    const item = { projectCwd: CWD, projectName: 'alpha', featureId: 'f-cxlled', title: 'Came back', trackName: 'Inbox', cancelledAt: new Date().toISOString() };
    responses['/api/factory/board'] = { ...BOARD, cancelled: [item] };
    document.getElementById('factory-board-view')!.insertAdjacentHTML('afterbegin', '<button id="factory-board-more" data-fb="more"></button><div id="factory-board-menu" class="hidden"></div>');
    await open();
    await click('#factory-board-more');
    expect(document.querySelector('[data-fb="open-cancelled"]')!.textContent).toBe('Cancelled (1)');
    await click('[data-fb="open-cancelled"]');
    expect(drawer().textContent).toContain('Came back');
    await click('[data-fb="reopen-item"]', drawer());
    expect(lastPost()).toEqual({ url: '/api/factory/items/f-cxlled/reopen', method: 'POST', body: { cwd: CWD } });
  });
});

describe('Add work', () => {
  const add = async () => {
    await view.show(undefined, true);
    await flush();
    await flush();
  };
  const field = (key: string) => drawer().querySelector<HTMLInputElement>(`[data-draft="${key}"]`)!;

  it('opens on the project on screen, a track worktree included, with the caret in the text box', async () => {
    const wt = 'C:\\wt\\tracks\\1234';
    Object.assign(host, { currentFolder: () => wt });
    responses['/api/projects/registry'] = {
      registry: { projects: [{ cwd: CWD, name: 'alpha' }, { cwd: 'C:\\p\\beta' }] },
      current: { cwd: 'C:\\p\\beta', name: 'beta' },
    };
    await add();
    expect(calls.some((c) => c.url === `/api/projects/registry?for=${encodeURIComponent(wt)}`)).toBe(true);
    expect(field('add:cwd').value).toBe('C:\\p\\beta');
    expect((document.activeElement as HTMLElement).dataset.draft).toBe('add:text');

    // A project picked by hand stays with what was typed for it.
    field('add:cwd').value = CWD;
    field('add:text').value = 'half written';
    await click('[data-fb="close"]', drawer());
    await add();
    expect(field('add:cwd').value).toBe(CWD);
    expect(field('add:text').value).toBe('half written');
  });

  it('offers Depth, Mockup first and Hold, each explained only on hover', async () => {
    await add();
    const depth = [...drawer().querySelectorAll<HTMLElement>('.fb-add-seg label')];
    expect(depth.map((l) => l.textContent!.trim())).toEqual(['Auto', 'Quick', 'Thorough']);
    expect(depth.every((l) => l.title.length > 0)).toBe(true);
    expect(depth[0].querySelector('input')!.checked).toBe(true);
    const checks = [...drawer().querySelectorAll<HTMLElement>('.fb-check')];
    expect(checks.map((l) => l.textContent!.trim())).toEqual(['Mockup first', 'Hold']);
    expect(checks[1].title).toBe('Filed to Triage; nothing runs until you release it');
    expect(field('add:text').getAttribute('placeholder')).toMatch(/^e\.g\./);
    expect(field('add:track').getAttribute('placeholder')).toBe('Inbox');
    expect(drawer().querySelector('p')).toBeNull();
  });

  it('sends the depth and the hold, then clears the text and the hold', async () => {
    await add();
    field('add:text').value = 'do it';
    drawer().querySelector<HTMLInputElement>('[name="add:size"][value="normal"]')!.checked = true;
    field('add:hold').checked = true;
    await click('[data-fb="submit-add"]', drawer());
    expect(lastPost()!.body).toEqual({ cwd: CWD, text: 'do it', size: 'normal', hold: true });
    expect(drawer().querySelector('.fb-notice')!.textContent).toBe('Added 1 item · held');
    expect(field('add:text').value).toBe('');
    expect(field('add:hold').checked).toBe(false);
  });

  it('shows the folder beside a project name two checkouts share', () => {
    expect(
      projectLabels([
        { cwd: 'C:\\Users\\a\\NodeProjects\\cr', name: 'cr' },
        { cwd: 'C:\\work\\second\\cr', name: 'cr' },
        { cwd: 'C:\\p\\beta', name: 'beta' },
      ])
    ).toEqual(['cr · NodeProjects\\cr', 'cr · second\\cr', 'beta']);
    expect(projectLabels([{ cwd: 'C:\\a\\x\\y', name: 'y' }, { cwd: 'D:\\b\\x\\y', name: 'y' }])).toEqual(['y · C:\\a\\x\\y', 'y · D:\\b\\x\\y']);
  });

  it('files free-form text through intake and shows what it parsed', async () => {
    await view.show(undefined, true);
    await flush();
    await flush();
    const options = [...drawer().querySelectorAll('option')].map((o) => o.textContent);
    expect(options).toEqual(['alpha', 'beta']);
    drawer().querySelector<HTMLTextAreaElement>('textarea')!.value = '- android push should retry on 503, but do not spam';
    await click('[data-fb="submit-add"]', drawer());
    expect(lastPost()).toEqual({
      url: '/api/factory/add',
      method: 'POST',
      body: { cwd: CWD, text: '- android push should retry on 503, but do not spam' },
    });
    expect(drawer().querySelector('.fb-intake')!.textContent).toContain('Android push retries on 503');
    expect(drawer().querySelector('.fb-intake')!.textContent).toContain('requirement: back off, no spam');
  });

  it('uploads attached images first, then names their ids in the add, and refuses a video', async () => {
    responses['/api/factory/attachments'] = { id: '2026-11-28-abc/shot.png', name: 'shot.png' };
    await view.show(undefined, true);
    await flush();
    await flush();
    const pick = (files: File[]) => {
      const input = drawer().querySelector<HTMLInputElement>('[data-fb-files]')!;
      Object.defineProperty(input, 'files', { value: files, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    pick([new File([new Uint8Array(4)], 'clip.mp4', { type: 'video/mp4' })]);
    expect(drawer().querySelector('.fb-notice.error')!.textContent).toMatch(/clip\.mp4 is not an image/);
    pick([new File([new Uint8Array(4)], 'shot.png', { type: 'image/png' })]);
    expect([...drawer().querySelectorAll('.fb-attach-name')].map((n) => n.textContent)).toEqual(['shot.png']);

    drawer().querySelector<HTMLTextAreaElement>('textarea')!.value = 'this button is cut off';
    await click('[data-fb="submit-add"]', drawer());
    await flush();
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => c.url)).toEqual(['/api/factory/attachments?name=shot.png', '/api/factory/add']);
    expect(posts[0].body).toBeInstanceOf(File);
    expect(posts[1].body).toEqual({ cwd: CWD, text: 'this button is cut off', attachments: ['2026-11-28-abc/shot.png'] });
    // Filed: the images go with the text.
    expect(drawer().querySelectorAll('.fb-attach-item')).toHaveLength(0);
  });

  it('a retried Add names the images it already uploaded instead of sending them again', async () => {
    responses['/api/factory/attachments'] = { id: '2026-11-28-abc/shot.png', name: 'shot.png' };
    await view.show(undefined, true);
    await flush();
    await flush();
    const input = drawer().querySelector<HTMLInputElement>('[data-fb-files]')!;
    Object.defineProperty(input, 'files', { value: [new File([new Uint8Array(4)], 'shot.png', { type: 'image/png' })], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    drawer().querySelector<HTMLTextAreaElement>('textarea')!.value = 'fix it';

    const add = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      String(url) === '/api/factory/add' && calls.filter((c) => c.url === '/api/factory/add').length === 0
        ? (calls.push({ url: String(url), method: 'POST', body: JSON.parse(String(init?.body)) }),
          new Response(JSON.stringify({ error: 'intake failed' }), { status: 500 }))
        : add(url, init)
    );
    await click('[data-fb="submit-add"]', drawer());
    await flush();
    expect(drawer().querySelector('.fb-notice.error')!.textContent).toBe('intake failed');
    await click('[data-fb="submit-add"]', drawer());
    await flush();

    expect(calls.filter((c) => c.url.startsWith('/api/factory/attachments'))).toHaveLength(1);
    const adds = calls.filter((c) => c.url === '/api/factory/add');
    expect(adds.map((c) => (c.body as { attachments?: string[] }).attachments)).toEqual([['2026-11-28-abc/shot.png'], ['2026-11-28-abc/shot.png']]);
  });

  it('a paste with text in it stays a text paste', async () => {
    await view.show(undefined, true);
    await flush();
    await flush();
    const textarea = drawer().querySelector<HTMLTextAreaElement>('textarea')!;
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    const file = new File([new Uint8Array(4)], 'cells.png', { type: 'image/png' });
    Object.defineProperty(paste, 'clipboardData', {
      value: { types: ['text/plain', 'Files'], items: [{ kind: 'file', getAsFile: () => file }], files: [file] },
    });
    textarea.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(false);
    expect(drawer().querySelectorAll('.fb-attach-item')).toHaveLength(0);
  });

  it('attaches an image pasted or dropped into the Add work drawer, and keeps them across close and reopen', async () => {
    await view.show(undefined, true);
    await flush();
    await flush();
    const transfer = (name: string) => {
      const file = new File([new Uint8Array(4)], name, { type: 'image/png' });
      return { types: ['Files'], items: [{ kind: 'file', getAsFile: () => file }], files: [file] };
    };
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(paste, 'clipboardData', { value: transfer('pasted.png') });
    drawer().querySelector<HTMLTextAreaElement>('textarea')!.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);

    const over = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(over, 'dataTransfer', { value: transfer('dropped.png') });
    drawer().dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    expect(drawer().classList.contains('fb-dropping')).toBe(true);
    const drop = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(drop, 'dataTransfer', { value: transfer('dropped.png') });
    drawer().dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(drawer().classList.contains('fb-dropping')).toBe(false);
    expect([...drawer().querySelectorAll('.fb-attach-name')].map((n) => n.textContent)).toEqual(['pasted.png', 'dropped.png']);

    await click('[data-fb="remove-attach"][data-index="0"]', drawer());
    expect([...drawer().querySelectorAll('.fb-attach-name')].map((n) => n.textContent)).toEqual(['dropped.png']);
    await click('[data-fb="close"]', drawer());
    await view.show(undefined, true);
    await flush();
    expect([...drawer().querySelectorAll('.fb-attach-name')].map((n) => n.textContent)).toEqual(['dropped.png']);
  });

  it('does not take a pasted image once Add work is closed', async () => {
    await view.show(undefined, true);
    await flush();
    await click('[data-fb="close"]', drawer());
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    const file = new File([new Uint8Array(4)], 'x.png', { type: 'image/png' });
    Object.defineProperty(paste, 'clipboardData', { value: { types: ['Files'], items: [{ kind: 'file', getAsFile: () => file }], files: [file] } });
    document.getElementById('factory-board-body')!.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(false);
  });

  it('does not file when an image fails to upload', async () => {
    await view.show(undefined, true);
    await flush();
    await flush();
    const input = drawer().querySelector<HTMLInputElement>('[data-fb-files]')!;
    Object.defineProperty(input, 'files', { value: [new File([new Uint8Array(4)], 'shot.png', { type: 'image/png' })], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    drawer().querySelector<HTMLTextAreaElement>('textarea')!.value = 'fix it';
    vi.mocked(fetch).mockImplementationOnce(async () => new Response(JSON.stringify({ error: 'Not a PNG, JPEG, GIF or WebP image' }), { status: 415 }));
    await click('[data-fb="submit-add"]', drawer());
    await flush();
    expect(calls.some((c) => c.url === '/api/factory/add')).toBe(false);
    expect(drawer().querySelector('.fb-notice.error')!.textContent).toBe('shot.png not attached: Not a PNG, JPEG, GIF or WebP image');
    expect(drawer().querySelectorAll('.fb-attach-item')).toHaveLength(1);
  });

  it('refuses empty text without calling the server', async () => {
    await view.show(undefined, true);
    await flush();
    await click('[data-fb="submit-add"]', drawer());
    expect(calls.some((c) => c.url === '/api/factory/add')).toBe(false);
    expect(drawer().querySelector('.fb-notice.error')).not.toBeNull();
  });
});

describe('the morning report', () => {
  it('says what landed, what stalls and the tokens since the last visit, then counts from now', async () => {
    const last = new Date(Date.now() - 10 * 3600_000).toISOString();
    localStorage.setItem(LAST_OPENED_KEY, last);
    await open();
    expect(calls.some((c) => c.url === `/api/factory/report?since=${encodeURIComponent(last)}`)).toBe(true);
    const report = document.querySelector('.fb-report')!;
    expect(report.textContent).toContain('Revive after Build & restart');
    expect(report.textContent).toContain('abc1234');
    expect(report.textContent).toContain('ready and unclaimed for 40m with a seat free');
    expect(report.textContent).toContain('History search');
    expect(report.textContent).toContain('640k');
    expect(Date.parse(localStorage.getItem(LAST_OPENED_KEY)!)).toBeGreaterThan(Date.parse(last));
    await click('[data-fb="dismiss-report"]');
    expect(document.querySelector('.fb-report')).toBeNull();
  });

  it('shows nothing on the first visit', async () => {
    await open();
    expect(calls.some((c) => c.url.startsWith('/api/factory/report'))).toBe(false);
    expect(document.querySelector('.fb-report')).toBeNull();
    expect(localStorage.getItem(LAST_OPENED_KEY)).not.toBeNull();
  });
});

describe('helpers', () => {
  it('renders a summary page as escaped blocks', () => {
    const out = renderMarkdown('# Title\n- <b>x</b>\n\ntext\n```\ncode\n```').value;
    expect(out).toBe('<h4>Title</h4><ul><li>&lt;b&gt;x&lt;/b&gt;</li></ul><p>text</p><pre class="fb-pre">code</pre>');
  });

  it('joins answers one per question, all required', () => {
    const qs = [
      { id: 'a', question: 'Q1?', options: [], default: null },
      { id: 'b', question: 'Q2?', options: [], default: null },
    ];
    expect(joinAnswers(qs.slice(0, 1), ['yes'])).toBe('yes');
    expect(joinAnswers(qs, ['yes', 'no'])).toBe('1) Q1?\n   yes\n2) Q2?\n   no');
    expect(joinAnswers(qs, ['yes', ' '])).toBeNull();
  });

  it("reads the add route's answer: featureId, title, requirements, mockupFirst, size", () => {
    const data = {
      features: [
        { featureId: 'f-1', title: 'T', requirements: ['r1', 7], mockupFirst: true },
        { featureId: 'f-2', title: 'S', requirements: [], mockupFirst: false, size: 'small' },
        { title: 'no id' },
      ],
      order: [],
    };
    expect(readAddResult(data)).toEqual({
      features: [
        // A server from before sizes (no `size`): normal.
        { id: 'f-1', title: 'T', requirements: ['r1'], mockupFirst: true, size: 'normal' },
        { id: 'f-2', title: 'S', requirements: [], mockupFirst: false, size: 'small' },
      ],
    });
    expect(readAddResult({})).toEqual({ features: [] });
  });
});
