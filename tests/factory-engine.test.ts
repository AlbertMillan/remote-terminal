import { describe, it, expect, beforeEach, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * The factory engine (project/code-factory.md, f-uwj3b0): the runner and the
 * dispatcher over a real item store, with every outside effect (claude, git,
 * the ledger, plan usage, the merge sink) behind fake EngineDeps. No claude is
 * ever spawned.
 */

const dataDir = makeTmpDataDir('factory-engine');
const configPath = join(dataDir, 'config.json');
// Review by "me": these tests are about the engine; the reviewer agent is factory-review.test.ts.
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'me' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const { LEASE_EXPIRY_MS, LEASE_RENEW_MS } = await import('../src/server/factory/types.js');
const { RunAbortedError, RunTimedOutError, runSeated, refillSeats, seatState } = await import('../src/server/agent/claude-run.js');
const { setFactoryConfig } = await import('../src/server/config.js');
const { DEFAULT_SEAT_SETTINGS } = await import('../src/server/factory/seats.js');
const { runUnit } = await import('../src/server/factory/runner.js');
const { Dispatcher, releaseParked, DEFER_MS } = await import('../src/server/factory/dispatcher.js');
const { ProjectBusyError } = await import('../src/server/projects/project-lock.js');
const runState = await import('../src/server/factory/run-state.js');
const checks = await import('../src/server/factory/check-results.js');
const { unitJobId } = await import('../src/server/factory/deps.js');
const { passingReport } = await import('./helpers/build-report.js');
const parks = await import('../src/server/factory/parks.js');
const buildReports = await import('../src/server/factory/build-report.js');
const { DEFAULT_FACTORY_LIMITS } = await import('../src/server/factory/limits.js');
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type MergeEntry = import('../src/server/factory/merge-sink.js').MergeEntry;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;

const ALPHA = 'C:\\projects\\alpha';
const BETA = 'C:\\projects\\beta';
const GAMMA = 'C:\\projects\\gamma';
const T0 = Date.parse('2026-11-26T10:00:00.000Z');

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => closeDatabase());

/** Settings → Factory → Seats, as the pool and the dispatcher read it. */
function setSeats(total: number, backToBack = DEFAULT_SEAT_SETTINGS.backToBack) {
  setFactoryConfig('seats', { total, backToBack });
  refillSeats();
}

let clock = T0;
beforeEach(() => {
  clock = T0;
  setSeats(DEFAULT_SEAT_SETTINGS.total);
  getDatabase().exec('DELETE FROM factory_runs; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_check_results; DELETE FROM factory_build_reports');
});
afterEach(() => {
  vi.useRealTimers();
});

interface Run {
  cwd: string;
  prompt: string;
  globs: string[];
  opts: RunOptions;
}

/**
 * Fake deps. `reply(step, n)` answers the nth agent run of a step; `hold` makes
 * every agent run wait until aborted (a long-running unit holding its seat).
 */
function fake(
  opts: {
    reply?: (step: string, n: number) => string | undefined;
    hold?: boolean;
    verify?: (n: number) => boolean;
    /** Every verify command waits for this before it answers. */
    verifyGate?: Promise<void>;
    /** The project declares no verify commands. */
    noChecks?: boolean;
  } = {}
) {
  const runs: Run[] = [];
  const enqueued: MergeEntry[] = [];
  const events: unknown[] = [];
  const commits: string[] = [];
  const ticks: string[] = [];
  let verifyRuns = 0;
  const state = {
    tokens: 0,
    lastSession: null as string | null,
    planUsage: null as EngineDeps['planUsage'] extends (c: string) => infer R ? R : never,
    dirty: [] as string[],
    /** The unit's own files (handoff.ts), by `<unit>/<name>`. */
    files: new Map<string, string>(),
    lastEnded: null as number | null,
  };
  let sessions = 0;
  const agents = { now: 0, max: 0 };
  // Seat runs go through the real seat pool (claude-run.ts), as runClaude's do.
  const seated = <T,>(cwd: string, o: RunOptions, body: () => Promise<T>): Promise<T> => {
    const counted = async () => {
      agents.max = Math.max(agents.max, ++agents.now);
      try {
        return await body();
      } finally {
        agents.now--;
      }
    };
    return o.seat ? runSeated(counted, o.seat, cwd, o.signal) : counted();
  };
  const deps: EngineDeps = {
    runClaude: vi.fn((cwd: string, prompt: string, globs: string[], o: RunOptions = {}) => seated(cwd, o, async () => {
      runs.push({ cwd, prompt, globs, opts: o });
      const step = o.tag?.stage ?? '?';
      const n = runs.filter((r) => r.opts.tag?.stage === step).length;
      if (opts.hold) {
        await new Promise((_, reject) => {
          if (o.signal?.aborted) reject(new RunAbortedError());
          o.signal?.addEventListener('abort', () => reject(new RunAbortedError()), { once: true });
        });
      }
      const result =
        opts.reply?.(step, n) ?? (step === 'self-review' ? '{"verdict": "pass", "findings": []}' : `${step} done${passingReport(prompt)}`);
      return { isError: false, result, permissionDenials: 0, sessionId: o.resumeSessionId ?? `sess-${++sessions}` };
    })) as unknown as EngineDeps['runClaude'],
    prepareWorktree: async (unit) => ({ path: `C:\\wt\\${unit.unitId}`, branch: `factory/${unit.unitId}`, baseBranch: 'main' }),
    dirtyFiles: async () => state.dirty,
    commit: async (_path, message) => {
      commits.push(message);
      return true;
    },
    headCommit: async () => `sha${commits.length}`,
    features: (_cwd, ids) => ids.map((id) => ({ id, title: `Title ${id}`, spec: `project/${id}.md` })),
    verifyCommands: () => (opts.noChecks ? [] : ['npm test']),
    runCommand: async () => {
      verifyRuns++;
      if (opts.verifyGate) await opts.verifyGate;
      const ok = opts.verify ? opts.verify(verifyRuns) : true;
      return { ok, output: ok ? '' : 'FAIL tests/x.test.ts' };
    },
    tickFeature: async (_cwd, _wt, id) => {
      ticks.push(id);
    },
    tokensUsed: () => state.tokens,
    lastSessionOf: () => state.lastSession,
    writeSummary: () => 'summary.md',
    diffStat: async () => ' src/a.ts | 3 +++\n 1 file changed, 3 insertions(+)',
    readUnitFile: (_cwd, unit, name) => state.files.get(`${unit}/${name}`) ?? null,
    writeUnitFile: (_cwd, unit, name, content) => {
      state.files.set(`${unit}/${name}`, content);
      return `prompts/${unit}/${name}`;
    },
    lastRunEndedAt: () => state.lastEnded,
    planUsage: () => state.planUsage,
    mergeSink: () => ({ enqueue: (e) => enqueued.push(e) }),
    notify: (e) => events.push(e),
    stepTimeoutMs: () => 60_000,
    now: () => clock,
  };
  return { deps, runs, enqueued, events, commits, ticks, state, agents, verifyRuns: () => verifyRuns };
}

const stepsRun = (runs: Run[]) => runs.map((r) => r.opts.tag?.stage);

function loose(featureId: string, cwd = ALPHA, priority?: number) {
  clock += 1000;
  return store.createItem({ projectCwd: cwd, featureId, trackName: 'Inbox', workflow: 'item', priority }, clock);
}

function trackItem(featureId: string, trackName = 'Factory', cwd = ALPHA) {
  clock += 1000;
  return store.createItem({ projectCwd: cwd, featureId, trackName, workflow: 'track' }, clock);
}

const OWNER = { owner: 'run:test', kind: 'run' as const };

function claimed(featureId: string, cwd = ALPHA) {
  expect(store.claimItem(cwd, featureId, OWNER, clock).ok).toBe(true);
  return {
    ref: { projectCwd: cwd, unitId: featureId, trackName: 'Inbox', isTrack: false, featureIds: [featureId] },
    workflow: 'item',
    owner: OWNER.owner,
    modelTier: null,
  };
}

const signal = () => new AbortController().signal;

