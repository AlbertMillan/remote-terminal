import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * Fuller factory status (project/factory-status-detail.md): `unitActions()` for every
 * park kind, a unit in the merge queue, one a session holds and an open one; the list's
 * new fields beside every old one; `GET /api/agent/factory/status/unit?target=` for an item,
 * a track and a lane's item, 404 for an unknown target and 403 for another project's cwd.
 * A real store and database in a temp folder; no git, no agent.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-factory-status-detail-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const intakeStore = await import('../src/server/factory/intake-store.js');
const parks = await import('../src/server/factory/parks.js');
const runState = await import('../src/server/factory/run-state.js');
const { insertMerge, updateMerge } = await import('../src/server/factory/merge-queue-store.js');
const { recordCheckResult } = await import('../src/server/factory/check-results.js');
const { recordBuildReport } = await import('../src/server/factory/build-report.js');
const { writeMockupState } = await import('../src/server/factory/mockup-files.js');
const { sessionOwner } = await import('../src/server/factory/session-claims.js');
const { unitActions, unitStop, actionRefusal } = await import('../src/server/factory/unit-actions.js');
const { registerFactoryRoutes } = await import('../src/server/factory/factory-routes.js');
const { isInside } = await import('../src/server/utils/paths.js');
type FactoryRouteDeps = import('../src/server/factory/factory-routes.js').FactoryRouteDeps;
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;
type FactoryParkKind = import('../src/shared/protocol.js').FactoryParkKind;

let project: string;
let other: string;
let app: FastifyInstance;

const TOKENS: Record<string, string> = { 'tok-main': 'sess-main', 'tok-kid': 'sess-kid' };

