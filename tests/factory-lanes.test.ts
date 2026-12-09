import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';
import { passingReport } from './helpers/build-report.js';

/**
 * Track lanes (project/factory-track-lanes.md) in the store, the dispatcher and the
 * runner: lane unit ids, claims by lane, limits per lane, and Land/Update refusing
 * while a lane runs. A real item store; claude, git and the merge sink are fakes.
 */

const dataDir = makeTmpDataDir('factory-lanes');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'me' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const runState = await import('../src/server/factory/run-state.js');
const { RunAbortedError, runSeated, refillSeats } = await import('../src/server/agent/claude-run.js');
const { Dispatcher, releaseParked } = await import('../src/server/factory/dispatcher.js');
const { trackFactoryWork } = await import('../src/server/factory/track-work.js');
const { unitOf, takeOver } = await import('../src/server/factory/takeover.js');
const { strongestModel, laneBranchName, laneFolderName, laneKeyFeature } = await import('../src/server/factory/lanes.js');
const { cancelUnit } = await import('../src/server/factory/cancel.js');
const { setFactoryConfig } = await import('../src/server/config.js');
const { buildFactoryBoard } = await import('../src/server/factory/board.js');
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type UnitRef = import('../src/server/factory/deps.js').UnitRef;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;

const ALPHA = 'C:\\projects\\alpha';
const T0 = Date.parse('2026-11-26T10:00:00.000Z');

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => closeDatabase());

/** Settings → Factory → Seats (factory/seats.ts), as the pool and the dispatcher read it. */
function setSeats(total: number) {
  setFactoryConfig('seats', { total });
  refillSeats();
}

let clock = T0;
beforeEach(() => {
  clock = T0;
  setSeats(3);
  getDatabase().exec('DELETE FROM factory_runs; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_merges');
});

/** Fake deps whose every agent run waits until aborted (`hold`), so a started unit holds its seat. */
function holding(opts: { hold?: boolean } = { hold: true }) {
  const ticks: string[] = [];
  const enqueued: unknown[] = [];
  const prompts: string[] = [];
  const prepared: UnitRef[] = [];
  const models: (string | undefined)[] = [];
  const deps: EngineDeps = {
    // Through the real seat pool, as runClaude's seat runs go.
    runClaude: vi.fn((cwd: string, prompt: string, _globs: string[], o: RunOptions = {}) => runSeated(async () => {
      models.push(o.model);
      prompts.push(prompt);
      if (opts.hold) {
        await new Promise((_, reject) => {
          if (o.signal?.aborted) reject(new RunAbortedError());
          o.signal?.addEventListener('abort', () => reject(new RunAbortedError()), { once: true });
        });
      }
      const result = o.tag?.stage === 'self-review' ? '{"verdict": "pass", "findings": []}' : `done${passingReport(prompt)}`;
      return { isError: false, result, permissionDenials: 0, sessionId: 's' };
    }, o.seat ?? { holder: 'test' }, cwd, o.signal)) as unknown as EngineDeps['runClaude'],
    prepareWorktree: async (unit) => {
      prepared.push(unit);
      return { path: `C:\\wt\\${unit.unitId}`, branch: `factory/${unit.unitId}`, baseBranch: 'track/x' };
    },
    dirtyFiles: async () => [],
    commit: async () => true,
    headCommit: async () => 'sha',
    features: (_cwd, ids) => ids.map((id) => ({ id, title: `Title ${id}`, spec: null })),
    verifyCommands: () => [],
    runCommand: async () => ({ ok: true, output: '' }),
    tickFeature: async (_cwd, _wt, id) => {
      ticks.push(id);
    },
    tokensUsed: () => 0,
    lastSessionOf: () => null,
    writeSummary: () => 'summary.md',
    planUsage: () => null,
    mergeSink: () => ({ enqueue: (e) => enqueued.push(e) }),
    notify: () => undefined,
    stepTimeoutMs: () => 60_000,
    now: () => clock,
  };
  return { deps, prepared, models, ticks, enqueued, prompts };
}

function laneItem(featureId: string, lane: number | null, opts: { track?: string; modelTier?: string } = {}) {
  clock += 1000;
  return store.createItem(
    { projectCwd: ALPHA, featureId, trackName: opts.track ?? 'Accounts', workflow: 'track', lane, modelTier: opts.modelTier ?? null },
    clock
  );
}