describe('runner: one loose item', () => {
  it('runs to review, parks for the user, then hands off to the merge sink once approved', async () => {
    loose('f-aaa111');
    const f = fake();
    const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });

    expect(end).toEqual({ kind: 'parked', reason: expect.stringMatching(/^review/) });
    // shape is a stub (no run); verify runs commands, not claude.
    expect(stepsRun(f.runs)).toEqual(['implement', 'self-review', 'summary']);
    const item = store.getItem(ALPHA, 'f-aaa111');
    expect(item).toMatchObject({ status: 'parked', step: 'review', claimOwner: null });
    expect(f.commits[0]).toBe('Title f-aaa111\n\nFeature: f-aaa111');

    // Neither self-review nor the summary continue implement's conversation.
    const [impl, review, summary] = f.runs;
    expect(impl.opts.resumeSessionId).toBeUndefined();
    expect(review.opts.resumeSessionId).toBeUndefined();
    expect(review.globs).toEqual([]);
    expect(summary.opts.resumeSessionId).toBeUndefined();
    expect(summary.globs).toEqual([]);
    expect(impl.opts.tag).toMatchObject({ projectCwd: ALPHA, kind: 'factory', stage: 'implement', featureId: 'f-aaa111' });
    // Every run of a loose item works on its one feature.
    expect(f.runs.map((r) => r.opts.tag?.featureId)).toEqual(['f-aaa111', 'f-aaa111', 'f-aaa111']);
    // Admitted by seat (held only while it runs), not by the project's lane.
    expect(impl.opts.seat).toEqual({ holder: 'c:\\projects\\alpha|f-aaa111', warm: false });
    expect(impl.opts.laneKey).toBeUndefined();

    releaseParked(ALPHA, 'f-aaa111', { outcome: 'approved' }, f.deps);
    expect(store.getItem(ALPHA, 'f-aaa111')?.status).toBe('open');

    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();
    expect(f.enqueued).toEqual([
      {
        projectCwd: ALPHA,
        kind: 'item',
        branch: 'factory/f-aaa111',
        worktreePath: 'C:\\wt\\f-aaa111',
        baseBranch: 'main',
        featureIds: ['f-aaa111'],
      },
    ]);
    // Left open at step merge with no claim: the queue, not the engine, closes it.
    expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'open', step: 'merge', claimOwner: null });
    // ...and dispatch does not pick it up again.
    expect(await d.tick()).toEqual([]);
    expect(f.enqueued).toHaveLength(1);
  });

  it('parks at merge on a build report that leaves its criteria open, and merges once released (f-8odgyi)', async () => {
    loose('f-aaa111');
    // implement answers no criterion: every one is unanswered, every heading missing.
    const f = fake({ reply: (step) => (step === 'implement' ? 'built it' : undefined) });
    const first = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(first).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review/) });
    const impl = f.runs[0];
    // The structured brief, its numbered criteria and the report it must end with.
    for (const heading of ['## What and why', '## Context', '## Criteria', '## Out of scope', '## How to test', '## Constraints', '## Open·blocking']) {
      expect(impl.prompt).toContain(heading);
    }
    const stored = buildReports.listBuildReports(ALPHA, 'f-aaa111');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ step: 'implement', featureId: 'f-aaa111', blocking: true });
    expect(stored[0].criteria.every((c) => c.status === 'unanswered')).toBe(true);

    releaseParked(ALPHA, 'f-aaa111', { outcome: 'approved' }, f.deps);
    const gated = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(gated).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^build report leaves work open \(f-aaa111: not answered: C1/) });
    expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'parked', step: 'merge' });
    expect(f.enqueued).toHaveLength(0);

    // Released, the same reports pass: the user has read them.
    releaseParked(ALPHA, 'f-aaa111', {}, f.deps);
    expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    expect(f.enqueued).toHaveLength(1);
  });

  it('a fix run that closes a blocking build report clears the merge gate (f-7q99xf)', async () => {
    loose('f-aaa111');
    const closing = '\n## Summary\nFixed.\n## Closed\n- C1: done, tested\n## Open·blocking\nNone.\n## Unverified\nNone.\n## Open·note\nNone.\n## To review\nNone.';
    const f = fake({
      verify: (n) => n > 1,
      reply: (step) => (step === 'implement' ? 'built it' : step === 'fix' ? `fixed${closing}` : undefined),
    });
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    const fix = f.runs.find((r) => r.opts.tag?.stage === 'fix')!;
    // The fix is asked to report against the blocking report's criteria.
    expect(fix.prompt).toContain('must include this report');
    expect(fix.prompt).toContain('Open criteria of f-aaa111:\n- C1:');
    const stored = buildReports.listBuildReports(ALPHA, 'f-aaa111');
    expect(stored.map((r) => [r.step, r.blocking])).toEqual([['implement', true], ['fix', false]]);
    expect(buildReports.blockingReports(ALPHA, 'f-aaa111', ['f-aaa111'])).toEqual([]);

    // Nothing left to park on at merge once the review is released.
    releaseParked(ALPHA, 'f-aaa111', { outcome: 'approved' }, f.deps);
    expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
  });

  it('a fix run whose report leaves a criterion open keeps the merge gate (f-7q99xf)', async () => {
    loose('f-aaa111');
    const f = fake({
      verify: (n) => n > 1,
      reply: (step) =>
        step === 'implement'
          ? 'no report'
          : step === 'fix'
            ? '## Summary\nTried.\n## Closed\nNone.\n## Open·blocking\n- C1: still failing\n## Unverified\nNone.\n## Open·note\nNone.\n## To review\nNone.'
            : undefined,
    });
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    const newest = buildReports.blockingReports(ALPHA, 'f-aaa111', ['f-aaa111']);
    expect(newest).toHaveLength(1);
    expect(newest[0].step).toBe('fix');
    const stored = buildReports.listBuildReports(ALPHA, 'f-aaa111');
    const implementId = stored.find((r) => r.step === 'implement')!.id;
    expect(newest[0].id).not.toBe(implementId);

    // Released from review, the merge step still parks on the fix report.
    releaseParked(ALPHA, 'f-aaa111', { outcome: 'approved' }, f.deps);
    const gated = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(gated).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^build report leaves work open/) });
    expect(JSON.stringify(gated)).toContain('C1');
    expect(buildReports.blockingReports(ALPHA, 'f-aaa111', ['f-aaa111']).map((r) => r.id)).toEqual([newest[0].id]);
    expect(f.enqueued).toHaveLength(0);
  });

  it('a fix run with no report clears the gate when the checks then pass (f-7q99xf fallback)', async () => {
    loose('f-aaa111');
    const f = fake({ verify: (n) => n > 1, reply: (step) => (step === 'implement' ? 'built it' : step === 'fix' ? 'fixed, no report' : undefined) });
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    releaseParked(ALPHA, 'f-aaa111', { outcome: 'approved' }, f.deps);
    expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    expect(buildReports.blockingReports(ALPHA, 'f-aaa111', ['f-aaa111'])).toEqual([]);
    const stored = buildReports.listBuildReports(ALPHA, 'f-aaa111');
    expect(stored.map((r) => [r.step, r.blocking])).toEqual([['implement', true], ['fix', true], ['merge', false]]);
  });

  it('keeps a loose open item through a reply with no report, into the fallback report', async () => {
    loose('f-aaa111');
    const built = '## Summary\nS\n## Closed\n- C1: done\n## Open·blocking\n- the migration is not run\n## Unverified\nNone.\n## Open·note\nNone.\n## To review\nNone.';
    const f = fake({ verify: (n) => n > 1, reply: (step) => (step === 'implement' ? built : step === 'fix' ? 'fixed, no report' : undefined) });
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    const [held] = buildReports.blockingReports(ALPHA, 'f-aaa111', ['f-aaa111']);
    expect(held.step).toBe('fix');
    expect(held.openBlocking.map((i) => i.text)).toEqual(['the migration is not run']);

    releaseParked(ALPHA, 'f-aaa111', { outcome: 'approved' }, f.deps);
    expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    const newest = buildReports.listBuildReports(ALPHA, 'f-aaa111').at(-1)!;
    expect(newest.blocking).toBe(false);
    expect(newest.unverified.map((i) => i.text)).toContain('the migration is not run (no report; checks pass)');
  });

  it('keeps a track feature blocking when the fix reply has a report but no marker for it', async () => {
    for (const id of ['f-ttt001', 'f-ttt002']) trackItem(id);
    const unmarked = '## Summary\nTried.\n## Closed\nNone.\n## Open·blocking\n- C1: still failing\n## Unverified\nNone.\n## Open·note\nNone.\n## To review\nNone.';
    const f = fake({ verify: (n) => n > 1, reply: (step) => (step === 'features' ? 'built it' : step === 'fix' ? unmarked : undefined) as string });
    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();
    expect(f.runs.some((r) => r.opts.tag?.stage === 'fix')).toBe(true);
    expect(buildReports.blockingReports(ALPHA, 'track:Factory', ['f-ttt001', 'f-ttt002']).map((r) => r.step)).toEqual(['fix', 'fix']);
    expect(runState.getRunState(ALPHA, 'track:Factory')?.progress.notes['fix-unreported']).toBeUndefined();
  });

  // Both reach the merge step, so applyVerifyFallback() runs and must decline: a fix
  // really ran (self-review sent it back once) and its reply held no report.
  it.each([
    ['the checks did not run', { skip: ['verify'], noChecks: false, verify: undefined }],
    ['the project has no checks', { skip: [], noChecks: true, verify: 'pass' }],
  ])('a fix run with no report stays blocking when %s', async (_name, c) => {
    loose('f-aaa111');
    runState.ensureRunState(ALPHA, 'f-aaa111', c.skip, clock);
    const changes = '{"verdict": "changes", "findings": [{"severity": "important", "title": "No test", "file": "src/a.ts", "line": 1, "detail": "Add one."}]}';
    const f = fake({
      noChecks: c.noChecks,
      reply: (step, n) =>
        step === 'implement' ? 'built it' : step === 'fix' ? 'fixed, no report' : step === 'self-review' && n === 1 ? changes : undefined,
    });
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(stepsRun(f.runs)).toContain('fix');
    expect(buildReports.listBuildReports(ALPHA, 'f-aaa111').map((r) => [r.step, r.blocking])).toEqual([['implement', true], ['fix', true]]);

    releaseParked(ALPHA, 'f-aaa111', { outcome: 'approved' }, f.deps);
    const gated = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(gated).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^build report leaves work open/) });
    expect(runState.getRunState(ALPHA, 'f-aaa111')?.progress.outcomes.verify).toBe(c.verify);
    expect(buildReports.listBuildReports(ALPHA, 'f-aaa111').map((r) => r.step)).toEqual(['implement', 'fix']);
    expect(f.enqueued).toHaveLength(0);
  });

  it('a fix run with no blocking report asks for none', async () => {
    loose('f-aaa111');
    const f = fake({ verify: (n) => n > 1 });
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    const fix = f.runs.find((r) => r.opts.tag?.stage === 'fix')!;
    expect(fix.prompt).not.toContain('must include this report');
    expect(buildReports.listBuildReports(ALPHA, 'f-aaa111').map((r) => r.step)).toEqual(['implement']);
  });

  it('parks at merge, not handed off, when the sink refuses the entry', async () => {
    loose('f-aaa111');
    const f = fake();
    runState.ensureRunState(ALPHA, 'f-aaa111');
    const progress = runState.getRunState(ALPHA, 'f-aaa111')!.progress;
    for (const s of ['shape', 'implement', 'verify', 'self-review', 'summary', 'review']) progress.outcomes[s] = 'done';
    progress.skipped = ['fix'];
    runState.saveRunState(ALPHA, 'f-aaa111', { progress });
    f.deps.mergeSink = () => ({
      enqueue: () => {
        throw new Error('queue full');
      },
    });
    const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'parked', reason: 'merge failed: queue full' });
    expect(runState.getRunState(ALPHA, 'f-aaa111')?.handedOffAt).toBeNull();
  });

  it('feeds a failing check into fix and re-verifies', async () => {
    loose('f-aaa111');
    const f = fake({ verify: (n) => n > 1 });
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(stepsRun(f.runs)).toEqual(['implement', 'self-review', 'fix', 'self-review', 'summary']);
    const fix = f.runs[2];
    expect(fix.prompt).toContain('FAIL tests/x.test.ts');
    // Fresh with the findings and the diff, not resumed from implement's conversation.
    expect(fix.opts.resumeSessionId).toBeUndefined();
    expect(fix.prompt).toContain('- f-aaa111 Title f-aaa111: project/f-aaa111.md');
    expect(fix.prompt).toContain('git diff --stat main...HEAD');
    expect(fix.prompt).toContain('src/a.ts | 3 +++');
    // Its session (sess-3: self-review ran in sess-2) is the unit's working one from then on.
    expect(fix.opts.resumeSessionId).toBeUndefined();
    expect(runState.getRunState(ALPHA, 'f-aaa111')?.sessionId).toBe('sess-3');
    expect(f.verifyRuns()).toBe(2);
  });

  it('gives fix the self-review findings as data, with severity, file and line', async () => {
    loose('f-aaa111');
    const f = fake({
      reply: (step, n) =>
        (step === 'self-review' && n === 1
          ? '{"verdict": "changes", "findings": [{"severity": "critical", "title": "Off by one", "file": "src/a.ts", "line": 7, "detail": "The loop skips the last item."}]}'
          : undefined) as string,
    });
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    const fix = f.runs.find((r) => r.opts.tag?.stage === 'fix')!;
    expect(fix.prompt).toContain('- [critical] Off by one (src/a.ts:7): The loop skips the last item.');
  });

  it('resumes the session of a fix that was cut short', async () => {
    loose('f-aaa111');
    runState.ensureRunState(ALPHA, 'f-aaa111');
    const progress = runState.getRunState(ALPHA, 'f-aaa111')!.progress;
    for (const s of ['shape', 'implement', 'verify']) progress.outcomes[s] = s === 'verify' ? 'fail' : 'done';
    progress.outcomes['self-review'] = 'pass';
    progress.notes.verify = '$ npm test\nFAIL tests/x.test.ts';
    progress.current = 'fix';
    progress.notes['session-fix'] = 'fix:0';
    runState.saveRunState(ALPHA, 'f-aaa111', { progress, lastCommit: 'sha1' });
    const f = fake();
    f.state.lastSession = 'sess-fix';
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(f.runs[0].opts.tag?.stage).toBe('fix');
    expect(f.runs[0].opts.resumeSessionId).toBe('sess-fix');
    expect(f.runs[0].prompt).toMatch(/was interrupted[\s\S]*Carry on with the fix[\s\S]*FAIL tests\/x\.test\.ts/);
  });

  it('parks after two fix loops that do not settle the review', async () => {
    loose('f-aaa111');
    // A different problem each round: progress, so only the loop cap stops it.
    const found = ['missing test', 'the error path is unhandled', 'leaks the temp folder'];
    const f = fake({
      reply: (step, n) =>
        step === 'self-review' ? JSON.stringify({ verdict: 'changes', findings: [found[n - 1]] }) : 'ok',
    });
    const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/fix ran 2 times/) });
    expect(stepsRun(f.runs).filter((s) => s === 'fix')).toHaveLength(2);
    expect(f.runs.find((r) => r.opts.tag?.stage === 'fix')?.prompt).toContain('missing test');
    expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'parked', step: 'fix' });

    // Released, the loop gets its runs back rather than re-parking at once.
    releaseParked(ALPHA, 'f-aaa111', {}, f.deps);
    expect(runState.getRunState(ALPHA, 'f-aaa111')?.progress.loops.fix).toBe(0);
  });

  it('parks as stuck when the same finding comes back after a fix, before the loop cap', async () => {
    loose('f-aaa111');
    const finding = (detail: string) => ({ severity: 'important', title: 'No test for the empty list', file: 'src/list.ts', line: 4, detail });
    const f = fake({
      reply: (step, n) =>
        step === 'self-review'
          ? JSON.stringify({ verdict: 'changes', findings: [finding(n === 1 ? 'add one' : 'still no test for it')] })
          : 'ok',
    });
    const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^self-review: stuck: the same finding came back after a fix\n- \[important\] No test for the empty list \(src\/list\.ts:4\)/) });
    expect(stepsRun(f.runs).filter((s) => s === 'fix')).toHaveLength(1);

    const results = checks.listCheckResults(ALPHA, 'f-aaa111');
    expect(results.map((r) => [r.step, r.verdict, r.round, r.stuck])).toEqual([
      ['self-review', 'changes', 0, false],
      ['self-review', 'changes', 1, true],
    ]);
    expect(results[0].findings).toEqual([finding('add one')]);
    expect(results[0].featureId).toBe('f-aaa111');

    // Released, the check runs again with no fix between: compared with nothing, so it is
    // not stuck again before a fix has tried.
    releaseParked(ALPHA, 'f-aaa111', {}, f.deps);
    const again = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(stepsRun(f.runs).filter((s) => s === 'fix')).toHaveLength(2);
    expect(again).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^self-review: stuck/) });
  });

  describe('stuck by file (project/factory-stuck-and-hold.md)', () => {
    const PROBLEMS = ['a missing test', 'the wrong status code', 'an unclosed handle', 'a stale cache entry', 'an unused flag', 'a typo in the log'];
    const inFile = (file: (n: number) => string, severity = 'important') =>
      fake({
        reply: (step, n) =>
          step === 'self-review'
            ? JSON.stringify({ verdict: 'changes', findings: [{ severity, title: PROBLEMS[n - 1], file: file(n), line: null, detail: 'fix it' }] })
            : 'ok',
      });
    afterEach(() => setFactoryConfig('runs', { stuckByFile: true, stuckByFileRounds: 3 }));

    it('parks after three rounds of different findings in one file, naming it, and a release gets three more', async () => {
      loose('f-aaa111');
      const f = inFile((n) => (n === 2 ? 'SRC\\merge_queue.rs' : 'src/merge_queue.rs'));
      const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
      expect(end).toMatchObject({
        kind: 'parked',
        reason: expect.stringMatching(/^self-review: stuck: src\/merge_queue\.rs had findings in 3 check rounds running\n- \[important\] an unclosed handle/),
      });
      expect(parks.parkInfo(parks.openParkOf(ALPHA, 'f-aaa111')!)).toMatchObject({ kind: 'stuck', failure: false, detail: null, file: 'src/merge_queue.rs' });
      expect(checks.listCheckResults(ALPHA, 'f-aaa111').map((r) => r.stuck)).toEqual([false, false, true]);

      // Released, the count starts over and its fix loops are given back: three more rounds, two more fixes.
      releaseParked(ALPHA, 'f-aaa111', {}, f.deps);
      expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toMatchObject({ reason: expect.stringMatching(/^self-review: stuck: src\/merge_queue\.rs/) });
      expect(stepsRun(f.runs).filter((s) => s === 'self-review')).toHaveLength(6);
      expect(stepsRun(f.runs).filter((s) => s === 'fix')).toHaveLength(4);
    });

    it('is not stuck when the findings move between files', async () => {
      loose('f-aaa111');
      const f = inFile((n) => (n === 2 ? 'src/other.rs' : 'src/merge_queue.rs'));
      expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toMatchObject({ reason: expect.stringMatching(/fix ran 2 times/) });
    });

    it('does not count nice-to-have findings', async () => {
      loose('f-aaa111');
      const f = inFile(() => 'src/merge_queue.rs', 'nice');
      expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toMatchObject({ reason: expect.stringMatching(/fix ran 2 times/) });
    });

    it('follows Settings → Factory: the rounds, and off', async () => {
      loose('f-aaa111');
      setFactoryConfig('runs', { stuckByFileRounds: 2 });
      expect(await runUnit(claimed('f-aaa111'), inFile(() => 'src/a.rs').deps, { signal: signal() })).toMatchObject({ reason: expect.stringMatching(/in 2 check rounds running/) });

      loose('f-bbb222');
      setFactoryConfig('runs', { stuckByFile: false });
      expect(await runUnit(claimed('f-bbb222'), inFile(() => 'src/a.rs').deps, { signal: signal() })).toMatchObject({ reason: expect.stringMatching(/fix ran 2 times/) });
    });

    it('counts self-review and review rounds together, and a round with no check is no gap', () => {
      const at = (round: number, step: string, verdict: 'changes' | 'pass', file: string | null) =>
        checks.recordCheckResult(
          ALPHA,
          'f-ccc333',
          { step, featureId: 'f-ccc333', sessionId: null, verdict, round, findings: file ? [{ severity: 'important', title: `problem ${round}`, file, line: null, detail: 'x' }] : [] },
          clock + round
        )!;
      at(0, 'self-review', 'changes', 'src/a.rs');
      at(1, 'self-review', 'pass', null);
      at(1, 'review', 'changes', 'src/a.rs');
      // Round 2 was a fix for a failed verify: nothing checked.
      const last = at(3, 'review', 'changes', 'src/a.rs');
      expect(checks.stuckFile(ALPHA, 'f-ccc333', last, '', 3)).toMatchObject({ file: 'src/a.rs', rounds: 3 });
      expect(checks.stuckFile(ALPHA, 'f-ccc333', last, '', 4)).toBeNull();
      // Another feature's results never count.
      expect(checks.stuckFile(ALPHA, 'f-ccc333', { ...last, featureId: 'f-other1' }, '', 3)).toBeNull();
    });
  });

  it('is not stuck after four rounds of four different findings', async () => {
    loose('f-aaa111');
    const found = ['a missing test', 'the wrong status code', 'an unclosed handle', 'a stale cache entry'];
    const f = fake({
      reply: (step, n) =>
        step === 'self-review'
          ? JSON.stringify({ verdict: n <= 4 ? 'changes' : 'pass', findings: n <= 4 ? [{ title: found[n - 1], file: `src/pair${n}.ts`, line: null, detail: 'fix it' }] : [] })
          : 'ok',
    });
    // Two rounds hit the cap; released, two more rounds of new problems, then a pass.
    expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toMatchObject({ reason: expect.stringMatching(/fix ran 2 times/) });
    releaseParked(ALPHA, 'f-aaa111', {}, f.deps);
    const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review/) });
    const results = checks.listCheckResults(ALPHA, 'f-aaa111');
    expect(results.filter((r) => r.verdict === 'changes')).toHaveLength(4);
    expect(results.some((r) => r.stuck)).toBe(false);
    expect(checks.stepCounts(unitJobId(ALPHA, 'f-aaa111'), results).find((s) => s.step === 'self-review')?.sentBackCount).toBe(4);
  });

  it('skips the steps a unit leaves out', async () => {
    loose('f-aaa111');
    runState.ensureRunState(ALPHA, 'f-aaa111', ['self-review']);
    const f = fake();
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(stepsRun(f.runs)).toEqual(['implement', 'summary']);
  });

  it('parks on a failed step, naming it', async () => {
    loose('f-aaa111');
    const f = fake();
    f.deps.prepareWorktree = async () => {
      throw new Error('Track "X" has no branch yet');
    };
    const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'parked', reason: 'setup failed: Track "X" has no branch yet' });
  });
});