function deps(): FactoryRouteDeps {
  return {
    intake: { ask: async () => '' },
    send: { ensureTrackBranch: async () => ({}) as never, commitPlanning: async () => null, readSpec: () => null },
    findProject: (cwd) => (cwd === project ? { cwd: project } : null),
    projectForCwd: (cwd) => (isInside(project, cwd) ? { cwd: project } : isInside(other, cwd) ? { cwd: other } : null),
    sessionForToken: (token) => TOKENS[token] ?? null,
    getSession: (id) =>
      ({ 'sess-main': { id, cwd: project }, 'sess-kid': { id, cwd: project, spawnedBy: 'sess-main' } } as Record<string, SessionMetadata>)[id] ?? null,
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
    'DELETE FROM factory_merges; DELETE FROM factory_runs; DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_parks; DELETE FROM factory_check_results; DELETE FROM factory_build_reports'
  );
  project = mkdtempSync(join(tmpdir(), 'cr-fsd-proj-'));
  other = mkdtempSync(join(tmpdir(), 'cr-fsd-other-'));
  writeFileSync(join(project, 'PROJECT.md'), '## Track: Search\n- [ ] `f-trk001` One\n- [ ] `f-trk002` Two\n\n## Track: Inbox\n- [ ] `f-loose1` Loose\n');
  app = Fastify();
  registerFactoryRoutes(app, deps());
  await app.ready();
});
afterEach(async () => {
  await app.close();
  rmSync(project, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const get = (url: string, token = 'tok-main') => app.inject({ method: 'GET', url, headers: bearer(token) });

/** A loose item parked at `step` with a park row of `kind` (none: a park from before the history). */
function parkedItem(id: string, step: string | null, kind: FactoryParkKind | null, extra: { reason?: string; detail?: string | null } = {}) {
  store.createItem({ projectCwd: project, featureId: id, trackName: 'Inbox', workflow: 'item' });
  store.updateItem(project, id, { status: 'parked', ...(step ? { step } : {}) });
  const state = runState.ensureRunState(project, id);
  state.progress.parked = step;
  runState.saveRunState(project, id, { progress: state.progress, parkReason: extra.reason ?? `${step}: parked`, worktreePath: 'C:\\wt\\x', branch: `factory/${id}`, baseBranch: 'main' });
  if (kind) parks.openPark(project, id, { kind, step, reason: extra.reason ?? `${step}: parked`, detail: extra.detail ?? null });
}

const actionsOf = (id: string) => {
  const stop = unitStop(project, id);
  if (!stop) throw new Error(`no unit for ${id}`);
  return unitActions(stop);
};

describe('unitActions()', () => {
  it('gives each park kind the commands that settle it', () => {
    const cases: [FactoryParkKind, string | null, string[]][] = [
      ['failed-launch', 'implement', ['retry']],
      ['timeout', 'implement', ['retry']],
      ['killed', 'review', ['retry']],
      ['step-failed', 'verify', ['retry']],
      ['verify-failed', 'fix', ['release']],
      ['review-escalated', 'review', ['approve', 'changes']],
      ['review-waiting', 'review', ['approve', 'changes']],
      ['loop-cap', 'fix', ['release']],
      ['stuck', 'self-review', ['release']],
      ['runaway', 'implement', ['release']],
      ['runaway', 'review', ['release']],
      ['report-gate', 'merge', ['release']],
      ['dirty-worktree', null, ['release']],
      ['other', null, ['release']],
      ['cancelled', null, []],
    ];
    cases.forEach(([kind, step, want], n) => {
      const id = `f-kind${n.toString().padStart(2, '0')}`;
      parkedItem(id, step, kind);
      expect(actionsOf(id), `${kind} at ${step}`).toEqual(want);
    });
  });

  it('a stuck review can also be approved or sent back, as the board does', () => {
    parkedItem('f-stuck01', 'review', 'stuck', { detail: 'src/a.ts' });
    expect(actionsOf('f-stuck01')).toEqual(['release', 'approve', 'changes']);
  });

  it('a mockup: approve and changes while revisions are left; release when no page was written', () => {
    parkedItem('f-mock001', 'mockup', 'mockup');
    const state = runState.getRunState(project, 'f-mock001')!;
    writeMockupState(state.progress, { session: 's', revisions: 1, comment: null, ready: true });
    runState.saveRunState(project, 'f-mock001', { progress: state.progress });
    expect(actionsOf('f-mock001')).toEqual(['approve', 'changes']);

    writeMockupState(state.progress, { session: 's', revisions: 3, comment: null, ready: true });
    runState.saveRunState(project, 'f-mock001', { progress: state.progress });
    expect(actionsOf('f-mock001')).toEqual(['approve']);
    expect(actionRefusal(unitStop(project, 'f-mock001')!, 'f-mock001')).toBe('f-mock001 waits on a mockup already revised 3 times: approve it');

    writeMockupState(state.progress, { session: null, revisions: 0, comment: null, ready: false });
    runState.saveRunState(project, 'f-mock001', { progress: state.progress });
    expect(actionsOf('f-mock001')).toEqual(['release']);
  });

  it('a shaping question takes an answer; a shaping run with no question takes another round', () => {
    parkedItem('f-quest01', 'shape', 'question');
    intakeStore.insertIntake({ projectCwd: project, featureId: 'f-quest01', source: 'intake' });
    intakeStore.updateIntake(project, 'f-quest01', { question: { question: 'Which?', options: ['a', 'b'], default: 'a' } });
    expect(actionsOf('f-quest01')).toEqual(['answer']);
    parkedItem('f-quest02', 'shape', 'question');
    expect(actionsOf('f-quest02')).toEqual(['release']);
  });

  it('a park from before the park history goes by its step', () => {
    parkedItem('f-legacy1', 'review', null);
    expect(actionsOf('f-legacy1')).toEqual(['approve', 'changes']);
    parkedItem('f-legacy2', 'fix', null);
    expect(actionsOf('f-legacy2')).toEqual(['release']);
  });

  it('a unit handed to the merge queue: retry once its entry parked (and a send-back on a failed verify), nothing while it merges', () => {
    store.createItem({ projectCwd: project, featureId: 'f-merge01', trackName: 'Inbox', workflow: 'item' });
    runState.ensureRunState(project, 'f-merge01');
    runState.saveRunState(project, 'f-merge01', { handedOffAt: new Date().toISOString(), branch: 'factory/m', worktreePath: 'C:\\wt\\m', baseBranch: 'main' });
    const entry = insertMerge({ projectCwd: project, kind: 'item', branch: 'factory/m', worktreePath: 'C:\\wt\\m', baseBranch: 'main', featureIds: ['f-merge01'] });
    expect(actionsOf('f-merge01')).toEqual([]);

    store.updateItem(project, 'f-merge01', { status: 'parked' });
    updateMerge(entry.id, { status: 'parked', detail: 'npm test failed' });
    parks.openPark(project, 'f-merge01', { kind: 'other', step: 'merge', reason: 'conflict in a.ts' });
    expect(actionsOf('f-merge01')).toEqual(['retry']);
    parks.closePark(project, 'f-merge01', 'released');
    parks.openPark(project, 'f-merge01', { kind: 'verify-failed', step: 'merge', reason: 'npm test failed' });
    expect(actionsOf('f-merge01')).toEqual(['release', 'changes', 'retry']);
  });

  it('a unit a session holds, and an open one, take nothing', () => {
    store.createItem({ projectCwd: project, featureId: 'f-held001', trackName: 'Inbox', workflow: 'item' });
    expect(actionsOf('f-held001')).toEqual([]);
    expect(store.claimForSession(project, ['f-held001'], sessionOwner('sess-kid')).ok).toBe(true);
    const stop = unitStop(project, 'f-held001')!;
    expect(stop.holder).toBe('sess-kid');
    expect(unitActions(stop)).toEqual([]);
    expect(actionRefusal(stop, 'f-held001')).toMatch(/^f-held001 is held by the terminal session sess-kid/);
    // Even were it marked parked meanwhile, a held unit is never offered a release.
    expect(unitActions({ ...stop, parked: true })).toEqual([]);
  });
});

describe('factory status, the list', () => {
  it('adds kind, file, since and actions per parked unit, keeping every old field', async () => {
    parkedItem('f-stuck01', 'self-review', 'stuck', { reason: 'self-review: stuck: same finding', detail: 'src/merge_queue.rs' });
    const res = await get('/api/agent/factory/status');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['backlog', 'closed', 'dispatch', 'items', 'merges', 'parked']);
    const [p] = body.parked;
    expect(p).toEqual({
      unitId: 'f-stuck01',
      featureIds: ['f-stuck01'],
      step: 'self-review',
      reason: 'self-review: stuck: same finding',
      question: null,
      kind: 'stuck',
      file: 'src/merge_queue.rs',
      since: parks.openParkOf(project, 'f-stuck01')?.startedAt,
      actions: ['release'],
    });
  });

  it("lists a merge-queue park as parked, with its entry's detail", async () => {
    store.createItem({ projectCwd: project, featureId: 'f-merge01', trackName: 'Inbox', workflow: 'item' });
    store.updateItem(project, 'f-merge01', { status: 'parked', step: 'merge' });
    runState.ensureRunState(project, 'f-merge01');
    runState.saveRunState(project, 'f-merge01', { handedOffAt: new Date().toISOString(), branch: 'factory/m' });
    const entry = insertMerge({ projectCwd: project, kind: 'item', branch: 'factory/m', worktreePath: 'C:\\wt\\m', baseBranch: 'main', featureIds: ['f-merge01'] });
    updateMerge(entry.id, { status: 'parked', detail: 'npm test failed: 2 tests' });
    parks.openPark(project, 'f-merge01', { kind: 'verify-failed', step: 'merge', reason: 'npm test failed: 2 tests' });
    const [p] = (await get('/api/agent/factory/status')).json().parked;
    // A failed verify can also go back to the builder with a note (f-63wo4y).
    expect(p).toMatchObject({ unitId: 'f-merge01', step: 'merge', reason: 'npm test failed: 2 tests', kind: 'verify-failed', actions: ['release', 'changes', 'retry'] });
  });
});

describe('factory status <target>', () => {
  function trackWithLanes() {
    store.createItem({ projectCwd: project, featureId: 'f-trk001', trackName: 'Search', workflow: 'track', lane: 1 });
    store.createItem({ projectCwd: project, featureId: 'f-trk002', trackName: 'Search', workflow: 'track', lane: 2 });
  }

  it("an item: its park in full, checks per round, open criteria, cost and past parks", async () => {
    parkedItem('f-loose1', 'review', 'review-escalated', { reason: 'review: escalated: 2 fix loops\n\nlong verdict text' });
    const state = runState.getRunState(project, 'f-loose1')!;
    runState.saveRunState(project, 'f-loose1', { lastCommit: 'abc123' });
    recordCheckResult(project, 'f-loose1', {
      step: 'review',
      featureId: 'f-loose1',
      sessionId: null,
      verdict: 'changes',
      round: 1,
      findings: [{ severity: 'important', title: 'Retry loops forever', file: 'src/a.ts', line: 12, detail: 'long detail' }],
    }, Date.parse(state.createdAt) + 1000);
    recordBuildReport(project, 'f-loose1', {
      step: 'implement',
      featureId: 'f-loose1',
      sessionId: null,
      report: {
        summary: 's',
        closed: [],
        openBlocking: [],
        unverified: [],
        openNote: [],
        toReview: [],
        criteria: [
          { id: 'C1', text: 'It retries', status: 'closed' },
          { id: 'C2', text: 'It stops after 3', status: 'open-blocking' },
        ],
        missingHeadings: [],
        blocking: true,
      },
    }, Date.parse(state.createdAt) + 2000);

    const res = await get('/api/agent/factory/status/unit?target=f-loose1');
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d).toMatchObject({
      unitId: 'f-loose1',
      track: 'Inbox',
      featureIds: ['f-loose1'],
      parked: { kind: 'review-escalated', reason: 'review: escalated: 2 fix loops\n\nlong verdict text', actions: ['approve', 'changes'] },
      merge: null,
      checks: [{ step: 'review', round: 1, verdict: 'changes', findings: [{ severity: 'important', title: 'Retry loops forever', file: 'src/a.ts', line: 12 }] }],
      openCriteria: [{ featureId: 'f-loose1', id: 'C2', text: 'It stops after 3' }],
      pastParks: [{ kind: 'review-escalated', step: 'review', end: null, endedBy: null }],
      worktreePath: 'C:\\wt\\x',
      branch: 'factory/f-loose1',
      lastCommit: 'abc123',
    });
    expect(d.items.map((i: { featureId: string }) => i.featureId)).toEqual(['f-loose1']);
  });

  it('never prints $0: no run yet says so', async () => {
    parkedItem('f-loose1', 'fix', 'loop-cap');
    const d = (await get('/api/agent/factory/status/unit?target=f-loose1')).json();
    expect(d.cost).toEqual({ runs: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: null, note: 'no agent run yet' });
  });

  it('a track name means its unit (with lanes, the first lane); a lane item means its lane', async () => {
    trackWithLanes();
    const byTrack = await get(`/api/agent/factory/status/unit?target=${encodeURIComponent('Search')}`);
    expect(byTrack.statusCode).toBe(200);
    expect(byTrack.json()).toMatchObject({ unitId: 'lane:Search:1', track: 'Search', featureIds: ['f-trk001'] });
    const byItem = (await get('/api/agent/factory/status/unit?target=f-trk002')).json();
    expect(byItem).toMatchObject({ unitId: 'lane:Search:2', featureIds: ['f-trk002'], parked: null });
  });

  it('a whole track', async () => {
    store.createItem({ projectCwd: project, featureId: 'f-trk001', trackName: 'Search', workflow: 'track' });
    store.createItem({ projectCwd: project, featureId: 'f-trk002', trackName: 'Search', workflow: 'track' });
    const d = (await get('/api/agent/factory/status/unit?target=Search')).json();
    expect(d).toMatchObject({ unitId: 'track:Search', featureIds: ['f-trk001', 'f-trk002'] });
  });

  it('404 for an unknown target; 403 for another project; open to a started session', async () => {
    expect((await get('/api/agent/factory/status/unit?target=f-nothere')).statusCode).toBe(404);
    expect((await get('/api/agent/factory/status/unit?target=No%20such%20track')).statusCode).toBe(404);
    parkedItem('f-loose1', 'fix', 'loop-cap');
    const cross = await get(`/api/agent/factory/status/unit?target=f-loose1&cwd=${encodeURIComponent(other)}`);
    expect(cross.statusCode).toBe(403);
    expect((await get('/api/agent/factory/status/unit?target=f-loose1', 'tok-kid')).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/agent/factory/status/unit?target=f-loose1' })).statusCode).toBe(401);
  });
});