describe('lane unit ids', () => {
  it('round-trip, a track name with colons included', () => {
    const cases = [
      { item: { featureId: 'f-aaa111', trackName: 'Accounts', lane: 2 }, isTrack: true, id: 'lane:Accounts:2' },
      { item: { featureId: 'f-aaa111', trackName: 'a:b:c', lane: 13 }, isTrack: true, id: 'lane:a:b:c:13' },
      { item: { featureId: 'f-aaa111', trackName: 'Accounts', lane: null }, isTrack: true, id: 'track:Accounts' },
      { item: { featureId: 'f-aaa111', trackName: 'Inbox', lane: 4 }, isTrack: false, id: 'f-aaa111' },
    ];
    for (const c of cases) expect(runState.unitIdFor(c.item, c.isTrack)).toBe(c.id);
    expect(runState.parseUnitId('lane:Accounts:2')).toEqual({ kind: 'lane', trackName: 'Accounts', lane: 2 });
    expect(runState.parseUnitId('lane:a:b:c:13')).toEqual({ kind: 'lane', trackName: 'a:b:c', lane: 13 });
    expect(runState.parseUnitId('track:Accounts')).toEqual({ kind: 'track', trackName: 'Accounts' });
    expect(runState.parseUnitId('f-aaa111')).toEqual({ kind: 'item', featureId: 'f-aaa111' });
    for (const bad of ['lane:Accounts', 'lane::1', 'lane:A:0', 'lane:A:01', 'lane:A:x', 'track:', 'nonsense']) {
      expect(runState.parseUnitId(bad)).toBeNull();
    }
  });

  it('the store keeps an item\'s lane and refuses one that is not a positive integer', () => {
    expect(laneItem('f-aaa111', 1).lane).toBe(1);
    expect(laneItem('f-bbb111', null).lane).toBeNull();
    expect(store.updateItem(ALPHA, 'f-bbb111', { lane: 3 })?.lane).toBe(3);
    expect(() => laneItem('f-ccc111', 0)).toThrow(/Not a lane/);
    expect(() => store.updateItem(ALPHA, 'f-aaa111', { lane: 1.5 })).toThrow(/Not a lane/);
  });

  it('finds a track\'s lane run states, and only that track\'s', () => {
    runState.ensureRunState(ALPHA, 'lane:A_%:1');
    runState.ensureRunState(ALPHA, 'lane:A_%:2');
    runState.ensureRunState(ALPHA, 'lane:AB%:1');
    runState.ensureRunState(ALPHA, 'track:A_%');
    expect(runState.laneRunStates(ALPHA, 'A_%').map((s) => s.unitId).sort()).toEqual(['lane:A_%:1', 'lane:A_%:2']);
  });
});

describe('dispatcher: claims by lane', () => {
  it('starts each lane as its own unit, each with only its own features', async () => {
    laneItem('f-aaa111', 1);
    laneItem('f-bbb111', 2);
    laneItem('f-bbb222', 2);
    const f = holding();
    const d = new Dispatcher(f.deps);
    const started = await d.tick();
    expect(started).toHaveLength(2);
    const byUnit = Object.fromEntries(f.prepared.map((u) => [u.unitId, u]));
    expect(byUnit['lane:Accounts:1']).toMatchObject({ isTrack: true, lane: 1, featureIds: ['f-aaa111'] });
    expect(byUnit['lane:Accounts:2']).toMatchObject({ isTrack: true, lane: 2, featureIds: ['f-bbb111', 'f-bbb222'] });
    const owners = new Set(store.listItems({ status: ['in_progress'] }).map((i) => i.claimOwner));
    expect(owners.size).toBe(2);
    await d.stop();
  });

  it('runs no more lanes of one track at once than there are seats', async () => {
    laneItem('f-aaa111', 1);
    laneItem('f-bbb111', 2);
    laneItem('f-ccc111', 3);
    const f = holding();
    setSeats(1);
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toHaveLength(1);
    expect(store.listItems({ status: ['open'] })).toHaveLength(2);
    setSeats(2);
    expect(await d.tick()).toHaveLength(1);
    expect(store.listItems({ status: ['open'] }).map((i) => i.featureId)).toEqual(['f-ccc111']);
    await d.stop();
  });

  it('a lane runs on the strongest model any of its features asked for', async () => {
    laneItem('f-aaa111', 1, { modelTier: 'haiku' });
    laneItem('f-aaa222', 1, { modelTier: 'opus' });
    laneItem('f-aaa333', 1, { modelTier: 'sonnet' });
    const f = holding();
    const d = new Dispatcher(f.deps);
    await d.tick();
    await vi.waitFor(() => expect(f.models.length).toBeGreaterThan(0));
    expect(f.models[0]).toBe('opus');
    await d.stop();
    expect(strongestModel([null, 'claude-sonnet-4-6', 'haiku'])).toBe('claude-sonnet-4-6');
    expect(strongestModel([null, undefined])).toBeNull();
  });

  it('a released lane reopens only its own items', () => {
    laneItem('f-aaa111', 1);
    laneItem('f-aaa222', 1);
    laneItem('f-bbb111', 2);
    for (const id of ['f-aaa111', 'f-aaa222', 'f-bbb111']) store.updateItem(ALPHA, id, { status: 'parked' });
    releaseParked(ALPHA, 'f-aaa111', {}, { tokensUsed: () => 0, now: () => clock });
    expect(store.getItem(ALPHA, 'f-aaa222')?.status).toBe('open');
    expect(store.getItem(ALPHA, 'f-bbb111')?.status).toBe('parked');
  });

  it('a unit is its lane\'s items: never another lane\'s', () => {
    laneItem('f-aaa111', 1);
    laneItem('f-aaa222', 1);
    laneItem('f-bbb111', 2);
    const unit = unitOf(ALPHA, 'f-aaa222');
    expect(unit?.unitId).toBe('lane:Accounts:1');
    expect(unit?.items.map((i) => i.featureId)).toEqual(['f-aaa111', 'f-aaa222']);
  });
});