describe('runner: a track as one agent', () => {
  it('works the features in order, each in a fresh session, one commit and one tick each', async () => {
    for (const id of ['f-ttt001', 'f-ttt002', 'f-ttt003']) trackItem(id);
    const f = fake();
    const d = new Dispatcher(f.deps);
    const started = await d.tick();
    await d.idle();

    // One seat for the whole track.
    expect(started).toHaveLength(1);
    expect(stepsRun(f.runs).slice(0, 3)).toEqual(['features', 'features', 'features']);
    // No feature carries the one before it: each starts a session of its own.
    for (const run of f.runs.slice(0, 3)) expect(run.opts.resumeSessionId).toBeUndefined();
    expect(f.runs[0].prompt).not.toContain('## Handoff');
    expect(f.runs[1].prompt).toContain('## Handoff');
    expect(f.runs[1].prompt).toContain('Implement feature f-ttt002');
    // Each features run records the feature it builds; a run over the whole track records none.
    expect(f.runs.slice(0, 3).map((r) => r.opts.tag?.featureId)).toEqual(['f-ttt001', 'f-ttt002', 'f-ttt003']);
    expect(f.runs.slice(3).every((r) => r.opts.tag?.featureId === undefined)).toBe(true);
    expect(f.ticks).toEqual(['f-ttt001', 'f-ttt002', 'f-ttt003']);
    expect(f.commits.slice(0, 3)).toEqual([
      'Title f-ttt001\n\nFeature: f-ttt001',
      'Title f-ttt002\n\nFeature: f-ttt002',
      'Title f-ttt003\n\nFeature: f-ttt003',
    ]);
    for (const id of ['f-ttt001', 'f-ttt002', 'f-ttt003']) {
      expect(store.getItem(ALPHA, id)).toMatchObject({ status: 'parked', step: 'review' });
    }

    releaseParked(ALPHA, 'f-ttt002', { outcome: 'approved' }, f.deps);
    await d.tick();
    await d.idle();
    expect(f.enqueued).toEqual([
      expect.objectContaining({ kind: 'track', trackName: 'Factory', featureIds: ['f-ttt001', 'f-ttt002', 'f-ttt003'] }),
    ]);
  });
});

