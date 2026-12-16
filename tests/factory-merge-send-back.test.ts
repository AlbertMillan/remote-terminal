import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * A merge-queue entry parked on a failed verify goes back to its builder with a note
 * (f-63wo4y): `release|changes --note` and the board's "Send back to the builder" do one
 * send-back; the entry is discarded, the unit gets a review-fix turn with the note and the
 * failing output, then verify and review again, and its merge step queues a new entry.
 * Any other merge park, a Land, and an entry not parked stay as they were. A real store
 * and database in a temp folder; claude behind fake EngineDeps, no git.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-factory-send-back-'));
const configPath = join(dataDir, 'config.json');
// Review by "me": the review after the fix parks for the user without a reviewer agent.
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'me' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const parks = await import('../src/server/factory/parks.js');
const runState = await import('../src/server/factory/run-state.js');
const mergeStore = await import('../src/server/factory/merge-queue-store.js');
const { runUnit } = await import('../src/server/factory/runner.js');
const { registerTemplate } = await import('../src/server/factory/templates.js');
const { ASKED_CHANGES_NOTE, MERGE_VERIFY_NOTE } = await import('../src/server/factory/review-step.js');
const { sendBackMerge, UnitCommandError } = await import('../src/server/factory/unit-commands.js');
const { unitActions, unitStop } = await import('../src/server/factory/unit-actions.js');
const { listDecisions } = await import('../src/server/manager/decisions.js');
const { buildFactoryBoard } = await import('../src/server/factory/board.js');
const { registerFactoryRoutes } = await import('../src/server/factory/factory-routes.js');
const { registerFactoryBoardRoutes } = await import('../src/server/factory/board-routes.js');
const { isInside } = await import('../src/server/utils/paths.js');
const { passingReport } = await import('./helpers/build-report.js');
type FactoryRouteDeps = import('../src/server/factory/factory-routes.js').FactoryRouteDeps;
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;
type FactoryParkKind = import('../src/shared/protocol.js').FactoryParkKind;
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type MergeEntry = import('../src/server/factory/merge-sink.js').MergeEntry;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;

let project: string;
let app: FastifyInstance;

const FAILED = 'Verification failed in C:\\wt\\x after merging main in: FAIL tests/sidecar.test.ts > restarts the sidecar';
const NOTE = 'The sidecar test needs the new env var: set it in the fixture.';

function deps(): FactoryRouteDeps {
  const sessions: Record<string, Partial<SessionMetadata>> = { 'sess-main': { id: 'sess-main', cwd: project, spawnedBy: null } };
  return {
    intake: { ask: async () => '' },
    send: { ensureTrackBranch: async () => ({}) as never, commitPlanning: async () => null, readSpec: () => null },
    findProject: (cwd) => (cwd === project ? { cwd: project } : null),
    projectForCwd: (cwd) => (isInside(project, cwd) ? { cwd: project } : null),
    sessionForToken: (token) => (token === 'tok-main' ? 'sess-main' : null),
    getSession: (id) => (sessions[id] as SessionMetadata) ?? null,
    trackOfFolder: () => null,
  };
}

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  getDatabase().exec(
    'DELETE FROM factory_merges; DELETE FROM factory_runs; DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_parks; DELETE FROM factory_check_results; DELETE FROM factory_build_reports; DELETE FROM agent_runs; DELETE FROM factory_decisions'
  );
  project = mkdtempSync(join(tmpdir(), 'cr-fac-sendback-'));
  writeFileSync(join(project, 'PROJECT.md'), '## Track: Search\n- [ ] `f-trk001` One\n- [ ] `f-trk002` Two\n\n## Track: Inbox\n- [ ] `f-loose1` Loose\n');
  app = Fastify();
  registerFactoryRoutes(app, deps());
  registerFactoryBoardRoutes(app);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  rmSync(project, { recursive: true, force: true });
});

const agent = (action: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `/api/agent/factory/${action}`, payload, headers: { authorization: 'Bearer tok-main' } });

interface UnitSpec {
  unitId: string;
  featureIds: string[];
  trackName: string;
  workflow: string;
  lane?: number;
  /** What the walk recorded up to the hand-off. */
  outcomes: Record<string, string>;
  skipped: string[];
}