describe('runner: a lane', () => {
  it('ticks nothing in its own worktree and merges into the track branch as an item', async () => {
    laneItem('f-aaa111', 2);
    laneItem('f-aaa222', 2);
    const f = holding({ hold: false });
    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();
    expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'parked', step: 'review' });
    expect(f.ticks).toEqual([]);
    expect(f.prompts[0]).toMatch(/lane 2 of the track "Accounts"/);

    releaseParked(ALPHA, 'f-aaa111', { outcome: 'approved' }, f.deps);
    await d.tick();
    await d.idle();
    expect(f.enqueued).toEqual([
      {
        projectCwd: ALPHA,
        kind: 'item',
        branch: 'factory/lane:Accounts:2',
        worktreePath: 'C:\\wt\\lane:Accounts:2',
        baseBranch: 'track/x',
        featureIds: ['f-aaa111', 'f-aaa222'],
        trackName: 'Accounts',
      },
    ]);
    expect(f.ticks).toEqual([]);
  });
});

describe('the track review after the last lane', () => {
  /** A lane that merged: what the merge queue makes of its items (handLaneToTrackReview). */
  function merged(featureId: string) {
    store.updateItem(ALPHA, featureId, { status: 'open', lane: null, workflow: 'track-review', step: null }, clock);
  }

  it('waits while any lane is still to merge, then reviews the whole track and lands it', async () => {
    laneItem('f-aaa111', 1);
    laneItem('f-bbb111', 2);
    merged('f-aaa111');
    const f = holding({ hold: false });
    const d = new Dispatcher(f.deps);
    // Lane 2 is still open: only it starts, never the review.
    store.updateItem(ALPHA, 'f-bbb111', { status: 'parked' }, clock);
    expect(await d.tick()).toEqual([]);

    merged('f-bbb111');
    setFactoryConfig('lanes', { trackReview: 'skip' });
    try {
      const started = await d.tick();
      await d.idle();
      expect(started).toEqual([runState.unitKey(ALPHA, 'track:Accounts')]);
    } finally {
      setFactoryConfig('lanes', { trackReview: 'agent' });
    }
    // Ran in the track worktree, as a whole track: checked, review skipped, then Land.
    expect(f.prepared.at(-1)).toMatchObject({ unitId: 'track:Accounts', isTrack: true, lane: null, featureIds: ['f-aaa111', 'f-bbb111'] });
    expect(f.enqueued).toEqual([expect.objectContaining({ kind: 'track', trackName: 'Accounts', featureIds: ['f-aaa111', 'f-bbb111'] })]);
  });

  it('"Me" parks the whole track at review for you', async () => {
    laneItem('f-aaa111', 1);
    merged('f-aaa111');
    setFactoryConfig('lanes', { trackReview: 'me' });
    try {
      const f = holding({ hold: false });
      const d = new Dispatcher(f.deps);
      await d.tick();
      await d.idle();
      expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'parked', step: 'review' });
      expect(runState.getRunState(ALPHA, 'track:Accounts')?.parkReason).toMatch(/whole track/);
      // Released, it stays the track's review unit: never a lane again.
      releaseParked(ALPHA, 'f-aaa111', { outcome: 'approved' }, f.deps);
      expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'open', lane: null, workflow: 'track-review' });
    } finally {
      setFactoryConfig('lanes', { trackReview: 'agent' });
    }
  });
});