describe('runner: fresh handoffs between features', () => {
  const NOTES_REPLY = `Built it.

## Assumptions
- kept the old cache key

## Notes for the next feature
- the parser lives in src/parse.ts now
- left: the error message wording`;

  it('hands a later feature its spec, the other specs, the diff stat and the previous notes', async () => {
    for (const id of ['f-ttt001', 'f-ttt002']) trackItem(id);
    const f = fake({ reply: (step, n) => (step === 'features' && n === 1 ? NOTES_REPLY : undefined) as string });
    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();

    const [first, second] = f.runs;
    expect(second.opts.resumeSessionId).toBeUndefined();
    expect(second.prompt).toContain('Spec: project/f-ttt002.md');
    expect(second.prompt).toContain('- f-ttt001 Title f-ttt001 (done): project/f-ttt001.md');
    expect(second.prompt).toContain('git diff --stat main...HEAD');
    expect(second.prompt).toContain('src/a.ts | 3 +++');
    expect(second.prompt).toContain('Notes from the previous feature (f-ttt001 Title f-ttt001)');
    expect(second.prompt).toContain('the parser lives in src/parse.ts now');
    expect(second.prompt).toContain('kept the old cache key');
    // Every feature is asked for the notes the next one reads.
    for (const run of [first, second]) expect(run.prompt).toContain('## Notes for the next feature');
    // Kept under the unit's prompt folder, never in the worktree.
    expect(f.state.files.get('track:Factory/notes-f-ttt001.md')).toContain('src/parse.ts');
    expect(f.state.files.get('track:Factory/handoff.md')).toBe(second.prompt);
    // The second feature's session is the unit's working session from then on.
    expect(runState.getRunState(ALPHA, 'track:Factory')?.sessionId).toBe('sess-2');
  });

  it('never hands on notes an earlier send of the track left', async () => {
    for (const id of ['f-ttt001', 'f-ttt002']) trackItem(id);
    const f = fake();
    f.state.files.set('track:Factory/notes-f-ttt001.md', '### Notes\n- STALE from the last send');
    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();
    expect(f.runs[1].prompt).not.toContain('STALE');
    expect(f.runs[1].prompt).not.toContain('Notes from the previous feature');
  });

  it('resumes the session of a feature that was cut short, not the one before it', async () => {
    for (const id of ['f-ttt001', 'f-ttt002']) trackItem(id);
    runState.ensureRunState(ALPHA, 'track:Factory');
    const progress = runState.getRunState(ALPHA, 'track:Factory')!.progress;
    progress.featuresDone = ['f-ttt001'];
    progress.current = 'features';
    progress.notes['session-feature'] = 'f-ttt002';
    runState.saveRunState(ALPHA, 'track:Factory', { progress, lastCommit: 'sha1' });
    const f = fake();
    f.state.lastSession = 'sess-f2';
    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();
    expect(f.runs[0].opts.resumeSessionId).toBe('sess-f2');
    expect(f.runs[0].prompt).toMatch(/was interrupted[\s\S]*Carry on with f-ttt002/);
  });
});