const ITEM: UnitSpec = {
  unitId: 'f-loose1',
  featureIds: ['f-loose1'],
  trackName: 'Inbox',
  workflow: 'item',
  outcomes: { shape: 'done', implement: 'done', verify: 'pass', 'self-review': 'pass', summary: 'done', review: 'approved' },
  skipped: ['mockup', 'fix', 'review-fix'],
};
const TRACK: UnitSpec = {
  unitId: 'track:Search',
  featureIds: ['f-trk001', 'f-trk002'],
  trackName: 'Search',
  workflow: 'track',
  outcomes: { features: 'done', verify: 'pass', 'self-review': 'pass', summary: 'done', review: 'approved' },
  skipped: ['fix', 'review-fix', 'next-feature'],
};
const LANE: UnitSpec = { ...TRACK, unitId: 'lane:Search:1', featureIds: ['f-trk001'], lane: 1 };
const TRACK_REVIEW: UnitSpec = {
  unitId: 'track:Search',
  featureIds: ['f-trk001', 'f-trk002'],
  trackName: 'Search',
  workflow: 'track-review',
  outcomes: { verify: 'pass', review: 'approved' },
  skipped: ['review-fix'],
};

const branchOf = (unitId: string) => `factory/${unitId}`;
const wtOf = (unitId: string) => `C:\\wt\\${unitId}`;

/** A unit handed to the merge queue, whose entry parked as `kind` (verify-failed by default). */
function parkedMerge(u: UnitSpec, kind: FactoryParkKind = 'verify-failed', mergeKind: 'item' | 'track' = u.workflow === 'item' || u.lane != null ? 'item' : 'track') {
  for (const id of u.featureIds) {
    store.createItem({ projectCwd: project, featureId: id, trackName: u.trackName, workflow: u.workflow, ...(u.lane != null ? { lane: u.lane } : {}) });
    store.updateItem(project, id, { status: 'parked', step: 'merge' });
  }
  const state = runState.ensureRunState(project, u.unitId);
  state.progress.outcomes = { ...u.outcomes };
  state.progress.skipped = [...u.skipped];
  // Both fix loops spent before the merge: a send-back must give them back.
  state.progress.loops = { fix: 2, 'review-fix': 2 };
  runState.saveRunState(project, u.unitId, {
    progress: state.progress,
    handedOffAt: new Date().toISOString(),
    branch: branchOf(u.unitId),
    worktreePath: wtOf(u.unitId),
    baseBranch: 'main',
  });
  const entry = mergeStore.insertMerge({
    projectCwd: project,
    kind: mergeKind,
    branch: branchOf(u.unitId),
    worktreePath: wtOf(u.unitId),
    baseBranch: 'main',
    featureIds: [...u.featureIds],
    ...(mergeKind === 'track' ? { trackName: u.trackName } : {}),
  });
  mergeStore.updateMerge(entry.id, { status: 'parked', detail: FAILED });
  parks.openPark(project, u.unitId, { kind, step: 'merge', reason: FAILED });
  return entry;
}

/** Everything a refused send-back could have written. */
function snapshot(u: UnitSpec) {
  const state = runState.getRunState(project, u.unitId);
  return JSON.stringify({
    items: u.featureIds.map((id) => store.getItem(project, id)),
    progress: state?.progress,
    handedOffAt: state?.handedOffAt,
    parks: parks.parkHistory(project, u.unitId),
    merges: mergeStore.listMerges(project, ['queued', 'holding', 'running', 'merged', 'parked', 'discarded']),
    decisions: listDecisions({ projectCwd: project }).length,
  });
}

