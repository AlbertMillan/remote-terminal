import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * Act on stopped items from the CLI (project/factory-agent-commands.md): the five agent
 * routes (release, approve, changes, retry, answer) accepted and refused by the unit's
 * actions, nothing written on a refusal; started sessions and read-only peers refused on
 * all five; a unit a session holds never released; a release note reaching the next agent
 * run exactly once; who ended a park recorded on its row, from the board and a session.
 * A real store and database in a temp folder; claude behind fake EngineDeps, no git.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-factory-agent-commands-'));
const configPath = join(dataDir, 'config.json');
// Review by "me": a review parks for the user without a reviewer agent.
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'me' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

// The merge queue's drain would run git on a folder that is no repository: record the requeue instead.
const requeued: { id: string; by: unknown }[] = [];
vi.mock('../src/server/factory/merge-queue.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/server/factory/merge-queue.js')>();
  return {
    ...real,
    requeueMerge: (id: string, by?: import('../src/server/factory/parks.js').ParkEndedBy) => {
      const record = mergeStore.getMerge(id);
      if (!record || record.status !== 'parked') return null;
      requeued.push({ id, by });
      mergeStore.updateMerge(id, { status: 'queued', detail: null });
      parks.closePark(record.projectCwd, record.featureIds[0], 'released', Date.now(), by);
      return { id, position: 0, done: new Promise(() => {}) };
    },
  };
});

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const intakeStore = await import('../src/server/factory/intake-store.js');
const parks = await import('../src/server/factory/parks.js');
const runState = await import('../src/server/factory/run-state.js');
const mergeStore = await import('../src/server/factory/merge-queue-store.js');
const { writeMockupState, readMockupState } = await import('../src/server/factory/mockup-files.js');
const { sessionOwner } = await import('../src/server/factory/session-claims.js');
const { runUnit, HANDBACK_NOTE, RELEASE_NOTE } = await import('../src/server/factory/runner.js');
const { ASKED_CHANGES_NOTE } = await import('../src/server/factory/review-step.js');
const { registerFactoryRoutes } = await import('../src/server/factory/factory-routes.js');
const { registerFactoryBoardRoutes } = await import('../src/server/factory/board-routes.js');
const { isInside } = await import('../src/server/utils/paths.js');
const { passingReport } = await import('./helpers/build-report.js');
type FactoryRouteDeps = import('../src/server/factory/factory-routes.js').FactoryRouteDeps;
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;
type FactoryParkKind = import('../src/shared/protocol.js').FactoryParkKind;
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;

let project: string;
let other: string;
let app: FastifyInstance;

const TOKENS: Record<string, string> = { 'tok-main': 'sess-main', 'tok-kid': 'sess-kid', 'tok-peer': 'sess-peer', 'tok-other': 'sess-other' };