describe('runner: summary', () => {
  it("runs fresh on the setting's model from the diff, the specs, the checks and the builders' notes", async () => {
    loose('f-aaa111');
    const f = fake({ reply: (step) => (step === 'implement' ? '## Assumptions\n- reused the old parser' : undefined) as string });
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    const summary = f.runs.find((r) => r.opts.tag?.stage === 'summary')!;
    expect(summary.opts.resumeSessionId).toBeUndefined();
    expect(summary.opts.model).toBe('sonnet');
    expect(summary.prompt).toContain('git diff main...HEAD');
    expect(summary.prompt).toContain('- f-aaa111 Title f-aaa111: project/f-aaa111.md');
    expect(summary.prompt).toContain('(`npm test`) last passed');
    expect(summary.prompt).toContain('reused the old parser');
    expect(summary.prompt).toContain('do not run the tests or checks again');
    // The working session stays implement's: a later resume or Take over goes there.
    expect(runState.getRunState(ALPHA, 'f-aaa111')?.sessionId).toBe('sess-1');
  });

  it("uses Settings → Factory's summary model", async () => {
    const { setFactoryConfig } = await import('../src/server/config.js');
    setFactoryConfig('runs', { summaryModel: 'haiku' });
    try {
      loose('f-aaa111');
      const f = fake();
      await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
      expect(f.runs.find((r) => r.opts.tag?.stage === 'summary')?.opts.model).toBe('haiku');
      // Only the summary: implement keeps the unit's tier (none here).
      expect(f.runs.find((r) => r.opts.tag?.stage === 'implement')?.opts.model).toBeUndefined();
    } finally {
      setFactoryConfig('runs', { summaryModel: 'sonnet' });
    }
  });
});

describe('runner: cold resume', () => {
  function interrupted() {
    loose('f-aaa111');
    expect(store.claimItem(ALPHA, 'f-aaa111', { owner: 'run:dead', kind: 'run' }, clock).ok).toBe(true);
    runState.ensureRunState(ALPHA, 'f-aaa111');
    const progress = runState.getRunState(ALPHA, 'f-aaa111')!.progress;
    progress.outcomes.shape = 'done';
    progress.current = 'implement';
    runState.saveRunState(ALPHA, 'f-aaa111', { progress, lastCommit: 'sha0' });
    store.releaseClaim(ALPHA, 'f-aaa111', { owner: 'run:dead', kind: 'run' }, clock);
    const f = fake();
    f.state.lastSession = 'sess-old';
    return f;
  }

  it('starts fresh with the full prompt once the session went cold', async () => {
    const f = interrupted();
    f.state.lastEnded = clock - 56 * 60_000;
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(f.runs[0].opts.tag?.stage).toBe('implement');
    expect(f.runs[0].opts.resumeSessionId).toBeUndefined();
    expect(f.runs[0].prompt).toContain('Implement feature f-aaa111');
    // Told its edits are still there, as any interrupted step is.
    expect(f.runs[0].prompt).toMatch(/^Your previous attempt at this step was interrupted/);
  });

  it('resumes a session whose last run ended within the threshold', async () => {
    const f = interrupted();
    f.state.lastEnded = clock - 54 * 60_000;
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(f.runs[0].opts.resumeSessionId).toBe('sess-old');
  });

  it('never starts fresh for age when the threshold is 0', async () => {
    const f = interrupted();
    f.state.lastEnded = clock - 10 * 24 * 60 * 60_000;
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal(), limits: { ...DEFAULT_FACTORY_LIMITS, coldResumeAfterMinutes: 0 } });
    expect(f.runs[0].opts.resumeSessionId).toBe('sess-old');
  });

  it('reads the threshold on every resume, over the limits the unit was launched with', async () => {
    const f = interrupted();
    f.state.lastEnded = clock - 56 * 60_000;
    // Launched under "never", then Settings → Factory set 55 while it ran.
    let reads = 0;
    f.deps.coldResumeMs = () => {
      reads++;
      return 55 * 60_000;
    };
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal(), limits: { ...DEFAULT_FACTORY_LIMITS, coldResumeAfterMinutes: 0 } });
    expect(f.runs[0].opts.resumeSessionId).toBeUndefined();
    expect(reads).toBeGreaterThan(0);
  });
});

describe('runner: a track in a shared worktree', () => {
  it('refuses a fresh track whose worktree already has uncommitted changes', async () => {
    trackItem('f-ttt001');
    const f = fake();
    f.state.dirty = ['src/a.ts', 'notes.md'];
    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();
    expect(f.runs).toHaveLength(0);
    expect(f.commits).toHaveLength(0);
    expect(store.getItem(ALPHA, 'f-ttt001')?.status).toBe('parked');
    expect(runState.getRunState(ALPHA, 'track:Factory')?.parkReason).toMatch(/uncommitted changes \(src\/a\.ts, notes\.md\)/);
  });

  it('does not refuse a resumed track: the dirt is its own unfinished step', async () => {
    trackItem('f-ttt001');
    runState.ensureRunState(ALPHA, 'track:Factory');
    const progress = runState.getRunState(ALPHA, 'track:Factory')!.progress;
    progress.current = 'features';
    runState.saveRunState(ALPHA, 'track:Factory', { progress });
    const f = fake();
    f.state.dirty = ['src/a.ts'];
    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();
    expect(stepsRun(f.runs)[0]).toBe('features');
  });

  it('steps aside on a busy project lock, then ticks and commits without re-running the agent', async () => {
    for (const id of ['f-ttt001', 'f-ttt002']) trackItem(id);
    const f = fake();
    let busy = true;
    const tick = f.deps.tickFeature;
    f.deps.tickFeature = async (cwd, wt, id) => {
      if (id === 'f-ttt002' && busy) {
        busy = false;
        throw new ProjectBusyError('This project is busy (Land). Try again when that finishes.');
      }
      return tick(cwd, wt, id);
    };
    const d = new Dispatcher(f.deps);
    await d.tick();
    await d.idle();

    // Gave its claims back, nothing parked, the built feature remembered.
    for (const id of ['f-ttt001', 'f-ttt002']) {
      expect(store.getItem(ALPHA, id)).toMatchObject({ status: 'open', claimOwner: null });
    }
    const progress = runState.getRunState(ALPHA, 'track:Factory')!.progress;
    expect(progress.featuresDone).toEqual(['f-ttt001']);
    expect(progress.featuresBuilt).toEqual(['f-ttt002']);
    expect(progress.current).toBeNull();
    expect(stepsRun(f.runs)).toEqual(['features', 'features']);

    // Cooling down: not claimed straight back into the busy lock.
    expect(await d.tick()).toEqual([]);
    clock += DEFER_MS + 1;
    expect(await d.tick()).toHaveLength(1);
    await d.idle();

    // f-ttt002's agent did not run again; only its tick and commit happened.
    expect(stepsRun(f.runs).filter((s) => s === 'features')).toHaveLength(2);
    expect(f.ticks).toEqual(['f-ttt001', 'f-ttt002']);
    expect(f.commits.filter((c) => c.endsWith('Feature: f-ttt002'))).toHaveLength(1);
    expect(runState.getRunState(ALPHA, 'track:Factory')!.progress.featuresDone).toEqual(['f-ttt001', 'f-ttt002']);
  });
});