/** Fake claude: records each run's step and prompt. The merge sink records each hand-off. */
function fake() {
  const runs: { step: string; prompt: string }[] = [];
  const handoffs: MergeEntry[] = [];
  const engine: EngineDeps = {
    runClaude: vi.fn(async (_cwd: string, prompt: string, _globs: string[], o: RunOptions = {}) => {
      const step = o.tag?.stage ?? '?';
      runs.push({ step, prompt });
      const result = step === 'self-review' ? '{"verdict": "pass", "findings": []}' : `${step} done${passingReport(prompt)}`;
      return { isError: false, result, permissionDenials: 0, sessionId: `sess-${runs.length}` };
    }) as unknown as EngineDeps['runClaude'],
    prepareWorktree: async (unit) => ({ path: wtOf(unit.unitId), branch: branchOf(unit.unitId), baseBranch: 'main' }),
    dirtyFiles: async () => [],
    commit: async () => true,
    headCommit: async () => 'sha1',
    features: (_cwd, ids) => ids.map((id) => ({ id, title: `Title ${id}`, spec: `project/${id}.md` })),
    verifyCommands: () => [],
    runCommand: async () => ({ ok: true, output: '', code: 0 }),
    tickFeature: async () => {},
    tokensUsed: () => 0,
    lastSessionOf: () => null,
    writeSummary: () => 'summary.md',
    planUsage: () => null,
    mergeSink: () => ({ enqueue: (e: MergeEntry) => void handoffs.push(e) }),
    notify: () => {},
    stepTimeoutMs: () => 60_000,
    now: () => Date.now(),
  };
  return { engine, runs, handoffs };
}

const OWNER = { owner: 'run:test', kind: 'run' as const };
async function run(u: UnitSpec) {
  for (const id of u.featureIds) expect(store.claimItem(project, id, OWNER).ok).toBe(true);
  const f = fake();
  const ref = { projectCwd: project, unitId: u.unitId, trackName: u.trackName, isTrack: u.workflow !== 'item', lane: u.lane ?? null, featureIds: [...u.featureIds] };
  const end = await runUnit({ ref, workflow: u.workflow, owner: OWNER.owner, modelTier: null }, f.engine, { signal: new AbortController().signal });
  return { ...f, end };
}

describe('the actions on a verify-failed merge park', () => {
  it('lists release, changes and retry, and factory status shows all three', async () => {
    parkedMerge(ITEM);
    expect(unitActions(unitStop(project, 'f-loose1')!)).toEqual(['release', 'changes', 'retry']);
    const res = await app.inject({ method: 'GET', url: '/api/agent/factory/status', headers: { authorization: 'Bearer tok-main' } });
    const [p] = res.json().parked;
    expect(p).toMatchObject({ unitId: 'f-loose1', kind: 'verify-failed', step: 'merge', actions: ['release', 'changes', 'retry'] });
  });

  it('a conflict or other merge park, a Land, and an entry not parked offer no send-back and refuse it as before', async () => {
    const entry = parkedMerge(ITEM, 'other');
    expect(unitActions(unitStop(project, 'f-loose1')!)).toEqual(['retry']);
    let before = snapshot(ITEM);
    const r = await agent('release', { target: 'f-loose1', note: NOTE });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('f-loose1 is parked in the merge queue: retry it');
    expect((await agent('changes', { target: 'f-loose1', note: NOTE })).statusCode).toBe(409);
    expect(snapshot(ITEM)).toBe(before);

    // The same entry, verify-failed, but queued, holding or running: nothing to send back.
    parks.closePark(project, 'f-loose1', 'released');
    parks.openPark(project, 'f-loose1', { kind: 'verify-failed', step: 'merge', reason: FAILED });
    for (const status of ['queued', 'holding', 'running'] as const) {
      mergeStore.updateMerge(entry.id, { status });
      expect(unitActions(unitStop(project, 'f-loose1')!)).toEqual([]);
      before = snapshot(ITEM);
      expect((await agent('release', { target: 'f-loose1', note: NOTE })).statusCode).toBe(409);
      expect(snapshot(ITEM)).toBe(before);
    }

    // A Land is never a unit's entry: the board offers no send-back on it.
    const land = mergeStore.insertMerge({ projectCwd: project, kind: 'session-land', branch: 'track/search', worktreePath: project, baseBranch: 'main', featureIds: [], trackName: 'Search' });
    mergeStore.updateMerge(land.id, { status: 'parked', detail: FAILED });
    const board = buildFactoryBoard({ projectCwd: project, dispatch: null });
    expect(board.merges.find((m) => m.id === land.id)?.sendBack).toBe(false);
    const res = await app.inject({ method: 'POST', url: `/api/factory/merges/${land.id}/send-back`, payload: { note: NOTE } });
    expect(res.statusCode).toBe(409);
  });
});

