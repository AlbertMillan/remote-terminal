import { describe, it, expect, beforeEach, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';
import { passingReport } from './helpers/build-report.js';

/**
 * A lane works its features strictly in its declared order (project/factory-track-lanes.md):
 * the order is stored as `blocks` edges, a lane is claimed all at once or not at all, send
 * cuts a lane where a later feature waits on another lane and refuses lanes that wait on
 * each other in a loop, and an edge clears once its blocker has merged into the track.
 * A real store, PROJECT.md and dispatcher; claude, git and the merge sink are fakes.
 */

const dataDir = makeTmpDataDir('factory-lane-order');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'me' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig, setFactoryConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const { RunAbortedError, runSeated, refillSeats } = await import('../src/server/agent/claude-run.js');
const { Dispatcher } = await import('../src/server/factory/dispatcher.js');
const { sendTrack, relaneTrack } = await import('../src/server/factory/send.js');
const { chainEdges, cutLanes, laneLoop } = await import('../src/server/factory/lanes.js');
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type UnitRef = import('../src/server/factory/deps.js').UnitRef;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;
type SendDeps = import('../src/server/factory/send.js').SendDeps;

/** The v2 track that hit the bug on 2026-12-06, with its declared lanes and waits. */
const V2_IDS = ['f-n55wh2', 'f-uuj2vo', 'f-r4722v', 'f-37cspy', 'f-ki4sp5', 'f-0e9h6y', 'f-g13em7', 'f-m3x2lx'];
const V2_LANES = [['f-n55wh2'], ['f-uuj2vo', 'f-r4722v', 'f-37cspy', 'f-ki4sp5'], ['f-0e9h6y'], ['f-g13em7', 'f-m3x2lx']];
const V2_AFTER: [string, string][] = [
  ['f-r4722v', 'f-0e9h6y'],
  ['f-g13em7', 'f-n55wh2'],
  ['f-g13em7', 'f-uuj2vo'],
  ['f-ki4sp5', 'f-m3x2lx'],
];

let project: string;
const sendDeps: SendDeps = {
  ensureTrackBranch: async () => ({ branch: 'track/t', worktreePath: join(project, '.wt') }) as never,
  commitPlanning: async () => null,
  readSpec: () => null,
};

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  setFactoryConfig('seats', { total: 8 });
  refillSeats();
  getDatabase().exec('DELETE FROM factory_runs; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_merges');
  project = mkdtempSync(join(tmpdir(), 'cr-lane-order-'));
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

/** A plan with one track "T" holding these open features, in this order. */
function plan(ids: string[]) {
  writeFileSync(join(project, 'PROJECT.md'), `## Track: T\n${ids.map((id) => `- [ ] \`${id}\` Feature ${id}`).join('\n')}\n`);
}

const send = (lanes: string[][], after: [string, string][] = []) =>
  sendTrack({ project: { cwd: project } as never, track: 'T', lanes, after }, sendDeps);

/** Fake engine deps whose agent runs wait until aborted, so a started lane stays claimed. */
function holding() {
  const prepared: UnitRef[] = [];
  const deps: EngineDeps = {
    runClaude: vi.fn((cwd: string, prompt: string, _globs: string[], o: RunOptions = {}) => runSeated(async () => {
      await new Promise((_, reject) => {
        if (o.signal?.aborted) reject(new RunAbortedError());
        o.signal?.addEventListener('abort', () => reject(new RunAbortedError()), { once: true });
      });
      return { isError: false, result: `done${passingReport(prompt)}`, permissionDenials: 0, sessionId: 's' };
    }, o.seat ?? { holder: 'test' }, cwd, o.signal)) as unknown as EngineDeps['runClaude'],
    prepareWorktree: async (unit) => {
      prepared.push(unit);
      return { path: `C:\\wt\\${unit.unitId}`, branch: `factory/${unit.unitId}`, baseBranch: 'track/t' };
    },
    dirtyFiles: async () => [],
    commit: async () => true,
    headCommit: async () => 'sha',
    // In plan order, as the real one reads them: the runner must put a lane back in its own.
    features: (_cwd, ids) => [...ids].sort().map((id) => ({ id, title: `Title ${id}`, spec: null })),
    verifyCommands: () => [],
    runCommand: async () => ({ ok: true, output: '' }),
    tickFeature: async () => undefined,
    tokensUsed: () => 0,
    lastSessionOf: () => null,
    writeSummary: () => 'summary.md',
    planUsage: () => null,
    mergeSink: () => ({ enqueue: () => undefined }),
    notify: () => undefined,
    stepTimeoutMs: () => 60_000,
    now: () => Date.now(),
  };
  return { deps, prepared };
}

/**
 * One dispatch pass: the lanes it starts, each as its features in the order claimed.
 * Then they merge into the track, as the merge queue's handLaneToTrackReview leaves them.
 */
async function wave(): Promise<string[][]> {
  const f = holding();
  const d = new Dispatcher(f.deps);
  const started = await d.tick();
  await vi.waitFor(() => expect(f.prepared).toHaveLength(started.length));
  await d.stop();
  const lanes = f.prepared.map((u) => u.featureIds).sort((a, b) => a[0].localeCompare(b[0]));
  for (const id of lanes.flat()) store.updateItem(project, id, { status: 'open', lane: null, workflow: 'track-review', step: null });
  getDatabase().exec('DELETE FROM factory_runs');
  return lanes;
}

describe('lanes.ts: order, cut and loop', () => {
  it('cuts the v2 lane 2 where its later features wait on other lanes, keeping its order as edges', () => {
    const cut = cutLanes(V2_LANES, V2_AFTER);
    expect(cut).toEqual([['f-n55wh2'], ['f-uuj2vo'], ['f-r4722v', 'f-37cspy'], ['f-ki4sp5'], ['f-0e9h6y'], ['f-g13em7', 'f-m3x2lx']]);
    expect(chainEdges(V2_LANES)).toEqual([
      ['f-r4722v', 'f-uuj2vo'],
      ['f-37cspy', 'f-r4722v'],
      ['f-ki4sp5', 'f-37cspy'],
      ['f-m3x2lx', 'f-g13em7'],
    ]);
    // As sent, uncut, lanes 2 and 4 wait on each other; after the cut nothing loops.
    expect(laneLoop(V2_LANES, [...V2_AFTER, ...chainEdges(V2_LANES)])).toEqual([2, 4, 2]);
    expect(laneLoop(cut, [...V2_AFTER, ...chainEdges(V2_LANES)])).toBeNull();
  });
});

describe('send: declared lanes', () => {
  it('sends the v2 declaration as six lanes and runs it to the end in three waves, no deadlock', async () => {
    plan(V2_IDS);
    const { plan: sent } = await send(V2_LANES, V2_AFTER);
    expect(sent.lanes.map((l) => l.featureIds)).toEqual([
      ['f-n55wh2'],
      ['f-uuj2vo'],
      ['f-r4722v', 'f-37cspy'],
      ['f-ki4sp5'],
      ['f-0e9h6y'],
      ['f-g13em7', 'f-m3x2lx'],
    ]);

    expect(await wave()).toEqual([['f-0e9h6y'], ['f-n55wh2'], ['f-uuj2vo']]);
    // Each waits on lanes now merged into the track, which no longer hold it.
    expect(await wave()).toEqual([['f-g13em7', 'f-m3x2lx'], ['f-r4722v', 'f-37cspy']]);
    expect(await wave()).toEqual([['f-ki4sp5']]);
    // Nothing is left in a lane: every feature reached the track review.
    expect(store.listItems({ projectCwd: project }).filter((i) => i.lane !== null)).toEqual([]);
  });

  it('a lane whose first feature waits on another lane starts nothing until that lane merges, then runs in order', async () => {
    plan(['f-aaa111', 'f-bbb111', 'f-bbb222', 'f-bbb333']);
    await send([['f-aaa111'], ['f-bbb111', 'f-bbb222', 'f-bbb333']], [['f-bbb111', 'f-aaa111']]);
    // Before the fix, lane 2 started f-bbb222 and f-bbb333 here, ahead of f-bbb111.
    expect(await wave()).toEqual([['f-aaa111']]);
    expect(await wave()).toEqual([['f-bbb111', 'f-bbb222', 'f-bbb333']]);
  });

  it('cuts a lane at a waiting feature in its middle: the first part runs, nothing is stranded', async () => {
    plan(['f-aaa111', 'f-aaa222', 'f-aaa333', 'f-ddd111']);
    const { plan: sent } = await send([['f-aaa111', 'f-aaa222', 'f-aaa333'], ['f-ddd111']], [['f-aaa222', 'f-ddd111']]);
    expect(sent.lanes.map((l) => l.featureIds)).toEqual([['f-aaa111'], ['f-aaa222', 'f-aaa333'], ['f-ddd111']]);
    expect(await wave()).toEqual([['f-aaa111'], ['f-ddd111']]);
    expect(await wave()).toEqual([['f-aaa222', 'f-aaa333']]);
    expect(store.listItems({ projectCwd: project }).filter((i) => i.lane !== null)).toEqual([]);
  });

  it('works a lane in its declared order, not the plan order', async () => {
    plan(['f-aaa111', 'f-bbb111', 'f-ccc111']);
    await send([['f-bbb111', 'f-aaa111'], ['f-ccc111']]);
    const f = holding();
    const d = new Dispatcher(f.deps);
    await d.tick();
    await vi.waitFor(() => expect(f.prepared).toHaveLength(2));
    const lane = f.prepared.find((u) => u.lane === 1);
    expect(lane?.featureIds).toEqual(['f-bbb111', 'f-aaa111']);
    // The runner keeps it: deps.features hands them back in plan order, its first prompt names f-bbb111.
    await vi.waitFor(() => expect(f.deps.runClaude).toHaveBeenCalled());
    const prompts = (f.deps.runClaude as unknown as { mock: { calls: [string, string][] } }).mock.calls.map((c) => c[1]);
    const lanePrompt = prompts.find((p) => p.includes('lane 1'));
    expect(lanePrompt?.indexOf('f-bbb111')).toBeLessThan(lanePrompt?.indexOf('f-aaa111') ?? -1);
    await d.stop();
  });

  it('refuses lanes that wait on each other in a loop, naming them, and writes nothing', async () => {
    plan(['f-aaa111', 'f-aaa222', 'f-ccc111', 'f-ccc222']);
    const loop = send(
      [['f-aaa111', 'f-aaa222'], ['f-ccc111', 'f-ccc222']],
      [['f-aaa111', 'f-ccc222'], ['f-ccc111', 'f-aaa222']]
    );
    await expect(loop).rejects.toMatchObject({ status: 400 });
    await expect(loop).rejects.toThrow(/lane 1 \(f-aaa111, f-aaa222\) waits on lane 2 \(f-ccc111, f-ccc222\), which waits on lane 1/);
    expect(store.listItems({ projectCwd: project })).toEqual([]);
  });

  it('refuses one lane out of the plan order, naming both orders, and writes nothing', async () => {
    plan(['f-aaa111', 'f-bbb111']);
    const out = send([['f-bbb111', 'f-aaa111']]);
    await expect(out).rejects.toMatchObject({ status: 400 });
    await expect(out).rejects.toThrow(/PROJECT\.md's order \(f-aaa111, f-bbb111\), not the order sent \(f-bbb111, f-aaa111\): reorder/);
    expect(store.listItems({ projectCwd: project })).toEqual([]);
  });

  it('takes one lane in the plan order and runs it whole', async () => {
    plan(['f-aaa111', 'f-bbb111']);
    const { plan: sent } = await send([['f-aaa111', 'f-bbb111']]);
    expect(sent).toMatchObject({ split: 'declared', lanes: [] });
    expect(store.listItems({ projectCwd: project }).map((i) => [i.featureId, i.lane])).toEqual([
      ['f-aaa111', null],
      ['f-bbb111', null],
    ]);
    expect(store.listDependencies(project)).toEqual([]);
  });
});

describe('dispatcher: a lane is claimed whole', () => {
  it('never claims part of a lane: a blocked feature in the middle holds all of it', async () => {
    plan(['f-aaa111', 'f-aaa222', 'f-zzz111']);
    await send([['f-aaa111', 'f-aaa222'], ['f-zzz111']]);
    // A wait added after the send, into the lane's middle (the send would have cut it).
    store.addDependency({ projectCwd: project, fromFeature: 'f-aaa222', toFeature: 'f-zzz111', type: 'blocks' });
    expect(await wave()).toEqual([['f-zzz111']]);
    expect(await wave()).toEqual([['f-aaa111', 'f-aaa222']]);
  });

  it('a merged blocker frees only a waiter of its own track', () => {
    plan(['f-aaa111']);
    store.createItem({ projectCwd: project, featureId: 'f-aaa111', trackName: 'T', workflow: 'track-review' });
    store.createItem({ projectCwd: project, featureId: 'f-bbb111', trackName: 'T', workflow: 'track', lane: 1 });
    store.createItem({ projectCwd: project, featureId: 'f-ccc111', trackName: 'Inbox', workflow: 'item' });
    for (const from of ['f-bbb111', 'f-ccc111']) store.addDependency({ projectCwd: project, fromFeature: from, toFeature: 'f-aaa111', type: 'blocks' });
    expect(store.readyItems(project).map((i) => i.featureId).sort()).toEqual(['f-aaa111', 'f-bbb111']);
  });
});

describe('split by hand', () => {
  it('makes each new lane\'s order again, and cuts where a later feature waits on another lane', async () => {
    plan(['f-aaa111', 'f-bbb111', 'f-ccc111', 'f-ddd111']);
    await send([['f-aaa111', 'f-bbb111'], ['f-ccc111', 'f-ddd111']]);
    store.addDependency({ projectCwd: project, fromFeature: 'f-ddd111', toFeature: 'f-aaa111', type: 'blocks' });
    const res = relaneTrack({
      project: { cwd: project } as never,
      track: 'T',
      assignment: { 'f-aaa111': 1, 'f-bbb111': 2, 'f-ccc111': 2, 'f-ddd111': 2 },
    });
    // Lane 2 is cut before f-ddd111, which waits on lane 1; its old order edges are gone.
    expect(res.lanes).toEqual([
      { lane: 1, featureIds: ['f-aaa111'] },
      { lane: 2, featureIds: ['f-bbb111', 'f-ccc111'] },
      { lane: 3, featureIds: ['f-ddd111'] },
    ]);
    const edges = store.listDependencies(project).map((d) => [d.fromFeature, d.toFeature, d.inferred]).sort();
    expect(edges).toEqual([
      ['f-ccc111', 'f-bbb111', true],
      ['f-ddd111', 'f-aaa111', false],
      ['f-ddd111', 'f-ccc111', true],
    ]);
  });
});
