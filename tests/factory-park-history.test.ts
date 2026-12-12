import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * Park history, Retry for failure parks, Pause (project/factory-park-history.md):
 * the runner and dispatcher over a real store and database, with claude, git and
 * verify behind fake EngineDeps. No claude is ever spawned.
 */

const dataDir = makeTmpDataDir('factory-park-history');
const configPath = join(dataDir, 'config.json');
// Review by "me": a review parks for the user without a reviewer agent.
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'me' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const { RunExitError, RunTimedOutError, RunAbortedError } = await import('../src/server/agent/claude-run.js');
const { runUnit, SHUTDOWN_NOTE } = await import('../src/server/factory/runner.js');
const { Dispatcher, releaseParked } = await import('../src/server/factory/dispatcher.js');
const parks = await import('../src/server/factory/parks.js');
const pause = await import('../src/server/factory/pause.js');
const runState = await import('../src/server/factory/run-state.js');
const { buildFactorySummary } = await import('../src/server/factory/board.js');
const { passingReport } = await import('./helpers/build-report.js');
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;

const ALPHA = 'C:\\projects\\alpha';
const T0 = Date.parse('2026-12-11T10:00:00.000Z');

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => closeDatabase());

let clock = T0;
beforeEach(() => {
  clock = T0;
  pause.setFactoryPaused(false);
  getDatabase().exec(
    'DELETE FROM factory_runs; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_parks; DELETE FROM agent_runs; DELETE FROM factory_check_results; DELETE FROM factory_build_reports'
  );
});

/**
 * Fake deps. `fail(step, n)` makes the nth agent run of a step throw what it returns;
 * `verifyCode(n)` answers the nth verify command with that exit code (0 passes);
 * `holdVerify` makes verify wait for the returned release.
 */
function fake(opts: { fail?: (step: string, n: number) => Error | undefined; verifyCode?: (n: number) => number; holdVerify?: Promise<void> } = {}) {
  const counts = new Map<string, number>();
  let verifyRuns = 0;
  const steps: string[] = [];
  const deps: EngineDeps = {
    runClaude: vi.fn(async (_cwd: string, prompt: string, _globs: string[], o: RunOptions = {}) => {
      const step = o.tag?.stage ?? '?';
      const n = (counts.get(step) ?? 0) + 1;
      counts.set(step, n);
      steps.push(step);
      const error = opts.fail?.(step, n);
      if (error) throw error;
      const result = step === 'self-review' ? '{"verdict": "pass", "findings": []}' : `${step} done${passingReport(prompt)}`;
      return { isError: false, result, permissionDenials: 0, sessionId: `sess-${steps.length}` };
    }) as unknown as EngineDeps['runClaude'],
    prepareWorktree: async (unit) => ({ path: `C:\\wt\\${unit.unitId}`, branch: `factory/${unit.unitId}`, baseBranch: 'main' }),
    dirtyFiles: async () => [],
    commit: async () => true,
    headCommit: async () => 'sha1',
    features: (_cwd, ids) => ids.map((id) => ({ id, title: `Title ${id}`, spec: `project/${id}.md` })),
    verifyCommands: () => ['npm test'],
    runCommand: async () => {
      verifyRuns++;
      if (opts.holdVerify) await opts.holdVerify;
      const code = opts.verifyCode?.(verifyRuns) ?? 0;
      return { ok: code === 0, output: code === 0 ? '' : 'killed', code };
    },
    tickFeature: async () => {},
    tokensUsed: () => 0,
    lastSessionOf: () => null,
    writeSummary: () => 'summary.md',
    planUsage: () => null,
    mergeSink: () => ({ enqueue: () => {} }),
    notify: () => {},
    stepTimeoutMs: () => 60_000,
    now: () => clock,
  };
  return { deps, steps, verifyRuns: () => verifyRuns };
}

function loose(featureId: string) {
  clock += 1000;
  return store.createItem({ projectCwd: ALPHA, featureId, trackName: 'Inbox', workflow: 'item' }, clock);
}

const OWNER = { owner: 'run:test', kind: 'run' as const };