describe('refusals, before any write', () => {
  it('no note, or only whitespace, names the two choices; approve and a board approval stay refused', async () => {
    const entry = parkedMerge(ITEM);
    const before = snapshot(ITEM);
    for (const payload of [{ target: 'f-loose1' }, { target: 'f-loose1', note: '   ' }]) {
      const res = await agent('release', payload);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/retry it, or send it back to the builder with a note/);
    }
    const board = await app.inject({ method: 'POST', url: '/api/factory/items/f-loose1/release', payload: { cwd: project } });
    expect(board.statusCode).toBe(409);
    expect(board.json().error).toMatch(/retry it, or send it back to the builder with a note/);
    const blank = await app.inject({ method: 'POST', url: `/api/factory/merges/${entry.id}/send-back`, payload: { note: '  ' } });
    expect(blank.statusCode).toBe(409);
    expect((await agent('approve', { target: 'f-loose1' })).statusCode).toBe(409);
    const approved = await app.inject({ method: 'POST', url: '/api/factory/items/f-loose1/release', payload: { cwd: project, outcome: 'approved', note: NOTE } });
    expect(approved.statusCode).toBe(409);
    expect(snapshot(ITEM)).toBe(before);
  });

  it('an entry that stopped being parked (a concurrent Retry) refuses it with nothing changed', () => {
    const entry = parkedMerge(ITEM);
    const stop = unitStop(project, 'f-loose1')!;
    // Retry won the race after the facts were read.
    mergeStore.updateMerge(entry.id, { status: 'queued', detail: null });
    const before = snapshot(ITEM);
    expect(() => sendBackMerge(project, 'f-loose1', { note: NOTE, by: 'sess-main', stop })).toThrow(UnitCommandError);
    expect(() => sendBackMerge(project, 'f-loose1', { note: NOTE, by: 'sess-main', stop })).toThrow('That merge entry is no longer parked');
    expect(snapshot(ITEM)).toBe(before);
  });

  it('a lead item that is not parked refuses it before the entry is discarded', () => {
    parkedMerge(TRACK);
    store.updateItem(project, 'f-trk001', { status: 'open' });
    // Another item of the unit still is, so the unit itself reads as parked.
    const stop = unitStop(project, 'f-trk001')!;
    expect(stop.parked).toBe(true);
    const before = snapshot(TRACK);
    expect(() => sendBackMerge(project, 'f-trk001', { note: NOTE, by: 'sess-main', stop })).toThrow('f-trk001 is not parked');
    expect(snapshot(TRACK)).toBe(before);
  });

  for (const [name, steps] of [
    ['neither review nor review-fix', ['verify', 'merge']],
    ['a review but no review-fix', ['verify', 'review', 'merge']],
  ] as const) {
    it(`a workflow with ${name} is offered no send-back, on any door`, async () => {
      const workflow = `custom-${steps.join('-')}`;
      registerTemplate({ name: workflow, steps: steps.map((id) => ({ id, handler: id, needs: [] })) });
      const u: UnitSpec = { ...ITEM, workflow };
      const entry = parkedMerge(u, 'verify-failed', 'item');
      expect(unitActions(unitStop(project, 'f-loose1')!)).toEqual(['retry']);
      expect(buildFactoryBoard({ projectCwd: project, dispatch: null }).merges.find((m) => m.id === entry.id)?.sendBack).toBe(false);
      const before = snapshot(u);
      for (const verb of ['release', 'changes']) {
        const res = await agent(verb, { target: 'f-loose1', note: NOTE });
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toBe('f-loose1 is parked in the merge queue: retry it');
      }
      expect(snapshot(u)).toBe(before);
    });
  }
});