function deps(): FactoryRouteDeps {
  const sessions: Record<string, Partial<SessionMetadata>> = {
    'sess-main': { id: 'sess-main', cwd: project, spawnedBy: null },
    'sess-kid': { id: 'sess-kid', cwd: project, spawnedBy: 'sess-main' },
    'sess-peer': { id: 'sess-peer', cwd: project, spawnedBy: 'sess-main', access: 'read' } as Partial<SessionMetadata>,
    'sess-other': { id: 'sess-other', cwd: other, spawnedBy: null },
  };
  return {
    intake: { ask: async () => '' },
    send: { ensureTrackBranch: async () => ({}) as never, commitPlanning: async () => null, readSpec: () => null },
    findProject: (cwd) => (cwd === project ? { cwd: project } : cwd === other ? { cwd: other } : null),
    projectForCwd: (cwd) => (isInside(project, cwd) ? { cwd: project } : isInside(other, cwd) ? { cwd: other } : null),
    sessionForToken: (token) => TOKENS[token] ?? null,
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
  requeued.length = 0;
  getDatabase().exec(
    'DELETE FROM factory_merges; DELETE FROM factory_runs; DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_parks; DELETE FROM factory_check_results; DELETE FROM factory_build_reports; DELETE FROM agent_runs'
  );
  project = mkdtempSync(join(tmpdir(), 'cr-fac-proj-'));
  other = mkdtempSync(join(tmpdir(), 'cr-fac-other-'));
  writeFileSync(join(project, 'PROJECT.md'), '## Track: Search\n- [ ] `f-trk001` One\n\n## Track: Inbox\n- [ ] `f-loose1` Loose\n');
  app = Fastify();
  registerFactoryRoutes(app, deps());
  registerFactoryBoardRoutes(app);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  rmSync(project, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const agent = (action: string, payload: Record<string, unknown>, token = 'tok-main') =>
  app.inject({ method: 'POST', url: `/api/agent/factory/${action}`, payload, headers: bearer(token) });
const answer = (target: string, text: unknown, token = 'tok-main') =>
  app.inject({ method: 'POST', url: `/api/agent/factory/items/${encodeURIComponent(target)}/answer`, payload: { answer: text }, headers: bearer(token) });

/** A loose item parked at `step` with an open park row of `kind`. */
function parkedItem(id: string, step: string | null, kind: FactoryParkKind | null, track = 'Inbox') {
  store.createItem({ projectCwd: project, featureId: id, trackName: track, workflow: 'item' });
  store.updateItem(project, id, { status: 'parked', ...(step ? { step } : {}) });
  const state = runState.ensureRunState(project, id);
  state.progress.parked = step;
  runState.saveRunState(project, id, { progress: state.progress, parkReason: `${step}: parked`, worktreePath: 'C:\\wt\\x', branch: `factory/${id}`, baseBranch: 'main' });
  if (kind) parks.openPark(project, id, { kind, step, reason: `${step}: parked` });
}

/** Everything a refused command could have written, to compare before and after. */
function snapshot(id: string) {
  const state = runState.getRunState(project, id);
  return JSON.stringify({
    item: store.getItem(project, id),
    progress: state?.progress,
    parkReason: state?.parkReason,
    parks: parks.parkHistory(project, id),
    intake: intakeStore.getIntake(project, id),
    merges: mergeStore.listMerges(project),
  });
}

function mockupWaiting(id: string, revisions = 1) {
  parkedItem(id, 'mockup', 'mockup');
  const state = runState.getRunState(project, id)!;
  writeMockupState(state.progress, { session: 's-mock', revisions, comment: null, ready: true });
  runState.saveRunState(project, id, { progress: state.progress });
}

function questionWaiting(id: string) {
  parkedItem(id, 'shape', 'question');
  intakeStore.insertIntake({ projectCwd: project, featureId: id, source: 'intake' });
  intakeStore.updateIntake(project, id, { question: { question: 'Which?', options: ['a', 'b'], default: 'a' } });
}

describe('the five commands: accepted when the unit takes them', () => {
  it('release: another round for a stuck unit, the park ended by the session with its note', async () => {
    parkedItem('f-loose1', 'fix', 'loop-cap');
    const res = await agent('release', { target: 'f-loose1', note: 'Leave the retry count at 3.' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ featureId: 'f-loose1', unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'release' });
    expect(store.getItem(project, 'f-loose1')?.status).toBe('open');
    const [row] = parks.parkHistory(project, 'f-loose1');
    expect(row).toMatchObject({ endedBy: 'released', actor: 'sess-main', note: 'Leave the retry count at 3.' });
  });

  it('approve: a waiting review passes', async () => {
    parkedItem('f-loose1', 'review', 'review-waiting');
    expect((await agent('approve', { target: 'f-loose1' })).statusCode).toBe(200);
    expect(runState.getRunState(project, 'f-loose1')?.progress.outcomes.review).toBe('approved');
    expect(parks.parkHistory(project, 'f-loose1')[0]).toMatchObject({ actor: 'sess-main', note: null });
  });

  it('changes: a review goes to its fix with the note; a mockup gets it as a comment', async () => {
    parkedItem('f-loose1', 'review', 'review-escalated');
    expect((await agent('changes', { target: 'f-loose1', note: 'Name the flag --dry-run.' })).statusCode).toBe(200);
    const progress = runState.getRunState(project, 'f-loose1')!.progress;
    expect(progress.outcomes.review).toBe('changes');
    expect(progress.notes[ASKED_CHANGES_NOTE]).toBe('Name the flag --dry-run.');

    mockupWaiting('f-mock001');
    const res = await agent('changes', { target: 'f-mock001', note: 'Bigger buttons.' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ action: 'changes', revision: 2 });
    expect(readMockupState(runState.getRunState(project, 'f-mock001')!.progress).comment).toBe('Bigger buttons.');
  });

  it('approve: a mockup is approved', async () => {
    mockupWaiting('f-mock001');
    expect((await agent('approve', { target: 'f-mock001' })).statusCode).toBe(200);
    expect(runState.getRunState(project, 'f-mock001')?.progress.outcomes.mockup).toBe('approved');
  });

  it('retry: a failed step runs again; a parked merge goes back in the queue', async () => {
    parkedItem('f-loose1', 'implement', 'timeout');
    expect((await agent('retry', { target: 'f-loose1' })).statusCode).toBe(200);
    expect(store.getItem(project, 'f-loose1')?.status).toBe('open');

    store.createItem({ projectCwd: project, featureId: 'f-merge01', trackName: 'Inbox', workflow: 'item' });
    store.updateItem(project, 'f-merge01', { status: 'parked' });
    runState.ensureRunState(project, 'f-merge01');
    runState.saveRunState(project, 'f-merge01', { handedOffAt: new Date().toISOString(), branch: 'factory/m', worktreePath: project, baseBranch: 'main' });
    const entry = mergeStore.insertMerge({ projectCwd: project, kind: 'item', branch: 'factory/m', worktreePath: project, baseBranch: 'main', featureIds: ['f-merge01'] });
    mergeStore.updateMerge(entry.id, { status: 'parked', detail: 'npm test failed' });
    parks.openPark(project, 'f-merge01', { kind: 'verify-failed', step: 'merge', reason: 'npm test failed' });
    const res = await agent('retry', { target: 'f-merge01' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ action: 'retry', position: 0 });
    expect(requeued).toEqual([{ id: entry.id, by: { actor: 'sess-main' } }]);
    expect(parks.parkHistory(project, 'f-merge01')[0]).toMatchObject({ endedBy: 'released', actor: 'sess-main' });
  });

  it('answer: a shaping question, recorded on the park', async () => {
    questionWaiting('f-quest01');
    const res = await answer('f-quest01', 'b, and keep a');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ featureId: 'f-quest01', queued: true });
    expect(intakeStore.getIntake(project, 'f-quest01')?.answer).toBe('b, and keep a');
    expect(parks.parkHistory(project, 'f-quest01')[0]).toMatchObject({ actor: 'sess-main', note: 'b, and keep a' });
  });

  it('takes a track name as cancel does, acting on the whole track', async () => {
    store.createItem({ projectCwd: project, featureId: 'f-trk001', trackName: 'Search', workflow: 'track' });
    store.updateItem(project, 'f-trk001', { status: 'parked' });
    const state = runState.ensureRunState(project, 'track:Search');
    state.progress.parked = 'fix';
    runState.saveRunState(project, 'track:Search', { progress: state.progress, parkReason: 'fix: stuck' });
    parks.openPark(project, 'track:Search', { kind: 'loop-cap', step: 'fix', reason: 'fix ran 2 times' });
    const res = await agent('release', { target: 'Search' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ featureId: 'f-trk001', unitId: 'track:Search', featureIds: ['f-trk001'], action: 'release' });
    expect(parks.parkHistory(project, 'track:Search')[0]).toMatchObject({ endedBy: 'released', actor: 'sess-main' });
    expect((await agent('release', { target: 'No such track' })).statusCode).toBe(404);
  });
});

describe('refusals: named, and nothing written', () => {
  it('a command the unit does not take is refused with the ones it does', async () => {
    parkedItem('f-loose1', 'review', 'review-waiting');
    const before = snapshot('f-loose1');
    const release = await agent('release', { target: 'f-loose1', note: 'x' });
    expect(release.statusCode).toBe(409);
    expect(release.json().error).toBe('f-loose1 waits on a review: approve it, or send changes');
    expect((await agent('retry', { target: 'f-loose1' })).statusCode).toBe(409);
    expect((await answer('f-loose1', 'x')).statusCode).toBe(409);
    expect(snapshot('f-loose1')).toBe(before);

    mockupWaiting('f-mock001');
    const mock = snapshot('f-mock001');
    const r = await agent('release', { target: 'f-mock001', note: 'x' });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('f-mock001 waits on a mockup: approve it, or send changes');
    expect(snapshot('f-mock001')).toBe(mock);

    parkedItem('f-fail001', 'implement', 'failed-launch');
    const fail = snapshot('f-fail001');
    const a = await agent('approve', { target: 'f-fail001' });
    expect(a.statusCode).toBe(409);
    expect(a.json().error).toMatch(/: retry it$/);
    expect(snapshot('f-fail001')).toBe(fail);

    questionWaiting('f-quest01');
    const q = snapshot('f-quest01');
    const qr = await agent('release', { target: 'f-quest01' });
    expect(qr.json().error).toMatch(/question.*: answer it$/);
    expect(snapshot('f-quest01')).toBe(q);
  });

  it('an open unit, an unknown one and bad input', async () => {
    store.createItem({ projectCwd: project, featureId: 'f-loose1', trackName: 'Inbox', workflow: 'item' });
    const open = await agent('release', { target: 'f-loose1' });
    expect(open.statusCode).toBe(409);
    expect(open.json().error).toMatch(/^f-loose1 is not stopped \(open\)/);
    expect((await agent('release', { target: 'f-nothere' })).statusCode).toBe(404);
    expect((await agent('release', {})).statusCode).toBe(400);
    parkedItem('f-loose2', 'review', 'review-waiting');
    const before = snapshot('f-loose2');
    expect((await agent('changes', { target: 'f-loose2' })).statusCode).toBe(400);
    expect((await agent('changes', { target: 'f-loose2', note: '   ' })).statusCode).toBe(400);
    expect((await agent('approve', { target: 'f-loose2', note: 'x' })).statusCode).toBe(400);
    expect((await agent('changes', { target: 'f-loose2', note: 'x'.repeat(8_001) })).statusCode).toBe(400);
    expect((await answer('f-loose2', '')).statusCode).toBe(400);
    expect(snapshot('f-loose2')).toBe(before);
  });

  it('a started session and a read-only peer get 403 on all five, before anything else', async () => {
    parkedItem('f-loose1', 'fix', 'loop-cap');
    questionWaiting('f-quest01');
    const before = [snapshot('f-loose1'), snapshot('f-quest01')];
    for (const token of ['tok-kid', 'tok-peer']) {
      for (const action of ['release', 'approve', 'changes', 'retry']) {
        const res = await agent(action, { target: 'f-loose1', note: 'x' }, token);
        expect(res.statusCode, `${token} ${action}`).toBe(403);
        expect(res.json().error).toMatch(/ask the session that started it$/);
      }
      const res = await answer('f-quest01', 'a', token);
      expect(res.statusCode, `${token} answer`).toBe(403);
      expect(res.json().error).toMatch(/ask the session that started it$/);
    }
    expect([snapshot('f-loose1'), snapshot('f-quest01')]).toEqual(before);
  });

  it("another project's cwd is 403", async () => {
    parkedItem('f-loose1', 'fix', 'loop-cap');
    expect((await agent('release', { target: 'f-loose1', cwd: other })).statusCode).toBe(403);
    expect((await agent('release', { target: 'f-loose1' }, 'tok-other')).statusCode).toBe(404);
  });

  it('a unit a session holds is never released: 409 naming the holder, no run starts', async () => {
    parkedItem('f-loose1', 'fix', 'loop-cap');
    expect(store.claimForSession(project, ['f-loose1'], sessionOwner('sess-kid')).ok).toBe(true);
    const before = snapshot('f-loose1');
    for (const action of ['release', 'retry', 'approve']) {
      const res = await agent(action, { target: 'f-loose1' });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/^f-loose1 is held by the terminal session sess-kid/);
    }
    expect(snapshot('f-loose1')).toBe(before);
    expect(store.getItem(project, 'f-loose1')).toMatchObject({ status: 'in_progress', claimOwner: sessionOwner('sess-kid') });
  });
});