describe('resume after a reclaim', () => {
  it('continues the interrupted step in its session and never redoes finished ones', async () => {
    loose('f-aaa111');
    // A run that died inside implement: claimed, progress recorded, then silence.
    expect(store.claimItem(ALPHA, 'f-aaa111', { owner: 'run:dead', kind: 'run' }, clock).ok).toBe(true);
    runState.ensureRunState(ALPHA, 'f-aaa111');
    const progress = runState.getRunState(ALPHA, 'f-aaa111')!.progress;
    progress.outcomes.shape = 'done';
    progress.current = 'implement';
    runState.saveRunState(ALPHA, 'f-aaa111', { progress, lastCommit: 'sha0' });

    const f = fake();
    // Its session was recorded in agent_runs before the spawn, though it never finished.
    f.state.lastSession = 'sess-dead';
    const d = new Dispatcher(f.deps);

    // Lease still live: nothing to claim.
    expect(await d.tick()).toEqual([]);

    clock += LEASE_EXPIRY_MS + 1;
    expect(await d.tick()).toHaveLength(1);
    await d.idle();

    expect(stepsRun(f.runs)[0]).toBe('implement');
    expect(f.runs[0].opts.resumeSessionId).toBe('sess-dead');
    expect(f.runs[0].prompt).toMatch(/^Your previous attempt at this step was interrupted/);
    // Only the interrupted step is told so.
    expect(f.runs.slice(1).every((r) => !r.prompt.includes('was interrupted'))).toBe(true);
    expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'parked', step: 'review' });
  });

  describe('a work run killed at the step timeout (f-14iwci)', () => {
    /** implement is killed `kills` times; each killed run's session is what agent_runs would name. */
    function killing(kills: number, continuations: number | undefined) {
      const f = fake();
      const attempts: RunOptions[] = [];
      const real = f.deps.runClaude;
      f.deps.runClaude = (async (cwd: string, prompt: string, globs: string[], o: RunOptions = {}) => {
        if (o.tag?.stage === 'implement') {
          attempts.push(o);
          if (attempts.length <= kills) {
            f.state.lastSession = o.resumeSessionId ?? `killed-${attempts.length}`;
            f.runs.push({ cwd, prompt, globs, opts: o });
            throw new RunTimedOutError(60_000);
          }
        }
        return real(cwd, prompt, globs, o);
      }) as EngineDeps['runClaude'];
      if (continuations !== undefined) f.deps.timeoutContinuations = () => continuations;
      return { f, attempts };
    }

    it('continues it at once in its own session, told why, then goes on with the step', async () => {
      loose('f-aaa111');
      const { f, attempts } = killing(2, 2);
      const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
      expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review/) });
      expect(attempts).toHaveLength(3);
      expect(attempts[0].resumeSessionId).toBeUndefined();
      expect(attempts[1].resumeSessionId).toBe('killed-1');
      expect(attempts[2].resumeSessionId).toBe('killed-1');
      const continued = f.runs.filter((r) => r.opts.tag?.stage === 'implement')[1];
      expect(continued.prompt).toMatch(/^Your run was stopped at the step's time limit \(1 min\)/);
      // The brief and its report still ride along, so the gate gets its answer.
      expect(continued.prompt).toContain('must include this report');
      // Each piece gets the whole timeout again.
      expect(attempts.every((o) => o.timeoutMs === 60_000)).toBe(true);
      expect(runState.getRunState(ALPHA, 'f-aaa111')?.sessionId).toBe('killed-1');
    });

    it('parks past the setting, and at the first kill without one', async () => {
      loose('f-aaa111');
      const { f, attempts } = killing(5, 1);
      const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
      expect(end).toEqual({ kind: 'parked', reason: 'implement failed: run timed out after 60s' });
      expect(attempts).toHaveLength(2);

      loose('f-bbb222');
      const none = killing(1, undefined);
      expect(await runUnit(claimed('f-bbb222'), none.f.deps, { signal: signal() })).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/timed out/) });
      expect(none.attempts).toHaveLength(1);
    });
  });

  it('falls back to a fresh run when the session cannot be resumed', async () => {
    loose('f-aaa111');
    const f = fake();
    f.state.lastSession = 'sess-gone';
    const real = f.deps.runClaude;
    f.deps.runClaude = (async (cwd: string, prompt: string, globs: string[], o: RunOptions = {}) => {
      if (o.resumeSessionId === 'sess-gone') throw new Error('No conversation found');
      return real(cwd, prompt, globs, o);
    }) as EngineDeps['runClaude'];
    await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(f.runs[0].opts.resumeSessionId).toBeUndefined();
    expect(f.runs[0].opts.tag?.stage).toBe('implement');
  });

  it('stops without touching the unit once its heartbeat is refused', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    loose('f-aaa111');
    const f = fake({ hold: true });
    const running = runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    await vi.waitFor(() => expect(f.runs).toHaveLength(1));

    // Reclaimed and taken by someone else while the run was busy.
    clock += LEASE_EXPIRY_MS + 1;
    store.reclaimExpiredLeases(clock);
    expect(store.claimItem(ALPHA, 'f-aaa111', { owner: 'run:other', kind: 'run' }, clock).ok).toBe(true);
    vi.advanceTimersByTime(LEASE_RENEW_MS);

    expect(await running).toEqual({ kind: 'lost' });
    expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'in_progress', claimOwner: 'run:other' });
  });

  describe('a superseded run parks nothing', () => {
    const NEWER = { owner: 'run:other', kind: 'run' as const };

    /** The lease expires and a newer run claims the item, before any heartbeat tells this one. */
    function supersede(featureId: string) {
      clock += LEASE_EXPIRY_MS + 1;
      store.reclaimExpiredLeases(clock);
      expect(store.claimItem(ALPHA, featureId, NEWER, clock).ok).toBe(true);
    }

    /** The newer run's claim and the unit's state are as it left them, and nobody was told of a park. */
    function expectUntouched(featureId: string, unitId: string, f: ReturnType<typeof fake>) {
      expect(store.getItem(ALPHA, featureId)).toMatchObject({ status: 'in_progress', claimOwner: NEWER.owner });
      expect(runState.getRunState(ALPHA, unitId)?.parkReason ?? null).toBeNull();
      expect(runState.getRunState(ALPHA, unitId)?.progress.parked ?? null).toBeNull();
      expect(parks.parkHistory(ALPHA, unitId)).toEqual([]);
      expect(f.events).toEqual([]);
    }

    beforeEach(() => {
      getDatabase().exec('DELETE FROM factory_parks');
    });

    it('when its step fails', async () => {
      loose('f-aaa111');
      const f = fake({
        reply: () => {
          supersede('f-aaa111');
          throw new Error('boom');
        },
      });
      expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toEqual({ kind: 'lost' });
      expectUntouched('f-aaa111', 'f-aaa111', f);
    });

    it('when the runaway guard trips, with no runaway notice either', async () => {
      loose('f-aaa111');
      const f = fake({
        reply: () => {
          supersede('f-aaa111');
          f.state.tokens = DEFAULT_FACTORY_LIMITS.runawayTokens + 1;
          return undefined;
        },
      });
      expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toEqual({ kind: 'lost' });
      expectUntouched('f-aaa111', 'f-aaa111', f);
    });

    it('when one feature of its track is held, giving back the others', async () => {
      const ids = ['f-ttt001', 'f-ttt002'];
      for (const id of ids) {
        trackItem(id);
        expect(store.claimItem(ALPHA, id, OWNER, clock).ok).toBe(true);
      }
      const f = fake();
      // A dirty track worktree parks the unit; the second feature changed hands meanwhile.
      f.deps.dirtyFiles = async () => {
        store.updateItem(ALPHA, 'f-ttt002', { status: 'open' });
        expect(store.claimItem(ALPHA, 'f-ttt002', NEWER, clock).ok).toBe(true);
        return ['src/a.ts'];
      };
      const unit = {
        ref: { projectCwd: ALPHA, unitId: 'track:Factory', trackName: 'Factory', isTrack: true, featureIds: ids },
        workflow: 'track',
        owner: OWNER.owner,
        modelTier: null,
      };
      expect(await runUnit(unit, f.deps, { signal: signal() })).toEqual({ kind: 'lost' });
      expectUntouched('f-ttt002', 'track:Factory', f);
      expect(store.getItem(ALPHA, 'f-ttt001')).toMatchObject({ status: 'open', claimOwner: null });
    });
  });

  it('gives back the claims it still holds when one of a track’s features is taken from it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    for (const id of ['f-ttt001', 'f-ttt002']) trackItem(id);
    const f = fake({ hold: true });
    const d = new Dispatcher(f.deps);
    await d.tick();
    await vi.waitFor(() => expect(f.runs).toHaveLength(1));

    // The user cancels one feature mid-run: its claim is gone, the heartbeat refused.
    store.updateItem(ALPHA, 'f-ttt002', { status: 'cancelled' });
    vi.advanceTimersByTime(LEASE_RENEW_MS);
    await d.idle();

    // The other feature does not keep a seat until its lease expires.
    expect(store.getItem(ALPHA, 'f-ttt001')).toMatchObject({ status: 'open', claimOwner: null });
    expect(store.listItems({ status: ['in_progress'] })).toHaveLength(0);
  });
});