describe('lanes on the board read model', () => {
  it('each lane is its own card with its lane number, the split of its track and its links', () => {
    laneItem('f-aaa111', 1);
    laneItem('f-bbb111', 2);
    const st = runState.ensureRunState(ALPHA, 'track:Accounts');
    st.progress.notes.split = JSON.stringify({ reason: 'split', lanes: 2, links: [{ kind: 'file', from: 'f-x', to: 'f-y', detail: 'a.ts' }] });
    runState.saveRunState(ALPHA, 'track:Accounts', { progress: st.progress });
    const units = buildFactoryBoard({ projectCwd: ALPHA, now: clock }).units;
    expect(units.map((u) => [u.unitId, u.lane, u.split]).sort()).toEqual([
      ['lane:Accounts:1', 1, { reason: 'split', lanes: 2 }],
      ['lane:Accounts:2', 2, { reason: 'split', lanes: 2 }],
    ]);
    expect(units[0].detail.links).toEqual([{ kind: 'file', from: 'f-x', to: 'f-y', detail: 'a.ts' }]);
  });
});

describe('a lane’s worktree', () => {
  it('is named from its smallest feature id, so a later send never reuses a merged lane’s branch', () => {
    expect(laneKeyFeature(['f-zzz999', 'f-bbb111'])).toBe('f-bbb111');
    expect(laneBranchName('Claude accounts', 1, 'f-bbb111')).toBe('factory/lane-1-claude-accounts-f-bbb111');
    expect(laneFolderName(1, 'f-bbb111')).toBe('factory-lane-1-f-bbb111');
  });

  it('cannot be taken over before its first run: the track worktree is never a lane’s', async () => {
    laneItem('f-aaa111', 1);
    const deps = { trackWorktree: () => ({ path: '/wt/track', branch: 'track/x', baseBranch: 'main' }) } as never;
    await expect(takeOver({ projectCwd: ALPHA, featureId: 'f-aaa111' }, deps)).rejects.toThrow(/has not started yet/);
  });
});

describe('cancelling a lane', () => {
  it('tears down a lane’s own worktree and branch, and leaves the other lanes alone', async () => {
    laneItem('f-aaa111', 1);
    laneItem('f-bbb111', 2);
    runState.ensureRunState(ALPHA, 'lane:Accounts:1');
    runState.saveRunState(ALPHA, 'lane:Accounts:1', { worktreePath: '/wt/lane-1', branch: 'factory/lane-1-accounts' });
    const torn: unknown[] = [];
    const result = await cancelUnit(ALPHA, 'f-aaa111', {
      stopUnit: async () => false,
      teardown: async (_cwd, _id, opts) => {
        torn.push(opts);
        return { removed: true, branchDeleted: true, linksLeft: [] } as never;
      },
      sessionName: () => null,
      now: () => clock,
    });
    expect(result).toMatchObject({ unitId: 'lane:Accounts:1', featureIds: ['f-aaa111'], worktreeRemoved: true });
    expect(torn).toEqual([{ path: '/wt/lane-1', branch: 'factory/lane-1-accounts' }]);
    expect(runState.getRunState(ALPHA, 'lane:Accounts:1')).toBeNull();
    expect(store.getItem(ALPHA, 'f-bbb111')?.status).toBe('open');
  });
});

describe('Land and Update wait for every lane', () => {
  it('names each lane an agent is running, and each lane still to merge', () => {
    laneItem('f-aaa111', 1);
    laneItem('f-bbb111', 2);
    expect(trackFactoryWork(ALPHA, 'Accounts')).toEqual([
      'lane 1 (f-aaa111), not yet merged into the track',
      'lane 2 (f-bbb111), not yet merged into the track',
    ]);
    expect(store.claimItem(ALPHA, 'f-bbb111', { owner: 'run:x:1', kind: 'run' }, clock).ok).toBe(true);
    store.updateItem(ALPHA, 'f-aaa111', { status: 'parked' }, clock);
    expect(trackFactoryWork(ALPHA, 'Accounts')).toEqual([
      'f-bbb111 (an agent is running its first step)',
      'lane 1 (f-aaa111), not yet merged into the track',
    ]);
    // Merged into the track (now the review unit's) or cancelled: nothing left to wait for.
    store.updateItem(ALPHA, 'f-aaa111', { status: 'open', lane: null, workflow: 'track-review' }, clock);
    store.updateItem(ALPHA, 'f-bbb111', { status: 'cancelled' }, clock);
    expect(trackFactoryWork(ALPHA, 'Accounts')).toEqual([]);
  });
});