describe('the board records itself', () => {
  it("Release, Approve and a mockup comment end the park as the board's, with the note", async () => {
    parkedItem('f-loose1', 'fix', 'loop-cap');
    const rel = await app.inject({ method: 'POST', url: '/api/factory/items/f-loose1/release', payload: { cwd: project, note: 'try the other parser' } });
    expect(rel.statusCode).toBe(200);
    expect(parks.parkHistory(project, 'f-loose1')[0]).toMatchObject({ actor: 'board', note: 'try the other parser' });
    expect(runState.getRunState(project, 'f-loose1')?.progress.notes[RELEASE_NOTE]).toMatch(/try the other parser$/);

    mockupWaiting('f-mock001');
    const c = await app.inject({ method: 'POST', url: '/api/factory/items/f-mock001/mockup/comment', payload: { cwd: project, text: 'blue' } });
    expect(c.statusCode).toBe(200);
    expect(parks.parkHistory(project, 'f-mock001')[0]).toMatchObject({ actor: 'board', note: 'blue' });
  });

  it('a Release with no note sends what it always did', async () => {
    parkedItem('f-loose1', 'fix', 'loop-cap');
    await app.inject({ method: 'POST', url: '/api/factory/items/f-loose1/release', payload: { cwd: project } });
    expect(parks.parkHistory(project, 'f-loose1')[0]).toMatchObject({ actor: 'board', note: null });
    expect(runState.getRunState(project, 'f-loose1')?.progress.notes[RELEASE_NOTE]).toBeUndefined();
  });
});