function claimed(featureId: string) {
  expect(store.claimItem(ALPHA, featureId, OWNER, clock).ok).toBe(true);
  return { ref: { projectCwd: ALPHA, unitId: featureId, trackName: 'Inbox', isTrack: false, featureIds: [featureId] }, workflow: 'item', owner: OWNER.owner, modelTier: null };
}

const signal = () => new AbortController().signal;
const unitOf = (id: string) => buildFactorySummary({ now: clock }).units.find((u) => u.unitId === id);

describe('park history', () => {
  it('writes a typed row when a unit parks, keeps it, and closes it on release', async () => {
    loose('f-ph0001');
    const f = fake();
    const end = await runUnit(claimed('f-ph0001'), f.deps, { signal: signal() });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review: waiting for you/) });

    const [row] = parks.parkHistory(ALPHA, 'f-ph0001');
    expect(row).toMatchObject({ kind: 'review-waiting', step: 'review', endedAt: null, endedBy: null, startedAt: new Date(clock).toISOString() });
    expect(unitOf('f-ph0001')?.park).toEqual({ file: null, kind: 'review-waiting', failure: false, step: 'review', detail: null, since: row.startedAt });

    clock += 3_600_000;
    releaseParked(ALPHA, 'f-ph0001', { outcome: 'approved' }, f.deps);
    const after = parks.parkHistory(ALPHA, 'f-ph0001');
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ endedBy: 'released', endedAt: new Date(clock).toISOString() });
    // The current-park column is cleared as before; the history is not.
    expect(runState.getRunState(ALPHA, 'f-ph0001')?.parkReason).toBeNull();
    expect(unitOf('f-ph0001')?.park).toBeNull();
  });

  it('types the parks a step returns as text', () => {
    expect(parks.parkKindOf('review: escalated: touches auth')).toBe('review-escalated');
    expect(parks.parkKindOf('review: waiting for you (Settings → Factory: review by me)')).toBe('review-waiting');
    expect(parks.parkKindOf('fix ran 2 times without settling it')).toBe('loop-cap');
    expect(parks.parkKindOf('self-review: stuck: the same finding came back after a fix\n- x')).toBe('stuck');
    expect(parks.parkKindOf('runaway: 3,071,926 tokens (guard 3,000,000)')).toBe('runaway');
    expect(parks.parkKindOf('shape: question: which?')).toBe('question');
    expect(parks.parkKindOf('mockup: ready for your approval')).toBe('mockup');
    expect(parks.parkKindOf('build report leaves work open: 9')).toBe('report-gate');
  });

  it('records a wait on another item and ends it when the unit is claimed again', () => {
    parks.openPark(ALPHA, 'f-ph0002', { kind: 'blocker', step: 'shape', reason: 'waits for overlapping work' }, clock);
    expect(parks.openParkOf(ALPHA, 'f-ph0002')?.kind).toBe('blocker');
    clock += 60_000;
    // A second park closes the first as replaced: one open row per unit.
    parks.openPark(ALPHA, 'f-ph0002', { kind: 'question', step: 'shape', reason: 'shape: question: x' }, clock);
    const rows = parks.parkHistory(ALPHA, 'f-ph0002');
    expect(rows.map((r) => [r.kind, r.endedBy])).toEqual([
      ['blocker', 'replaced'],
      ['question', null],
    ]);
  });
});

