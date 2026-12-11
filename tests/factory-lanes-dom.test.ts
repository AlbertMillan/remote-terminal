// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FactoryBoardView } from '../src/client/factory-board.js';
import { canSplitByHand, laneLabel, splitLine, splitWarnings } from '../src/client/factory-lanes.js';
import type { FactoryBoard, FactoryBoardUnit } from '../src/shared/protocol.js';

/**
 * Track lanes on the column board (project/factory-track-lanes.md, "Lanes on the board"):
 * lane cards, why a track split or stayed one agent, and Split by hand while in Ready
 * with its warnings. fetch is a fake; nothing reaches a server.
 */

const DOM = `
  <main id="main-content">
    <div id="factory-board-view" class="hidden">
      <span id="factory-board-status"></span>
      <div id="factory-board-body"></div>
      <aside id="factory-drawer" class="hidden"></aside>
    </div>
  </main>`;

const CWD = 'C:/p/alpha';
const LINKS = [
  { kind: 'file' as const, from: 'f-aaa111', to: 'f-ccc111', detail: 'src/a.ts' },
  { kind: 'names' as const, from: 'f-ccc111', to: 'f-aaa111', detail: 'f-aaa111' },
];

function lane(n: number, ids: string[], over: Partial<FactoryBoardUnit> = {}): FactoryBoardUnit {
  return {
    key: `${CWD}|lane:Accounts:${n}`,
    projectCwd: CWD,
    projectName: 'alpha',
    unitId: `lane:Accounts:${n}`,
    isTrack: true,
    trackName: 'Accounts',
    title: 'Accounts',
    featureIds: ids,
    column: 'ready',
    status: 'open',
    step: null,
    needsYou: false,
    reviewer: null,
    escalated: false,
    triage: false,
    reason: null,
    features: ids.map((id) => ({ id, title: `Title ${id}`, state: 'todo' as const })),
    waitsFor: [],
    mergeId: null,
    mergeStatus: null,
    tokens: 0,
    modelTier: null,
    stalled: null,
    heartbeatAt: null,
    updatedAt: new Date().toISOString(),
    claim: null,
    lane: n,
    split: { reason: 'split', lanes: 2 },
    ...over,
    detail: { parkReason: null, verdict: null, questions: [], hasSummary: false, worktreePath: null, branch: null, baseBranch: null, lastCommit: null, links: LINKS },
  };
}

let board: FactoryBoard;
let posts: { url: string; body: unknown }[];

beforeEach(() => {
  document.body.innerHTML = DOM;
  posts = [];
  board = {
    units: [lane(1, ['f-aaa111', 'f-ccc111']), lane(2, ['f-bbb111'])],
    merges: [],
    counts: { running: 0, reviewing: 0, needsYou: 0, merging: 0, done: 0 },
    dispatch: { started: true, paused: null, capped: {}, seats: 3, running: 0 },
    seats: { used: 0, total: 3, waiting: [], holders: [] },
    limits: [],
    tokensToday: 0,
    since: new Date().toISOString(),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push({ url, body: JSON.parse(String(init.body)) });
      const path = url.split('?')[0];
      const body = path === '/api/factory/board' ? board : path === '/api/factory/report' ? { since: '', landed: [], stalls: [], tokens: [], totalTokens: 0 } : { ok: true };
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
});

const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

describe('lane labels', () => {
  it('names lanes, whole tracks and why', () => {
    const [one] = board.units;
    expect(laneLabel(one)).toBe('Lane 1/2');
    expect(splitLine(one)).toBe('split automatically');
    const whole = { ...one, unitId: 'track:Accounts', lane: null, split: { reason: 'linked' as const, lanes: 0 } };
    expect(laneLabel(whole)).toBe('Track');
    expect(splitLine(whole)).toBe('one agent: features linked');
    expect(splitLine({ ...whole, split: { reason: 'one-agent', lanes: 0 } })).toBe('one agent (sent that way)');
    expect(splitLine({ ...whole, split: { reason: 'split', lanes: 2 } })).toBe('track review after 2 lanes');
    expect(laneLabel({ ...one, isTrack: false, unitId: 'f-zzz111', lane: null, split: null })).toBe('f-zzz111');
  });

  it('warns about shared files and about a lane using another\u2019s work, only across lanes', () => {
    expect(splitWarnings({ 'f-aaa111': '1', 'f-ccc111': '1' }, LINKS)).toEqual([]);
    expect(splitWarnings({ 'f-aaa111': '1', 'f-ccc111': 'hold' }, LINKS)).toEqual([]);
    const w = splitWarnings({ 'f-aaa111': '1', 'f-ccc111': '2' }, LINKS);
    expect(w[0]).toMatch(/would run at the same time and both change src\/a.ts. Expect the resolver/);
    expect(w[1]).toMatch(/f-ccc111 uses f-aaa111's work: its lane waits/);
  });

  it('offers Split by hand only while every unit of the track is in Ready', () => {
    expect(canSplitByHand(board.units, board.units[0])).toBe(true);
    const running = [board.units[0], { ...board.units[1], column: 'running' as const, status: 'in_progress' as const }];
    expect(canSplitByHand(running, running[0])).toBe(false);
  });
});

describe('the board', () => {
  it('shows lane cards, the split in the drawer, and applies a split by hand', async () => {
    const view = new FactoryBoardView({ takeMainArea: vi.fn(), returnToMain: vi.fn(), syncOverlay: vi.fn() } as never);
    view.attach();
    await view.show(board.units[0].key);
    await flush();
    const ids = [...document.querySelectorAll('.fb-card .fo-id')].map((e) => e.textContent);
    expect(ids).toEqual(['Lane 1/2', 'Lane 2/2']);
    // How the track split is the drawer's (renderSplitVerdict), not a card sub-line (board trims).
    expect(document.querySelector('.fb-card .fb-lanes-of')).toBeNull();
    const drawer = document.getElementById('factory-drawer')!;
    expect(drawer.querySelector('.fb-split')?.textContent).toContain('2 lanes');
    expect(drawer.querySelector('.fb-links')?.textContent).toContain('same file');

    drawer.querySelector<HTMLElement>('[data-fb="view"][data-view="lanes"]')!.click();
    await flush();
    const select = drawer.querySelector<HTMLSelectElement>('select[data-lane-for="f-ccc111"]')!;
    expect(select.value).toBe('1');
    select.value = '2';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(drawer.querySelector('.fb-warns')?.textContent).toContain('Expect the resolver');
    drawer.querySelector<HTMLSelectElement>('select[data-lane-for="f-bbb111"]')!.value = 'hold';
    drawer.querySelector<HTMLSelectElement>('select[data-lane-for="f-bbb111"]')!.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    drawer.querySelector<HTMLElement>('[data-fb="apply-lanes"]')!.click();
    await flush();
    expect(posts).toEqual([
      { url: '/api/factory/tracks/lanes', body: { cwd: CWD, track: 'Accounts', assignment: { 'f-aaa111': 1, 'f-ccc111': 2, 'f-bbb111': 'hold' } } },
    ]);
  });
});