describe('a release note reaches the next agent run', () => {
  /** Fake claude: records each run's step and prompt. */
  function fake() {
    const runs: { step: string; prompt: string }[] = [];
    const deps: EngineDeps = {
      runClaude: vi.fn(async (_cwd: string, prompt: string, _globs: string[], o: RunOptions = {}) => {
        const step = o.tag?.stage ?? '?';
        runs.push({ step, prompt });
        const result = step === 'self-review' ? '{"verdict": "pass", "findings": []}' : `${step} done${passingReport(prompt)}`;
        return { isError: false, result, permissionDenials: 0, sessionId: `sess-${runs.length}` };
      }) as unknown as EngineDeps['runClaude'],
      prepareWorktree: async (unit) => ({ path: `C:\\wt\\${unit.unitId}`, branch: `factory/${unit.unitId}`, baseBranch: 'main' }),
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
      mergeSink: () => ({ enqueue: () => {} }),
      notify: () => {},
      stepTimeoutMs: () => 60_000,
      now: () => Date.now(),
    };
    return { deps, runs };
  }

  const OWNER = { owner: 'run:test', kind: 'run' as const };
  function claimed(featureId: string) {
    expect(store.claimItem(project, featureId, OWNER).ok).toBe(true);
    return { ref: { projectCwd: project, unitId: featureId, trackName: 'Inbox', isTrack: false, featureIds: [featureId] }, workflow: 'item', owner: OWNER.owner, modelTier: null };
  }

  it('a step that calls claude itself (shaping) gets it too, and drops it once told', async () => {
    parkedItem('f-loose1', null, 'stuck');
    expect((await agent('release', { target: 'f-loose1', note: 'Ask about the log format first.' })).statusCode).toBe(200);
    const f = fake();
    f.deps.features = (_cwd, ids) => ids.map((id) => ({ id, title: `Title ${id}`, spec: null }));
    // The fake's reply is no spec and no question: shaping parks after its one run.
    const end = await runUnit(claimed('f-loose1'), f.deps, { signal: new AbortController().signal });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^shape: /) });
    expect(f.runs.map((r) => r.step)).toEqual(['shape']);
    expect(f.runs[0].prompt.startsWith('This unit was released from its stop (stuck at setup) with a note for you:\nAsk about the log format first.')).toBe(true);
    expect(runState.getRunState(project, 'f-loose1')?.progress.notes[RELEASE_NOTE]).toBeUndefined();

    // Released again without a note: the next shaping run is told nothing.
    expect((await agent('release', { target: 'f-loose1' })).statusCode).toBe(200);
    const again = fake();
    again.deps.features = f.deps.features;
    await runUnit(claimed('f-loose1'), again.deps, { signal: new AbortController().signal });
    expect(again.runs[0].prompt).not.toContain('log format');
  });

  it('exactly once over the steps that follow, after a note already waiting', async () => {
    parkedItem('f-loose1', null, 'runaway');
    const state = runState.getRunState(project, 'f-loose1')!;
    state.progress.notes[HANDBACK_NOTE] = 'Returned by a session: the parser is half done.';
    runState.saveRunState(project, 'f-loose1', { progress: state.progress });
    expect((await agent('release', { target: 'f-loose1', note: 'Use the streaming parser.' })).statusCode).toBe(200);

    const f = fake();
    const end = await runUnit(claimed('f-loose1'), f.deps, { signal: new AbortController().signal });
    expect(end).toMatchObject({ kind: 'parked' });
    const told = f.runs.filter((r) => r.prompt.includes('Use the streaming parser.'));
    expect(f.runs.length).toBeGreaterThan(2);
    expect(told.map((r) => r.step)).toEqual(['implement']);
    expect(f.runs[0].step).toBe('implement');
    expect(f.runs[0].prompt).toContain('Returned by a session: the parser is half done.');
    expect(f.runs[0].prompt.indexOf('half done')).toBeLessThan(f.runs[0].prompt.indexOf('streaming parser'));
    expect(f.runs.filter((r) => r.prompt.includes('half done'))).toHaveLength(1);
    expect(runState.getRunState(project, 'f-loose1')?.progress.notes[HANDBACK_NOTE]).toBeUndefined();
    expect(runState.getRunState(project, 'f-loose1')?.progress.notes[RELEASE_NOTE]).toBeUndefined();
  });

  it('a report-gate release merges anyway: its note is only recorded', async () => {
    parkedItem('f-loose1', 'merge', 'report-gate');
    const res = await agent('release', { target: 'f-loose1', note: 'C3 is covered by the e2e test.' });
    expect(res.statusCode).toBe(200);
    expect(runState.getRunState(project, 'f-loose1')?.progress.notes[RELEASE_NOTE]).toBeUndefined();
    expect(parks.parkHistory(project, 'f-loose1')[0]).toMatchObject({ kind: 'report-gate', actor: 'sess-main', note: 'C3 is covered by the e2e test.' });
  });

  it("changes after an escalation reach review-fix beside the reviewer's own findings", async () => {
    parkedItem('f-loose1', 'review', 'review-escalated');
    const { recordCheckResult } = await import('../src/server/factory/check-results.js');
    recordCheckResult(project, 'f-loose1', {
      step: 'review',
      featureId: 'f-loose1',
      sessionId: null,
      verdict: 'changes',
      round: 2,
      findings: [{ severity: 'important', title: 'Retry loops forever', file: 'src/a.ts', line: 12, detail: 'no cap' }],
    });
    const state = runState.getRunState(project, 'f-loose1')!;
    for (const step of ['shape', 'implement', 'verify', 'self-review', 'fix', 'summary']) state.progress.outcomes[step] = 'done';
    state.progress.outcomes.mockup = 'skipped';
    runState.saveRunState(project, 'f-loose1', { progress: state.progress });
    expect((await agent('changes', { target: 'f-loose1', note: 'Cap it at 3 and log each retry.' })).statusCode).toBe(200);

    const f = fake();
    await runUnit(claimed('f-loose1'), f.deps, { signal: new AbortController().signal });
    const fix = f.runs.find((r) => r.step === 'review-fix');
    expect(fix?.prompt).toContain('Cap it at 3 and log each retry.');
    expect(fix?.prompt).toContain('Retry loops forever');
    expect(runState.getRunState(project, 'f-loose1')?.progress.notes[ASKED_CHANGES_NOTE]).toBeUndefined();
  });

  /** A unit whose walk got as far as the review, parked there as `kind`. */
  function atReview(id: string, kind: FactoryParkKind) {
    parkedItem(id, 'review', kind);
    const state = runState.getRunState(project, id)!;
    for (const step of ['shape', 'implement', 'verify', 'self-review', 'fix', 'summary']) state.progress.outcomes[step] = 'done';
    state.progress.outcomes.mockup = 'skipped';
    runState.saveRunState(project, id, { progress: state.progress });
  }
  const notes = (id: string) => runState.getRunState(project, id)!.progress.notes;
  const run = async (id: string) => {
    const f = fake();
    await runUnit(claimed(id), f.deps, { signal: new AbortController().signal });
    return f.runs;
  };

  it('a stuck review released with a note, then sent back: the fix gets the note once, the review never', async () => {
    atReview('f-loose1', 'stuck');
    expect((await agent('release', { target: 'f-loose1', note: 'The cap belongs in config.ts.' })).statusCode).toBe(200);
    // The review runs again first (for you, Settings → review by me): no builder run yet, so the note waits.
    const first = await run('f-loose1');
    expect(first.filter((r) => r.prompt.includes('config.ts'))).toEqual([]);
    expect(notes('f-loose1')[RELEASE_NOTE]).toMatch(/The cap belongs in config\.ts\.$/);

    expect((await agent('changes', { target: 'f-loose1', note: 'Cap it at 3.' })).statusCode).toBe(200);
    const second = await run('f-loose1');
    const told = second.filter((r) => r.prompt.includes('The cap belongs in config.ts.'));
    expect(told.map((r) => r.step)).toEqual(['review-fix']);
    expect(told[0].prompt).toContain('Cap it at 3.');
    expect(notes('f-loose1')[RELEASE_NOTE]).toBeUndefined();
  });

  it('a stuck review released with a note, then approved: no agent gets it, nothing is left in the progress', async () => {
    atReview('f-loose1', 'stuck');
    expect((await agent('release', { target: 'f-loose1', note: 'The cap belongs in config.ts.' })).statusCode).toBe(200);
    const first = await run('f-loose1');
    expect((await agent('approve', { target: 'f-loose1' })).statusCode).toBe(200);
    const second = await run('f-loose1');
    expect([...first, ...second].filter((r) => r.prompt.includes('config.ts'))).toEqual([]);
    expect(notes('f-loose1')[RELEASE_NOTE]).toBeUndefined();
    expect(parks.parkHistory(project, 'f-loose1')[0]).toMatchObject({ kind: 'stuck', actor: 'sess-main', note: 'The cap belongs in config.ts.' });
  });

  it('checks never read a release note: self-review and the summary run past it', async () => {
    parkedItem('f-loose1', 'self-review', 'stuck');
    const state = runState.getRunState(project, 'f-loose1')!;
    for (const step of ['shape', 'implement', 'verify']) state.progress.outcomes[step] = 'done';
    state.progress.outcomes.mockup = 'skipped';
    runState.saveRunState(project, 'f-loose1', { progress: state.progress });
    expect((await agent('release', { target: 'f-loose1', note: 'Mind the Windows paths.' })).statusCode).toBe(200);
    const runs = await run('f-loose1');
    expect(runs.map((r) => r.step)).toEqual(expect.arrayContaining(['self-review', 'summary']));
    expect(runs.filter((r) => r.prompt.includes('Windows paths'))).toEqual([]);
    expect(notes('f-loose1')[RELEASE_NOTE]).toMatch(/Mind the Windows paths\.$/);
  });

  it('every changes note stays recorded, in order, past the review-fix that used it', async () => {
    atReview('f-loose1', 'review-waiting');
    expect((await agent('changes', { target: 'f-loose1', note: 'Cap it at 3.' })).statusCode).toBe(200);
    expect(notes('f-loose1')['review-requests']).toBe(JSON.stringify(['Cap it at 3.']));
    await run('f-loose1');
    expect(notes('f-loose1')[ASKED_CHANGES_NOTE]).toBeUndefined();
    expect(notes('f-loose1')['review-requests']).toBe(JSON.stringify(['Cap it at 3.']));

    // Review by me: the unit parked at its review again after the fix.
    expect(store.getItem(project, 'f-loose1')?.status).toBe('parked');
    expect((await agent('changes', { target: 'f-loose1', note: 'Log each retry.' })).statusCode).toBe(200);
    await run('f-loose1');
    expect(notes('f-loose1')['review-requests']).toBe(JSON.stringify(['Cap it at 3.', 'Log each retry.']));
  });

  it("a changes note is trimmed, and review-fix clears its copy in the review note, never the reviewer's", async () => {
    atReview('f-loose1', 'review-waiting');
    expect((await agent('changes', { target: 'f-loose1', note: '  Cap it at 3.  \n' })).statusCode).toBe(200);
    expect(notes('f-loose1')).toMatchObject({ review: 'You asked for changes:\nCap it at 3.', [ASKED_CHANGES_NOTE]: 'Cap it at 3.' });
    await run('f-loose1');
    expect(notes('f-loose1').review).toBeUndefined();
    expect(notes('f-loose1')[ASKED_CHANGES_NOTE]).toBeUndefined();

    atReview('f-loose2', 'review-waiting');
    expect((await agent('changes', { target: 'f-loose2', note: 'Cap it at 3.' })).statusCode).toBe(200);
    // The reviewer's own text in the review note (as a later review writes it) stays.
    const state = runState.getRunState(project, 'f-loose2')!;
    state.progress.notes.review = 'The retry has no cap.';
    runState.saveRunState(project, 'f-loose2', { progress: state.progress });
    await run('f-loose2');
    expect(notes('f-loose2').review).toBe('The retry has no cap.');
  });
});