describe('failure classification', () => {
  it('tells a logoff kill, a failed launch, a killed run, a timeout and a failed step apart', () => {
    expect(parks.classifyRunFailure(new RunExitError(3221225794, 40, ''))).toEqual({ kind: 'shutdown', code: 3221225794, detail: 'killed at logoff (0xC0000142)' });
    expect(parks.classifyRunFailure(new RunExitError(0x40010004, 600_000, ''))).toMatchObject({ kind: 'shutdown', detail: 'killed at shutdown (0x40010004)' });
    expect(parks.classifyRunFailure(new RunExitError(1, 300, 'auth'))).toEqual({ kind: 'failed-launch', code: 1, detail: 'exited with code 1 at launch' });
    expect(parks.classifyRunFailure(new RunExitError(0xc0000005, 120_000, ''))).toEqual({ kind: 'killed', code: 0xc0000005, detail: 'exited with 0xC0000005' });
    expect(parks.classifyRunFailure(new RunTimedOutError(3_600_000))).toMatchObject({ kind: 'timeout', detail: 'timed out after 60m' });
    expect(parks.classifyRunFailure(new Error('git worktree add failed'))).toMatchObject({ kind: 'step-failed', detail: 'git worktree add failed' });
    // A message from before RunExitError (an old park's text) still reads.
    expect(parks.classifyRunFailure(new Error('claude exited with code 3221225794: '))).toMatchObject({ kind: 'shutdown' });
    const spawn = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
    expect(parks.classifyRunFailure(spawn)).toMatchObject({ kind: 'failed-launch', detail: 'could not launch (ENOENT)' });
  });

  it('parks a launch failure as a failure: typed, pinned to its run, offered Retry on the board', async () => {
    loose('f-ph0003');
    getDatabase()
      .prepare("INSERT INTO agent_runs (session_id, project_cwd, kind, job_id, stage, started_at) VALUES ('s', ?, 'factory', ?, 'implement', ?)")
      .run(ALPHA, (await import('../src/server/factory/deps.js')).unitJobId(ALPHA, 'f-ph0003'), new Date(clock).toISOString());
    const f = fake({ fail: (step) => (step === 'implement' ? new RunExitError(1, 200, 'boom') : undefined) });
    const end = await runUnit(claimed('f-ph0003'), f.deps, { signal: signal() });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^implement failed: claude exited with code 1/) });
    const row = parks.openParkOf(ALPHA, 'f-ph0003');
    expect(row).toMatchObject({ kind: 'failed-launch', step: 'implement', detail: 'exited with code 1 at launch' });
    expect(row?.runId).toEqual(expect.any(Number));
    expect(unitOf('f-ph0003')?.park).toMatchObject({ kind: 'failed-launch', failure: true, detail: 'exited with code 1 at launch' });

    // Retry = release with no outcome: the same step runs again.
    releaseParked(ALPHA, 'f-ph0003', {}, f.deps);
    expect(parks.parkHistory(ALPHA, 'f-ph0003')[0].endedBy).toBe('released');
    f.deps.runClaude = fake().deps.runClaude;
    const again = await runUnit(claimed('f-ph0003'), f.deps, { signal: signal() });
    expect(again).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review/) });
  });

  it('parks a run killed at the step timeout as a timeout', async () => {
    loose('f-ph0004');
    const f = fake({ fail: (step) => (step === 'implement' ? new RunTimedOutError(60_000) : undefined) });
    await runUnit(claimed('f-ph0004'), f.deps, { signal: signal() });
    expect(parks.openParkOf(ALPHA, 'f-ph0004')).toMatchObject({ kind: 'timeout', detail: 'timed out after 60s' });
  });

  it('reads a park from before the history (no row) by its reason, so an old launch crash gets Retry', () => {
    loose('f-ph0005');
    runState.ensureRunState(ALPHA, 'f-ph0005', [], clock);
    const progress = runState.getRunState(ALPHA, 'f-ph0005')!.progress;
    progress.parked = 'review';
    runState.saveRunState(ALPHA, 'f-ph0005', { progress, parkReason: 'review failed: claude exited with code 3221225794: ' }, clock);
    store.updateItem(ALPHA, 'f-ph0005', { status: 'parked', step: 'review' }, clock);
    expect(unitOf('f-ph0005')?.park).toMatchObject({ kind: 'failed-launch', failure: true, step: 'review', detail: 'killed at logoff (0xC0000142)' });
  });
});