describe('the send-back', () => {
  for (const verb of ['release', 'changes'] as const) {
    it(`\`${verb} --note\` discards the entry, leaves the queue and reopens the unit for review-fix`, async () => {
      const entry = parkedMerge(ITEM);
      const res = await agent(verb, { target: 'f-loose1', note: NOTE });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ featureId: 'f-loose1', unitId: 'f-loose1', action: verb });

      const row = mergeStore.getMerge(entry.id)!;
      expect(row).toMatchObject({ status: 'discarded', discardedBy: 'sess-main', discardedReason: NOTE });
      expect(mergeStore.latestMergeFor(project, branchOf('f-loose1'))).toBeNull();
      const state = runState.getRunState(project, 'f-loose1')!;
      expect(state.handedOffAt).toBeNull();
      expect(state.progress.outcomes.review).toBe('changes');
      expect(state.progress.skipped).not.toContain('review-fix');
      expect(state.progress.loops).toMatchObject({ fix: 0, 'review-fix': 0 });
      expect(state.progress.notes[ASKED_CHANGES_NOTE]).toBe(NOTE);
      expect(state.progress.notes[MERGE_VERIFY_NOTE]).toBe(FAILED);
      expect(store.getItem(project, 'f-loose1')?.status).toBe('open');
      expect(parks.parkHistory(project, 'f-loose1')[0]).toMatchObject({ kind: 'verify-failed', step: 'merge', endedBy: 'released', actor: 'sess-main', note: NOTE });
      expect(listDecisions({ projectCwd: project })[0]).toMatchObject({ unitId: 'f-loose1', action: 'changes', note: NOTE });
      expect(unitActions(unitStop(project, 'f-loose1')!)).toEqual([]);
    });
  }

  it('the board shows it as available and its button sends it back the same way', async () => {
    const entry = parkedMerge(ITEM);
    expect(buildFactoryBoard({ projectCwd: project, dispatch: null }).merges.find((m) => m.id === entry.id)?.sendBack).toBe(true);
    const res = await app.inject({ method: 'POST', url: `/api/factory/merges/${entry.id}/send-back`, payload: { note: NOTE } });
    expect(res.statusCode).toBe(200);
    expect(mergeStore.getMerge(entry.id)).toMatchObject({ status: 'discarded', discardedBy: 'board', discardedReason: NOTE });
    expect(store.getItem(project, 'f-loose1')?.status).toBe('open');
    // Gone from the board's list with its row kept.
    expect(buildFactoryBoard({ projectCwd: project, dispatch: null }).merges.find((m) => m.id === entry.id)).toBeUndefined();
  });

  for (const [name, u] of [
    ['an item', ITEM],
    ['a whole track', TRACK],
    ['a lane', LANE],
    ['a track-review unit', TRACK_REVIEW],
  ] as const) {
    it(`${name}: the first builder step is review-fix, with the note and the failing output`, async () => {
      parkedMerge(u);
      expect((await agent('changes', { target: u.featureIds[0], note: NOTE })).statusCode).toBe(200);
      for (const id of u.featureIds) expect(store.getItem(project, id)?.status).toBe('open');
      const { runs, end } = await run(u);
      expect(runs[0].step).toBe('review-fix');
      expect(runs[0].prompt).toContain(NOTE);
      expect(runs[0].prompt).toContain(FAILED);
      // The failing output went to the fix turn only: never kept as a request.
      const notes = runState.getRunState(project, u.unitId)!.progress.notes;
      expect(notes[MERGE_VERIFY_NOTE]).toBeUndefined();
      expect(JSON.stringify(notes)).not.toContain('sidecar.test.ts');
      // Then verify and review again (review by "me" waits for the user): no fix loop
      // parked at its cap first.
      expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review: /) });
    });
  }

  it('after the fix it is reviewed again, and its merge step queues a new entry for the branch', async () => {
    const entry = parkedMerge(ITEM);
    expect((await agent('release', { target: 'f-loose1', note: NOTE })).statusCode).toBe(200);
    const first = await run(ITEM);
    // Review by "me": it waits for the user's review after the fix and its checks.
    expect(first.end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review: waiting for you/) });
    expect(first.runs.map((r) => r.step)).toEqual(['review-fix', 'self-review', 'summary']);
    expect(first.handoffs).toEqual([]);

    expect((await agent('approve', { target: 'f-loose1' })).statusCode).toBe(200);
    const second = await run(ITEM);
    expect(second.end).toMatchObject({ kind: 'handed-off' });
    expect(second.handoffs).toEqual([expect.objectContaining({ kind: 'item', branch: branchOf('f-loose1'), featureIds: ['f-loose1'] })]);
    // The queue's idempotency reads the branch's newest entry: the discarded one is not it,
    // so enqueueMerge inserts a new entry rather than handing the old parked ticket back.
    expect(mergeStore.latestMergeFor(project, branchOf('f-loose1'))).toBeNull();
    expect(mergeStore.getMerge(entry.id)?.status).toBe('discarded');
    expect(runState.getRunState(project, 'f-loose1')?.handedOffAt).not.toBeNull();
  });
});