describe('a supplanted run writes nothing for the unit (f-4pzvd4)', () => {
  const ID = 'f-aaa111';
  const TABLES = ['factory_runs', 'factory_items', 'factory_parks', 'factory_check_results', 'factory_build_reports'];
  const rows = () => TABLES.map((t) => getDatabase().prepare(`SELECT * FROM ${t} ORDER BY rowid`).all());

  type Fake = ReturnType<typeof fake>;
  const written = (f: Fake) => ({
    rows: rows(),
    commits: [...f.commits],
    enqueued: [...f.enqueued],
    events: [...f.events],
    files: [...f.state.files],
    runs: f.runs.length,
  });

  /** The lease expired and a newer run took the item: everything written up to here, to compare at the end. */
  function supplant(f: Fake) {
    clock += LEASE_EXPIRY_MS + 1;
    store.reclaimExpiredLeases(clock);
    expect(store.claimItem(ALPHA, ID, { owner: 'run:newer', kind: 'run' }, clock).ok).toBe(true);
    // A later write shows in `updated_at` even when it changes nothing else.
    clock += 1000;
    return written(f);
  }

  /** Wraps one dependency so the run is supplanted while it is awaited, on its `nth` call. */
  function during<K extends 'prepareWorktree' | 'runClaude' | 'commit' | 'headCommit' | 'runCommand'>(f: Fake, name: K, then?: () => never, nth = 1) {
    const real = f.deps[name] as (...args: unknown[]) => Promise<unknown>;
    const at = { taken: null as ReturnType<typeof written> | null };
    let calls = 0;
    f.deps[name] = (async (...args: unknown[]) => {
      const result = await real(...args);
      if (++calls === nth) {
        at.taken = supplant(f);
        then?.();
      }
      return result;
    }) as unknown as EngineDeps[K];
    return at;
  }

  async function expectNothingWritten(f: Fake, at: { taken: ReturnType<typeof written> | null }) {
    const end = await runUnit(claimed(ID), f.deps, { signal: signal() });
    expect(at.taken).not.toBeNull();
    expect(end).toEqual({ kind: 'lost' });
    expect(written(f)).toEqual(at.taken);
    expect(store.getItem(ALPHA, ID)).toMatchObject({ status: 'in_progress', claimOwner: 'run:newer' });
  }

  it.each([
    ['its worktree was prepared', 'prepareWorktree', 1],
    ['the build ran', 'runClaude', 1],
    ['the self-review ran', 'runClaude', 2],
    ['it committed', 'commit', 1],
    ['it read the new HEAD', 'headCommit', 1],
    ['the checks ran', 'runCommand', 1],
  ] as const)('supplanted while %s', async (_when, dep, nth) => {
    loose(ID);
    const f = fake();
    await expectNothingWritten(f, during(f, dep, undefined, nth));
  });

  it('supplanted while the checks fail: no fix run', async () => {
    loose(ID);
    const f = fake({ verify: () => false });
    await expectNothingWritten(f, during(f, 'runCommand'));
  });

  it.each([
    ['fails', () => new Error('boom')],
    ['finds the project busy', () => new ProjectBusyError('merging')],
    ['is killed at logoff', () => new Error('claude exited with code 3221225794')],
    ['times out', () => new RunTimedOutError(60_000)],
  ])('supplanted as the step %s: no park, no requeue, no retry', async (_how, error) => {
    loose(ID);
    const f = fake();
    await expectNothingWritten(
      f,
      during(f, 'runClaude', () => {
        throw error();
      })
    );
  });

  it('supplanted past its token budget: no runaway park or notification', async () => {
    loose(ID);
    const f = fake();
    await expectNothingWritten(
      f,
      during(f, 'runClaude', () => {
        f.state.tokens = DEFAULT_FACTORY_LIMITS.runawayTokens + 1;
        throw new Error('boom');
      })
    );
  });

  it('supplanted while discovered work is filed', async () => {
    loose(ID);
    const f = fake({ reply: (step) => (step === 'implement' ? 'done\n```discovered\n[{"title": "Later"}]\n```' : undefined) });
    const at = { taken: null as ReturnType<typeof written> | null };
    f.deps.fileDiscovered = async () => {
      at.taken = supplant(f);
      return [];
    };
    await expectNothingWritten(f, at);
  });

  it('supplanted before the merge step: nothing is handed to the merge queue', async () => {
    loose(ID);
    const f = fake();
    expect((await runUnit(claimed(ID), f.deps, { signal: signal() })).kind).toBe('parked');
    releaseParked(ALPHA, ID, { outcome: 'approved' }, f.deps);
    await expectNothingWritten(f, during(f, 'prepareWorktree'));
    expect(f.enqueued).toEqual([]);
  });

  it('a track that lost one feature to a newer run gives back only the others', async () => {
    const ids = ['f-ttt001', 'f-ttt002'];
    for (const id of ids) {
      trackItem(id);
      expect(store.claimItem(ALPHA, id, OWNER, clock).ok).toBe(true);
    }
    const f = fake();
    f.deps.prepareWorktree = async () => {
      store.updateItem(ALPHA, 'f-ttt002', { status: 'open' }, clock);
      expect(store.claimItem(ALPHA, 'f-ttt002', { owner: 'run:newer', kind: 'run' }, clock).ok).toBe(true);
      return { path: 'C:\\wt\\t', branch: 'factory/t', baseBranch: 'main' };
    };
    const ref = { projectCwd: ALPHA, unitId: 'track:Factory', trackName: 'Factory', isTrack: true, featureIds: ids };
    const end = await runUnit({ ref, workflow: 'track', owner: OWNER.owner, modelTier: null }, f.deps, { signal: signal() });

    expect(end).toEqual({ kind: 'lost' });
    expect(f.runs).toEqual([]);
    expect(runState.getRunState(ALPHA, 'track:Factory')?.worktreePath).toBeNull();
    expect(store.getItem(ALPHA, 'f-ttt001')).toMatchObject({ status: 'open', step: null, claimOwner: null });
    expect(store.getItem(ALPHA, 'f-ttt002')).toMatchObject({ status: 'in_progress', step: null, claimOwner: 'run:newer' });
  });
});

describe('back-to-back', () => {
  it('asks for a seat warm after its first agent call of a claim, and cold again on the next claim', async () => {
    loose('f-aaa111');
    const f = fake();
    expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toMatchObject({ kind: 'parked' });
    // implement, then self-review and summary right behind it: its cache is warm.
    expect(f.runs.map((r) => [r.opts.tag?.stage, r.opts.seat])).toEqual([
      ['implement', { holder: 'c:\\projects\\alpha|f-aaa111', warm: false }],
      ['self-review', { holder: 'c:\\projects\\alpha|f-aaa111', warm: true }],
      ['summary', { holder: 'c:\\projects\\alpha|f-aaa111', warm: true }],
    ]);

    // Parked: the chain ended. Sent back with changes and claimed again, its first call is cold.
    releaseParked(ALPHA, 'f-aaa111', { outcome: 'changes' }, f.deps);
    const again = fake();
    await runUnit(claimed('f-aaa111'), again.deps, { signal: signal() });
    const warm = again.runs.map((r) => r.opts.seat?.warm);
    expect(warm.length).toBeGreaterThan(1);
    expect(warm[0]).toBe(false);
    expect(warm.slice(1).every(Boolean)).toBe(true);
  });

  it('a warm unit gets the next free seat ahead of units that have not started', async () => {
    setSeats(1);
    let releaseFirst!: () => void;
    const first = runSeated(() => new Promise<void>((r) => (releaseFirst = r)), { holder: 'busy' }, 'C:\\wt\\busy');
    const order: string[] = [];
    const ask = (holder: string, warm: boolean) => runSeated(async () => void order.push(holder), { holder, warm }, `C:\\wt\\${holder}`);
    const runs = [ask('cold-1', false), ask('cold-2', false), ask('warm', true)];
    await new Promise((r) => setTimeout(r, 0));
    expect(seatState().waiting).toEqual(['warm', 'cold-1', 'cold-2']);
    releaseFirst();
    await Promise.all([first, ...runs]);
    expect(order).toEqual(['warm', 'cold-1', 'cold-2']);
  });

  it('with Back-to-back off, seats go in the order they were asked for', async () => {
    setSeats(1, false);
    let releaseFirst!: () => void;
    const first = runSeated(() => new Promise<void>((r) => (releaseFirst = r)), { holder: 'busy' }, 'C:\\wt\\busy');
    const order: string[] = [];
    const ask = (holder: string, warm: boolean) => runSeated(async () => void order.push(holder), { holder, warm }, `C:\\wt\\${holder}`);
    const runs = [ask('cold-1', false), ask('warm', true), ask('cold-2', false)];
    await new Promise((r) => setTimeout(r, 0));
    expect(seatState().waiting).toEqual(['cold-1', 'warm', 'cold-2']);
    releaseFirst();
    await Promise.all([first, ...runs]);
    expect(order).toEqual(['cold-1', 'warm', 'cold-2']);
  });
});