describe('shutdown kills requeue', () => {
  it('requeues an agent killed at logoff instead of parking it, then parks once it keeps happening', async () => {
    loose('f-ph0006');
    const logoff = () => new RunExitError(3221225794, 30, '');
    const f = fake({ fail: (step) => (step === 'implement' ? logoff() : undefined) });

    const first = await runUnit(claimed('f-ph0006'), f.deps, { signal: signal() });
    expect(first).toEqual({ kind: 'deferred', reason: 'implement killed at logoff (0xC0000142)' });
    expect(store.getItem(ALPHA, 'f-ph0006')).toMatchObject({ status: 'open', claimOwner: null });
    expect(parks.parkHistory(ALPHA, 'f-ph0006')).toEqual([]);
    const state = runState.getRunState(ALPHA, 'f-ph0006')!;
    expect(state.progress.notes[SHUTDOWN_NOTE]).toBe('1');
    // `current` kept: the next run is told the step was cut short.
    expect(state.progress.current).toBe('implement');

    expect(await runUnit(claimed('f-ph0006'), f.deps, { signal: signal() })).toMatchObject({ kind: 'deferred' });
    const third = await runUnit(claimed('f-ph0006'), f.deps, { signal: signal() });
    expect(third).toMatchObject({ kind: 'parked' });
    expect(parks.openParkOf(ALPHA, 'f-ph0006')).toMatchObject({ kind: 'failed-launch', detail: 'killed at logoff (0xC0000142)' });
  });

  it('a resumed run killed at logoff starts no fresh session in its place', async () => {
    loose('f-ph0025');
    const f = fake({ fail: (step) => (step === 'implement' ? new RunExitError(3221225794, 30, '') : undefined) });
    f.deps.lastSessionOf = () => 'sess-work';
    expect(await runUnit(claimed('f-ph0025'), f.deps, { signal: signal() })).toMatchObject({ kind: 'deferred' });
    expect(f.steps).toEqual(['implement']);
    expect(vi.mocked(f.deps.runClaude).mock.calls[0][3]?.resumeSessionId).toBe('sess-work');
  });

  it('requeues a verify command killed at shutdown rather than sending its failure to fix', async () => {
    loose('f-ph0007');
    const f = fake({ verifyCode: (n) => (n === 1 ? 0x40010004 : 0) });
    const first = await runUnit(claimed('f-ph0007'), f.deps, { signal: signal() });
    expect(first).toMatchObject({ kind: 'deferred', reason: expect.stringContaining('killed at shutdown (0x40010004)') });
    const progress = runState.getRunState(ALPHA, 'f-ph0007')!.progress;
    expect(progress.outcomes.verify).toBeUndefined();
    expect(progress.notes.verify).toBeUndefined();

    // Claimed again: verify runs again and passes; no fix ran.
    const second = await runUnit(claimed('f-ph0007'), f.deps, { signal: signal() });
    expect(second).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review/) });
    expect(f.steps).not.toContain('fix');
    expect(runState.getRunState(ALPHA, 'f-ph0007')!.progress.notes[SHUTDOWN_NOTE]).toBeUndefined();
  });
});