describe('migration 051', () => {
  it('adds actor and note to a database that already has park rows; old rows read as unknown', async () => {
    parkedItem('f-loose1', 'fix', 'loop-cap');
    parks.closePark(project, 'f-loose1', 'released');
    const db = getDatabase();
    db.exec(`ALTER TABLE factory_parks DROP COLUMN actor; ALTER TABLE factory_parks DROP COLUMN note; DELETE FROM migrations WHERE name = '051_factory_park_actor';`);
    closeDatabase();
    initDatabase();
    const [row] = parks.parkHistory(project, 'f-loose1');
    expect(row).toMatchObject({ kind: 'loop-cap', endedBy: 'released', actor: null, note: null });
    const detail = await app.inject({ method: 'GET', url: '/api/agent/factory/status/unit?target=f-loose1', headers: bearer('tok-main') });
    expect(detail.json().pastParks[0]).toMatchObject({ endedBy: 'released', by: 'unknown', note: null });
  });
});

describe('a long track name (target out of the URL path)', () => {
  /** The real CLI, its requests answered by the real routes. */
  async function cli(argv: string[]) {
    // @ts-expect-error -- a plain .mjs script with no type declarations
    const { main } = await import('../scripts/cr-session.mjs');
    let stderr = '';
    const fetchImpl = async (url: string, init: RequestInit) => {
      const res = await app.inject({
        method: (init.method ?? 'GET') as 'GET' | 'POST',
        url: url.replace('http://127.0.0.1:4399', ''),
        headers: init.headers as Record<string, string>,
        ...(init.body ? { payload: init.body as string } : {}),
      });
      return new Response(res.body, { status: res.statusCode });
    };
    const code = await main({
      argv,
      env: { CLAUDE_REMOTE_URL: 'http://127.0.0.1:4399', CLAUDE_REMOTE_TOKEN: 'tok-main' },
      stdin: null,
      fetchImpl,
      out: () => {},
      err: (s: string) => (stderr += s),
    });
    return { code, error: stderr ? JSON.parse(stderr).error : null };
  }

  const LONG = `Track ${'x'.repeat(144)}`;

  it("gets the server's own 404 for status, answer and release, never the Build & restart message", async () => {
    expect(LONG).toHaveLength(150);
    for (const argv of [['factory', 'status', LONG], ['factory', 'answer', LONG, 'a'], ['factory', 'release', LONG]]) {
      const res = await cli(argv);
      expect(res.code, argv[1]).toBe(1);
      expect(res.error, argv[1]).toMatch(/^404: ".*" is neither a feature id nor a track with factory work$/);
      expect(res.error).not.toMatch(/Build & restart/);
    }
  });

  it('answers through the body route; the path route from before still works', async () => {
    questionWaiting('f-quest01');
    expect((await cli(['factory', 'status', 'f-quest01'])).code).toBe(0);
    expect((await cli(['factory', 'answer', 'f-quest01', 'b'])).code).toBe(0);
    expect(intakeStore.getIntake(project, 'f-quest01')?.answer).toBe('b');
    questionWaiting('f-quest02');
    expect((await answer('f-quest02', 'a')).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/agent/factory/answer', payload: { target: 'f-quest02', answer: 'a' }, headers: bearer('tok-kid') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/agent/factory/answer', payload: { answer: 'a' }, headers: bearer('tok-main') })).statusCode).toBe(400);
  });
});