describe('runaway guard', () => {
  it('parks a unit past its token budget between steps, and notifies', async () => {
    loose('f-aaa111');
    const f = fake();
    f.state.tokens = DEFAULT_FACTORY_LIMITS.runawayTokens + 1;
    const end = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^runaway/) });
    expect(f.runs).toHaveLength(0);
    expect(f.events).toContainEqual(expect.objectContaining({ kind: 'runaway', unitId: 'f-aaa111' }));
    expect(store.getItem(ALPHA, 'f-aaa111')?.status).toBe('parked');

    // Released, it gets a fresh allowance from what it has spent so far.
    releaseParked(ALPHA, 'f-aaa111', {}, f.deps);
    expect(runState.getRunState(ALPHA, 'f-aaa111')?.progress.tokenBase).toBe(f.state.tokens);
    const again = await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    expect(again).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review/) });
  });

  it('a reopened item starts with a fresh allowance, whatever its cancelled runs spent', async () => {
    loose('f-aaa111');
    const f = fake();
    f.state.tokens = DEFAULT_FACTORY_LIMITS.runawayTokens + 1;
    // Sessions from before the cancel are asked for without a date; only those since this run state may be resumed.
    const asked: (string | undefined)[] = [];
    f.deps.lastSessionOf = (_job, _steps, since) => (asked.push(since), since === undefined ? 'sess-old' : null);
    expect(await runUnit(claimed('f-aaa111'), f.deps, { signal: signal() })).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review/) });
    expect(runState.getRunState(ALPHA, 'f-aaa111')?.progress.tokenBase).toBe(f.state.tokens);
    expect(f.runs[0].opts.resumeSessionId).toBeUndefined();
    expect(asked).toContain(runState.getRunState(ALPHA, 'f-aaa111')?.createdAt);
  });

  it('stops a run mid-step once a heartbeat finds it over budget', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    loose('f-aaa111');
    const f = fake({ hold: true });
    const running = runUnit(claimed('f-aaa111'), f.deps, { signal: signal() });
    await vi.waitFor(() => expect(f.runs).toHaveLength(1));
    f.state.tokens = DEFAULT_FACTORY_LIMITS.runawayTokens + 1;
    vi.advanceTimersByTime(LEASE_RENEW_MS);
    expect(await running).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^runaway/) });
    expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'parked', step: 'implement' });
  });
});

describe('dispatcher limits', () => {
  it('fills 3 seats across projects and no more', async () => {
    for (const [id, cwd] of [
      ['f-a00001', ALPHA],
      ['f-b00001', BETA],
      ['f-c00001', GAMMA],
      ['f-c00002', GAMMA],
    ] as const) {
      loose(id, cwd);
    }
    const f = fake({ hold: true });
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toHaveLength(3);
    expect(await d.tick()).toHaveLength(0);
    expect(store.listItems({ status: ['in_progress'] })).toHaveLength(3);
    await d.stop();
    // Stopped runs give their claims back, to resume on the next start.
    expect(store.listItems({ status: ['in_progress'] })).toHaveLength(0);
  });

  it('runs units of one project side by side, each agent in its own worktree, up to Seats', async () => {
    for (const id of ['f-a00001', 'f-a00002', 'f-a00003']) loose(id);
    loose('f-b00001', BETA);
    const f = fake({ hold: true });
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toHaveLength(3);
    await vi.waitFor(() => expect(seatState().used).toBe(3));
    // No per-project share and no lane depth 1: three agents of alpha run at once.
    expect(seatState().holders.filter((h) => h.startsWith('c:\\projects\\alpha|'))).toHaveLength(3);
    expect(f.agents.max).toBe(3);
    await d.stop();
  });

  it('reads Seats again on every pass, and lowering it stops no running agent', async () => {
    for (const id of ['f-a00001', 'f-a00002', 'f-a00003']) loose(id);
    setSeats(1);
    const f = fake({ hold: true });
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toHaveLength(1);
    expect(await d.tick()).toHaveLength(0);
    setSeats(3);
    expect(await d.tick()).toHaveLength(2);
    await vi.waitFor(() => expect(seatState().used).toBe(3));
    setSeats(1);
    expect(await d.tick()).toHaveLength(0);
    expect(seatState().used).toBe(3);
    expect(store.listItems({ status: ['in_progress'] })).toHaveLength(3);
    await d.stop();
  });

  it('gives a claim a dead run still holds no seat: seats count running agents', async () => {
    loose('f-a00001');
    loose('f-a00002');
    loose('f-a00003');
    expect(store.claimItem(ALPHA, 'f-a00001', { owner: 'run:dead', kind: 'run' }, clock).ok).toBe(true);
    const f = fake({ hold: true });
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toHaveLength(2);
    await d.stop();
  });

  it('runs at most N agents at once across projects', async () => {
    for (const [id, cwd] of [
      ['f-a00001', ALPHA],
      ['f-b00001', BETA],
      ['f-c00001', GAMMA],
      ['f-a00002', ALPHA],
      ['f-b00002', BETA],
    ] as const) {
      loose(id, cwd);
    }
    setSeats(2);
    const f = fake();
    const d = new Dispatcher(f.deps);
    d.start(60_000);
    // Review by me parks each unit after its agent steps; pauseWhenParked (3) then stops dispatch.
    await vi.waitFor(() => expect(store.listItems({ status: ['parked'] }).length).toBeGreaterThanOrEqual(3), { timeout: 4000 });
    await d.stop();
    expect(f.agents.max).toBe(2);
  });

  it('holds no seat while a unit verifies: another unit runs its agent meanwhile', async () => {
    loose('f-a00001');
    loose('f-b00001', BETA);
    setSeats(1);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const f = fake({ verifyGate: gate });
    const d = new Dispatcher(f.deps);
    d.start(60_000);
    // The first unit reaches verify, giving its seat back; the second is claimed and runs.
    await vi.waitFor(() => expect(f.verifyRuns()).toBeGreaterThan(0));
    await vi.waitFor(() => expect(f.runs.some((r) => r.opts.tag?.jobId?.endsWith('f-b00001'))).toBe(true));
    expect(f.agents.max).toBe(1);
    open();
    await d.stop();
  });

  it('at start, releases run claims a previous server process left, never its own', async () => {
    loose('f-a00001');
    loose('f-a00002', BETA);
    expect(store.claimItem(ALPHA, 'f-a00001', { owner: 'run:old-boot:1', kind: 'run' }, clock).ok).toBe(true);
    const f = fake({ hold: true });
    const d = new Dispatcher(f.deps);
    await d.tick(); // claims f-a00002 under this boot
    expect(d.recoverOrphans()).toEqual(['f-a00001']);
    expect(store.getItem(ALPHA, 'f-a00001')).toMatchObject({ status: 'open', claimOwner: null });
    expect(store.getItem(BETA, 'f-a00002')?.status).toBe('in_progress');
    // ...and the freed unit is claimed at once, without waiting out the old lease.
    expect(await d.tick()).toHaveLength(1);
    await d.stop();
  });

  it('pauses dispatch while 3 units wait for the user', async () => {
    for (const id of ['f-p00001', 'f-p00002', 'f-p00003']) {
      loose(id);
      store.updateItem(ALPHA, id, { status: 'parked' });
    }
    loose('f-a00001', BETA);
    const f = fake({ hold: true });
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toEqual([]);
    expect(d.status().paused).toBe('3 waiting for you');

    releaseParked(ALPHA, 'f-p00001', {}, f.deps);
    store.updateItem(ALPHA, 'f-p00001', { status: 'cancelled' });
    expect(await d.tick()).toHaveLength(1);
    await d.stop();
  });

  it('counts a parked track once, however many features it has', async () => {
    for (const id of ['f-t00001', 'f-t00002', 'f-t00003']) {
      trackItem(id);
      store.updateItem(ALPHA, id, { status: 'parked' });
    }
    loose('f-a00001', BETA);
    const f = fake({ hold: true });
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toHaveLength(1);
    await d.stop();
  });

  it('starts nothing new past the plan-usage cap, but lets running units finish', async () => {
    loose('f-a00001');
    loose('f-a00002', BETA);
    const f = fake();
    const future = clock / 1000 + 3600;
    const reading = (pct: number) => ({ usedPercentage: pct, resetsAt: future, observedAt: '', loginUuid: 'u' });

    // A unit already running when the cap is reached.
    setSeats(1);
    const d = new Dispatcher(f.deps);
    expect(await d.tick()).toHaveLength(1);
    f.state.planUsage = { fiveHour: reading(85), sevenDay: reading(10) };
    await d.idle();
    expect(store.getItem(ALPHA, 'f-a00001')?.step).toBe('review'); // finished its steps

    expect(await d.tick()).toEqual([]);
    expect(d.status().capped[BETA]).toMatch(/5-hour usage at 85%/);

    f.state.planUsage = { fiveHour: reading(10), sevenDay: reading(92) };
    expect(await d.tick()).toEqual([]);
    expect(d.status().capped[BETA]).toMatch(/weekly/);

    f.state.planUsage = { fiveHour: reading(10), sevenDay: reading(10) };
    expect(await d.tick()).toHaveLength(1);
    await d.idle();
  });

  it('takes the most urgent ready item first', async () => {
    loose('f-low001', ALPHA, 3);
    loose('f-hi0001', ALPHA, 1);
    const f = fake({ hold: true });
    setSeats(1);
    const d = new Dispatcher(f.deps);
    await d.tick();
    expect(store.getItem(ALPHA, 'f-hi0001')?.status).toBe('in_progress');
    expect(store.getItem(ALPHA, 'f-low001')?.status).toBe('open');
    await d.stop();
  });
});