describe('pause', () => {
  it('stops dispatch, persists, and reports safe once idle', async () => {
    loose('f-ph0008');
    pause.setFactoryPaused(true, clock);
    const f = fake();
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toEqual([]);
    expect(f.steps).toEqual([]);
    expect(d.status().pause).toEqual({ since: new Date(clock).toISOString(), running: 0, finishBy: null, safe: true });
    // Kept in the database: a new dispatcher (a restart) is paused too.
    const after = new Dispatcher(f.deps);
    expect(after.pauseState()?.since).toBe(new Date(clock).toISOString());
    expect(await after.tick()).toEqual([]);

    pause.setFactoryPaused(false);
    expect(d.status().pause).toBeNull();
    expect(await d.tick()).toHaveLength(1);
    await d.idle();
    await d.stop();
  });

  it('lets the running step finish, then gives the unit back where it stopped; resume picks it up', async () => {
    loose('f-ph0009');
    let release: () => void = () => {};
    const holdVerify = new Promise<void>((r) => (release = r));
    const f = fake({ holdVerify });
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toHaveLength(1);
    // Wait until the unit sits in verify.
    await vi.waitFor(() => expect(f.verifyRuns()).toBe(1));

    pause.setFactoryPaused(true, clock);
    expect(d.status().pause).toMatchObject({ running: 1, safe: false });
    release();
    await d.idle();

    // Verify finished and was recorded; nothing after it ran.
    const state = runState.getRunState(ALPHA, 'f-ph0009')!;
    expect(state.progress.outcomes.verify).toBe('pass');
    expect(state.progress.current).toBeNull();
    expect(f.steps).toEqual(['implement']);
    expect(store.getItem(ALPHA, 'f-ph0009')).toMatchObject({ status: 'open', claimOwner: null });
    expect(d.status().pause).toMatchObject({ running: 0, safe: true });

    pause.setFactoryPaused(false);
    expect(await d.tick()).toHaveLength(1);
    await d.idle();
    // Resumed after verify: self-review and summary, then the review parks; implement never re-ran.
    expect(f.steps).toEqual(['implement', 'self-review', 'summary']);
    expect(store.getItem(ALPHA, 'f-ph0009')?.status).toBe('parked');
    await d.stop();
  });

  it('stops a track between its features, and resume starts at the next one', async () => {
    for (const id of ['f-ph0021', 'f-ph0022', 'f-ph0023']) {
      clock += 1000;
      store.createItem({ projectCwd: ALPHA, featureId: id, trackName: 'Pause me', workflow: 'track' }, clock);
    }
    const f = fake();
    const run = f.deps.runClaude;
    const built: (string | undefined)[] = [];
    f.deps.runClaude = (async (cwd: string, prompt: string, globs: string[], o: RunOptions = {}) => {
      if (o.tag?.stage === 'features') built.push(o.tag.featureId);
      // Paused while the first feature is being built.
      if (built.length === 1) pause.setFactoryPaused(true, clock);
      return run(cwd, prompt, globs, o);
    }) as EngineDeps['runClaude'];
    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();
    expect(built).toEqual(['f-ph0021']);
    const state = runState.getRunState(ALPHA, 'track:Pause me')!;
    expect(state.progress.featuresDone).toEqual(['f-ph0021']);
    expect(state.progress.current).toBeNull();
    expect(store.getItem(ALPHA, 'f-ph0022')).toMatchObject({ status: 'open', claimOwner: null });
    expect(d.status().pause).toMatchObject({ running: 0, safe: true });

    pause.setFactoryPaused(false);
    await d.tick();
    await d.idle();
    expect(built).toEqual(['f-ph0021', 'f-ph0022', 'f-ph0023']);
    await d.stop();
  });

  it('a timed-out run is not continued while paused; the next claim resumes its session', async () => {
    loose('f-ph0024');
    const f = fake({
      fail: (step, n) => {
        if (step !== 'implement' || n > 1) return undefined;
        pause.setFactoryPaused(true, clock);
        return new RunTimedOutError(60_000);
      },
    });
    f.deps.timeoutContinuations = () => 2;
    f.deps.lastSessionOf = () => (f.steps.length > 0 ? 'sess-cut' : null);
    expect(await runUnit(claimed('f-ph0024'), f.deps, { signal: signal() })).toEqual({ kind: 'paused' });
    expect(f.steps).toEqual(['implement']);
    expect(runState.getRunState(ALPHA, 'f-ph0024')).toMatchObject({ sessionId: 'sess-cut', progress: { current: 'implement' } });

    pause.setFactoryPaused(false);
    await runUnit(claimed('f-ph0024'), f.deps, { signal: signal() });
    const second = vi.mocked(f.deps.runClaude).mock.calls[1];
    expect(second[3]?.resumeSessionId).toBe('sess-cut');
  });

  it('is not safe while a merge is queued to run, but one held by the checkout does not count', () => {
    const merge = (id: string, cwd: string, status: string) =>
      getDatabase()
        .prepare(
          `INSERT INTO factory_merges (id, project_key, project_cwd, kind, branch, worktree_path, base_branch, feature_ids, status, created_at, updated_at)
           VALUES (?, ?, ?, 'item', ?, 'C:\\wt', 'main', '[]', ?, '2026-12-11', '2026-12-11')`
        )
        .run(id, cwd.toLowerCase(), cwd, id, status);
    getDatabase().exec('DELETE FROM factory_merges');
    merge('mq-a', ALPHA, 'queued');
    expect(pause.runningMergeCount()).toBe(1);
    merge('mq-b', ALPHA, 'holding');
    expect(pause.runningMergeCount()).toBe(0);
    merge('mq-c', 'C:\\projects\\beta', 'running');
    expect(pause.runningMergeCount()).toBe(1);
    getDatabase().exec('DELETE FROM factory_merges');
  });

  it("estimates when running steps finish from each step's typical run time", async () => {
    // Two finished implement runs of 10 and 20 minutes: typical 20 (upper median).
    const insert = getDatabase().prepare(
      "INSERT INTO agent_runs (session_id, project_cwd, kind, job_id, stage, started_at, ended_at) VALUES ('s', ?, 'factory', 'j', 'implement', ?, ?)"
    );
    insert.run(ALPHA, '2026-12-10T10:00:00.000Z', '2026-12-10T10:10:00.000Z');
    insert.run(ALPHA, '2026-12-10T11:00:00.000Z', '2026-12-10T11:20:00.000Z');
    expect(pause.typicalStepMs('implement')).toBe(20 * 60_000);
    expect(pause.typicalStepMs('verify')).toBeNull();

    loose('f-ph0010');
    const f = fake();
    let unblock: () => void = () => {};
    const gate = new Promise<void>((r) => (unblock = r));
    f.deps.runClaude = vi.fn(async (_c: string, _p: string, _g: string[], o: RunOptions = {}) => {
      await Promise.race([gate, new Promise((_, rej) => o.signal?.addEventListener('abort', () => rej(new RunAbortedError()), { once: true }))]);
      return { isError: false, result: `done${passingReport('')}`, permissionDenials: 0, sessionId: 's1' };
    }) as unknown as EngineDeps['runClaude'];
    const d = new Dispatcher(f.deps);
    await d.tick();
    await vi.waitFor(() => expect(runState.getRunState(ALPHA, 'f-ph0010')?.progress.current).toBe('implement'));
    pause.setFactoryPaused(true, clock);
    clock += 5 * 60_000;
    // Started at T0-ish, 5 minutes in: about 15 minutes left.
    const state = d.pauseState()!;
    expect(state.running).toBe(1);
    expect(Date.parse(state.finishBy!) - clock).toBeGreaterThan(14 * 60_000);
    expect(Date.parse(state.finishBy!) - clock).toBeLessThanOrEqual(16 * 60_000);
    unblock();
    await d.idle();
    await d.stop();
  });
});

describe('board status line data', () => {
  it('a running step carries when it started', async () => {
    loose('f-ph0011');
    const f = fake();
    let seen: string | null | undefined;
    f.deps.runClaude = vi.fn(async () => {
      seen = unitOf('f-ph0011')?.since;
      return { isError: false, result: `done${passingReport('')}`, permissionDenials: 0, sessionId: 's1' };
    }) as unknown as EngineDeps['runClaude'];
    await runUnit(claimed('f-ph0011'), f.deps, { signal: signal() });
    expect(seen).toBe(new Date(clock).toISOString());
  });

  it('a merge the queue parked waits since its items parked, not since the hand-off', () => {
    loose('f-ph0014');
    runState.ensureRunState(ALPHA, 'f-ph0014', [], clock);
    const parkedAt = clock + 60 * 60_000;
    store.updateItem(ALPHA, 'f-ph0014', { status: 'parked' }, parkedAt);
    const u = unitOf('f-ph0014');
    expect(u?.park).toBeNull();
    expect(u?.since).toBe(new Date(parkedAt).toISOString());
  });

  it('a wait on another item says when it began and that the blocker has not started', () => {
    loose('f-ph0012');
    loose('f-ph0013');
    store.addDependency({ projectCwd: ALPHA, fromFeature: 'f-ph0013', toFeature: 'f-ph0012', type: 'blocks' }, clock);
    const u = unitOf('f-ph0013');
    expect(u?.waitsFor).toEqual(['f-ph0012']);
    expect(u?.blockerNote).toBe('f-ph0012 not started');
    expect(u?.since).toBe(new Date(clock).toISOString());
  });
});
