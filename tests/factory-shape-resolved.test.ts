import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * Shaping resolves an item that needs no change (f-1xazt5): the reply's
 * `resolved` outcome closes the item as done with its reason, with no build,
 * no merge entry and no spec. No claude, git or plan is touched: runClaude,
 * the plan tick and the worktree teardown are fakes.
 */

const dataDir = makeTmpDataDir('factory-shape-resolved');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'me' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const intakeStore = await import('../src/server/factory/intake-store.js');
const shape = await import('../src/server/factory/shape-step.js');
const runState = await import('../src/server/factory/run-state.js');
const board = await import('../src/server/factory/board.js');
const managerEvents = await import('../src/server/manager/events.js');
const { MAX_RESOLUTION_NOTE } = await import('../src/server/factory/triage.js');
const { ProjectBusyError } = await import('../src/server/projects/project-lock.js');
const { runUnit } = await import('../src/server/factory/runner.js');
const { openParkOf, parkHistory } = await import('../src/server/factory/parks.js');
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;
type MergeEntry = import('../src/server/factory/merge-sink.js').MergeEntry;
type DiscoveredWork = import('../src/server/factory/triage.js').DiscoveredWork;

const CWD = join(dataDir, 'proj');
mkdirSync(CWD, { recursive: true });
writeFileSync(join(CWD, 'PROJECT.md'), '## Track: Inbox\n- [ ] `f-res001` Already done\n');
const ID = 'f-res001';
const REASON = 'src/server/foo.ts already trims the title (since 61d487e)';
const resolvedReply = (reason = REASON, extra: Record<string, unknown> = {}) => JSON.stringify({ resolved: { reason }, discovered: [], ...extra });

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => closeDatabase());

beforeEach(() => {
  getDatabase().exec(
    'DELETE FROM factory_runs; DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_merges; DELETE FROM factory_parks; DELETE FROM manager_events'
  );
  board.clearPlanTitles();
});

function item(featureId = ID, opts: { mockupFirst?: boolean } = {}) {
  store.createItem({ projectCwd: CWD, featureId, trackName: 'Inbox', workflow: 'item' });
  intakeStore.insertIntake({ projectCwd: CWD, featureId, source: 'intake', ...(opts.mockupFirst ? { mockupFirst: true } : {}) });
}

function engine(replies: Record<string, (string | (() => string))[]>, over: Partial<EngineDeps> = {}) {
  const stages: string[] = [];
  const enqueued: MergeEntry[] = [];
  const ticks: { ids: string[]; message: string }[] = [];
  const teardowns: { featureId: string; path: string; branch: string | null }[] = [];
  const filed: DiscoveredWork[][] = [];
  const deps = {
    runClaude: (async (_cwd: string, _prompt: string, _globs: string[], o: RunOptions = {}) => {
      const stage = o.tag?.stage ?? '?';
      stages.push(stage);
      const next = replies[stage]?.shift();
      const result = typeof next === 'function' ? next() : (next ?? `${stage} done`);
      return { isError: false, result, permissionDenials: 0, sessionId: 'sess-x' };
    }) as unknown as EngineDeps['runClaude'],
    prepareWorktree: async (unit: { unitId: string }) => ({ path: `C:\\wt\\factory-${unit.unitId}`, branch: `factory/x-${unit.unitId}`, baseBranch: 'main' }),
    dirtyFiles: async () => [],
    commit: async () => true,
    headCommit: async () => 'sha',
    features: (_cwd: string, ids: string[]) => ids.map((id) => ({ id, title: `Title ${id}`, spec: null })),
    verifyCommands: () => [],
    runCommand: async () => ({ ok: true, output: '' }),
    tickFeature: async () => {},
    tokensUsed: () => 0,
    lastSessionOf: () => null,
    writeSummary: () => 'summary.md',
    planUsage: () => null,
    mergeSink: () => ({ enqueue: (entry: MergeEntry) => void enqueued.push(entry) }),
    fileDiscovered: async (_cwd: string, _from: string, work: DiscoveredWork[]) => {
      filed.push(work);
      return [];
    },
    tickPlanLines: async (_cwd: string, ids: string[], message: string) => {
      ticks.push({ ids, message });
      return ids.map((id) => ({ id, was: 'pending' as const }));
    },
    removeWorktree: async (_cwd: string, featureId: string, o: { path: string; branch: string | null }) => {
      teardowns.push({ featureId, ...o });
      return { removed: true, branchDeleted: true, linksLeft: [] };
    },
    notify: () => {},
    stepTimeoutMs: () => 60_000,
    now: () => Date.now(),
    ...over,
  } satisfies EngineDeps;
  return { deps, stages, enqueued, ticks, teardowns, filed };
}

const claimed = (featureId = ID) => {
  expect(store.claimItem(CWD, featureId, { owner: 'run:t', kind: 'run' }).ok).toBe(true);
  return {
    ref: { projectCwd: CWD, unitId: featureId, trackName: 'Inbox', isTrack: false, featureIds: [featureId] },
    workflow: 'item',
    owner: 'run:t',
    modelTier: null,
  };
};

const signal = () => new AbortController().signal;
const progressOf = (unitId = ID) => runState.getRunState(CWD, unitId)?.progress;

describe('parseShapeReply: the resolved outcome', () => {
  it('accepts a reason, trimmed to one line', () => {
    expect(shape.parseShapeReply(resolvedReply(`  ${REASON}\n  see the test  `, { discovered: [{ title: 'Later' }] }))).toEqual({
      kind: 'resolved',
      reason: `${REASON} see the test`,
      discovered: [{ title: 'Later', detail: null }],
    });
  });

  it('truncates a long reason to the note limit', () => {
    const reply = shape.parseShapeReply(resolvedReply('x'.repeat(MAX_RESOLUTION_NOTE + 50)));
    expect(reply?.kind).toBe('resolved');
    const reason = (reply as { reason: string }).reason;
    expect(reason.length).toBe(MAX_RESOLUTION_NOTE);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('refuses a missing, non-string or blank reason, and a reply mixing outcomes', () => {
    expect(shape.parseShapeReply(JSON.stringify({ resolved: {} }))).toBeNull();
    expect(shape.parseShapeReply(JSON.stringify({ resolved: { reason: 42 } }))).toBeNull();
    expect(shape.parseShapeReply(JSON.stringify({ resolved: { reason: '   ' } }))).toBeNull();
    expect(shape.parseShapeReply(JSON.stringify({ resolved: 'done already' }))).toBeNull();
    const spec = { goal: 'g', acceptance: ['a'] };
    expect(shape.parseShapeReply(resolvedReply(REASON, { spec }))).toBeNull();
    expect(shape.parseShapeReply(resolvedReply(REASON, { question: 'q?', options: ['a', 'b'], default: 'a' }))).toBeNull();
  });
});

describe('the runner on a resolved shaping', () => {
  it('ends the unit done with the reason, one agent run, no implement and no merge entry', async () => {
    item();
    const e = engine({ shape: [resolvedReply()] });
    const end = await runUnit(claimed(), e.deps, { signal: signal() });

    expect(end).toEqual({ kind: 'resolved', reason: REASON });
    expect(e.stages).toEqual(['shape']);
    expect(e.enqueued).toEqual([]);
    expect(getDatabase().prepare('SELECT COUNT(*) AS n FROM factory_merges').get()).toEqual({ n: 0 });

    expect(store.getItem(CWD, ID)).toMatchObject({ status: 'done', step: null, claimOwner: null });
    const intake = intakeStore.getIntake(CWD, ID);
    expect(intake).toMatchObject({ resolutionNote: REASON, specPath: null, files: null });
    expect(intake?.resolvedAt).toBeTruthy();
    expect(existsSync(shape.specPathFor(CWD, ID))).toBe(false);

    expect(e.ticks).toEqual([{ ids: [ID], message: expect.stringContaining(`plan: resolve ${ID}`) }]);
    expect(e.teardowns).toEqual([{ featureId: ID, path: `C:\\wt\\factory-${ID}`, branch: `factory/x-${ID}` }]);

    const unit = board.buildFactoryBoard().units.find((u) => u.unitId === ID);
    expect(unit).toMatchObject({ column: 'done', resolution: REASON });
  });

  it('resolves an item flagged mockup-first without a mockup', async () => {
    item(ID, { mockupFirst: true });
    const e = engine({ shape: [resolvedReply()] });
    const end = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'resolved', reason: REASON });
    expect(e.stages).toEqual(['shape']);
    expect(e.enqueued).toEqual([]);
    expect(store.getItem(CWD, ID)?.status).toBe('done');
  });

  it('files the reply\'s discovered work', async () => {
    item();
    const e = engine({ shape: [resolvedReply(REASON, { discovered: [{ title: 'Elsewhere', detail: 'b.ts' }] })] });
    await runUnit(claimed(), e.deps, { signal: signal() });
    expect(e.filed).toEqual([[{ title: 'Elsewhere', detail: 'b.ts', runId: 'sess-x' }]]);
  });

  it('finishes the resolution on the next claim, without shaping again, after a busy plan tick', async () => {
    item();
    let busy = true;
    const e = engine(
      { shape: [resolvedReply()] },
      {
        tickPlanLines: async () => {
          if (busy) throw new ProjectBusyError('merging');
          return [{ id: ID, was: 'pending' as const }];
        },
      }
    );
    const first = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(first.kind).toBe('deferred');
    expect(store.getItem(CWD, ID)?.status).toBe('open');
    expect(progressOf()?.notes[shape.RESOLVED_NOTE]).toBe(REASON);
    expect(e.teardowns).toEqual([]);

    busy = false;
    const second = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(second).toEqual({ kind: 'resolved', reason: REASON });
    expect(e.stages).toEqual(['shape']);
    expect(store.getItem(CWD, ID)?.status).toBe('done');
    expect(intakeStore.getIntake(CWD, ID)?.resolutionNote).toBe(REASON);
  });

  it('leaves an item cancelled during the plan tick cancelled, and takes the tick back', async () => {
    item();
    const ac = new AbortController();
    const unticks: string[][] = [];
    const events: unknown[] = [];
    const e = engine(
      { shape: [resolvedReply()] },
      {
        // As cancelUnit does: marked first, then the run is aborted.
        tickPlanLines: async () => {
          store.updateItem(CWD, ID, { status: 'cancelled' });
          ac.abort();
          return [{ id: ID, was: 'pending' as const }];
        },
        untickPlanLines: async (_cwd, lines) => {
          const ids = lines.map((l) => l.id);
          unticks.push(ids);
          return ids;
        },
        notify: (ev) => void events.push(ev),
      }
    );
    const end = await runUnit(claimed(), e.deps, { signal: ac.signal });

    expect(end).toEqual({ kind: 'stopped' });
    expect(store.getItem(CWD, ID)).toMatchObject({ status: 'cancelled', claimOwner: null });
    expect(intakeStore.getIntake(CWD, ID)?.resolutionNote).toBeNull();
    expect(intakeStore.getIntake(CWD, ID)?.resolvedAt).toBeNull();
    expect(unticks).toEqual([[ID]]);
    expect(events).toEqual([]);
    expect(managerEvents.listManagerEvents({ projectCwd: CWD }).filter((m) => m.kind === 'resolved')).toEqual([]);
    // The worktree is the cancel's to tear down, once this run has unwound.
    expect(e.teardowns).toEqual([]);
  });

  it('does not close an item cancelled before the run was aborted', async () => {
    item();
    const e = engine(
      { shape: [resolvedReply()] },
      {
        tickPlanLines: async () => {
          store.updateItem(CWD, ID, { status: 'cancelled' });
          return [{ id: ID, was: 'pending' as const }];
        },
      }
    );
    const end = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'lost' });
    expect(store.getItem(CWD, ID)?.status).toBe('cancelled');
  });

  it('does not close an item another owner took during the plan tick', async () => {
    item();
    const e = engine(
      { shape: [resolvedReply()] },
      {
        tickPlanLines: async () => {
          store.updateItem(CWD, ID, { status: 'open' });
          expect(store.claimItem(CWD, ID, { owner: 'run:other', kind: 'run' }).ok).toBe(true);
          return [{ id: ID, was: 'pending' as const }];
        },
      }
    );
    const end = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'lost' });
    expect(store.getItem(CWD, ID)).toMatchObject({ status: 'in_progress', claimOwner: 'run:other' });
  });

  it.each(['still holds the item', 'has already closed it'])('takes no tick back when a newer run %s', async (state) => {
    item();
    const unticks: string[][] = [];
    const e = engine(
      { shape: [resolvedReply()] },
      {
        // The lease expired during the tick: the item was reclaimed and claimed again.
        tickPlanLines: async () => {
          store.updateItem(CWD, ID, { status: 'open' });
          expect(store.claimItem(CWD, ID, { owner: 'run:other', kind: 'run' }).ok).toBe(true);
          if (state === 'has already closed it') store.updateItem(CWD, ID, { status: 'done', step: null });
          return [{ id: ID, was: 'pending' as const }];
        },
        untickPlanLines: async (_cwd, lines) => {
          const ids = lines.map((l) => l.id);
          unticks.push(ids);
          return ids;
        },
      }
    );
    const end = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'lost' });
    expect(unticks).toEqual([]);
  });

  it.each(['has no saved resolution', 'is of another unit'])('takes the tick back when the newer run that holds the item %s', async (state) => {
    item();
    const unticks: string[][] = [];
    const e = engine(
      { shape: [resolvedReply()] },
      {
        tickPlanLines: async () => {
          store.updateItem(CWD, ID, { status: 'open' });
          if (state === 'is of another unit') getDatabase().prepare("UPDATE factory_items SET workflow = 'track' WHERE feature_id = ?").run(ID);
          else {
            const progress = progressOf()!;
            delete progress.notes[shape.RESOLVED_NOTE];
            runState.saveRunState(CWD, ID, { progress });
          }
          expect(store.claimItem(CWD, ID, { owner: 'run:other', kind: 'run' }).ok).toBe(true);
          return [{ id: ID, was: 'pending' as const }];
        },
        untickPlanLines: async (_cwd, lines) => {
          const ids = lines.map((l) => l.id);
          unticks.push(ids);
          return ids;
        },
      }
    );
    const end = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'lost' });
    expect(unticks).toEqual([[ID]]);
    expect(store.getItem(CWD, ID)).toMatchObject({ status: 'in_progress', claimOwner: 'run:other' });
  });

  it('saves and ticks nothing when a newer run already going holds the item: its saved state stays its own', async () => {
    item();
    const owner = 'run:newer:going';
    const unticks: string[][] = [];
    let release = () => {};
    const released = new Promise<void>((r) => (release = r));
    let shaping = () => {};
    const inShape = new Promise<void>((r) => (shaping = r));
    // The newer run read the unit's state before the older one saved its resolution, and shapes again.
    const newer = engine(
      {},
      {
        runClaude: (async () => {
          shaping();
          await released;
          return { isError: false, result: 'not a shaping reply', permissionDenials: 0, sessionId: 'sess-n' };
        }) as unknown as EngineDeps['runClaude'],
      }
    );
    let newerRun: Promise<unknown> = Promise.resolve();
    const unit = claimed();
    const older = engine(
      {
        // The lease expired while this shaping ran: the item was reclaimed and a newer run started.
        shape: [
          () => {
            store.updateItem(CWD, ID, { status: 'open' });
            expect(store.claimItem(CWD, ID, { owner, kind: 'run' }).ok).toBe(true);
            newerRun = runUnit({ ...unit, owner }, newer.deps, { signal: signal() });
            return resolvedReply();
          },
        ],
      },
      {
        untickPlanLines: async (_cwd, lines) => {
          const ids = lines.map((l) => l.id);
          unticks.push(ids);
          return ids;
        },
      }
    );
    expect(await runUnit(unit, older.deps, { signal: signal() })).toEqual({ kind: 'lost' });
    // No save over the newer run's state, and no tick for closeResolved to refuse.
    expect(progressOf()?.notes[shape.RESOLVED_NOTE]).toBeUndefined();
    expect(older.ticks).toEqual([]);

    await inShape;
    release();
    expect((await newerRun as { kind: string }).kind).toBe('parked');
    // Nothing was ticked or left to it, so nothing is taken back.
    expect(unticks).toEqual([]);
  });

  it('judges a newer run already going by its own progress, not the saved note', async () => {
    item();
    const owner = 'run:newer:without-note';
    const unticks: string[][] = [];
    let release = () => {};
    const released = new Promise<void>((r) => (release = r));
    let shaping = () => {};
    const inShape = new Promise<void>((r) => (shaping = r));
    const newer = engine(
      {},
      {
        runClaude: (async () => {
          shaping();
          await released;
          return { isError: false, result: 'not a shaping reply', permissionDenials: 0, sessionId: 'sess-n' };
        }) as unknown as EngineDeps['runClaude'],
      }
    );
    let newerRun: Promise<unknown> = Promise.resolve();
    const unit = claimed();
    const older = engine(
      { shape: [resolvedReply()] },
      {
        // The lease expired during the tick: the newer run starts from a state without the
        // note, and the saved state carries it again by the time the older run is refused.
        tickPlanLines: async () => {
          store.updateItem(CWD, ID, { status: 'open' });
          expect(store.claimItem(CWD, ID, { owner, kind: 'run' }).ok).toBe(true);
          const progress = progressOf()!;
          delete progress.notes[shape.RESOLVED_NOTE];
          runState.saveRunState(CWD, ID, { progress });
          newerRun = runUnit({ ...unit, owner }, newer.deps, { signal: signal() });
          await inShape;
          const saved = progressOf()!;
          saved.notes[shape.RESOLVED_NOTE] = REASON;
          runState.saveRunState(CWD, ID, { progress: saved });
          return [{ id: ID, was: 'pending' as const }];
        },
        untickPlanLines: async (_cwd, lines) => {
          const ids = lines.map((l) => l.id);
          unticks.push(ids);
          return ids;
        },
      }
    );
    expect(await runUnit(unit, older.deps, { signal: signal() })).toEqual({ kind: 'lost' });
    // Reopened, not handed over: the running holder builds, whatever the saved state says.
    expect(progressOf()?.notes[shape.RESOLVED_NOTE]).toBe(REASON);
    expect(unticks).toEqual([[ID]]);

    release();
    expect((await newerRun as { kind: string }).kind).toBe('parked');
    expect(unticks).toEqual([[ID]]);
  });

  it('neither parks nor saves over a newer run that holds the item', async () => {
    item();
    const events: unknown[] = [];
    const e = engine(
      {
        // The lease expired while this shaping ran; its reply then parks the older run.
        shape: [
          () => {
            store.updateItem(CWD, ID, { status: 'open' });
            expect(store.claimItem(CWD, ID, { owner: 'run:other', kind: 'run' }).ok).toBe(true);
            const progress = progressOf()!;
            progress.notes.newer = 'kept';
            runState.saveRunState(CWD, ID, { progress });
            return 'not a shaping reply';
          },
        ],
      },
      { notify: (ev) => void events.push(ev) }
    );
    const end = await runUnit(claimed(), e.deps, { signal: signal() });

    expect(end).toEqual({ kind: 'lost' });
    expect(progressOf()?.notes.newer).toBe('kept');
    expect(progressOf()?.parked).toBeNull();
    expect(store.getItem(CWD, ID)).toMatchObject({ status: 'in_progress', claimOwner: 'run:other' });
    expect(runState.getRunState(CWD, ID)?.parkReason).toBeNull();
    expect(openParkOf(CWD, ID)).toBeNull();
    expect(parkHistory(CWD, ID)).toEqual([]);
    expect(events).toEqual([]);
  });

  it.each([
    ['is refused its own close', [[{ id: ID, was: 'blocked' }]]],
    ['steps aside on a busy plan tick', [[{ id: ID, was: 'blocked' }]]],
    ['closes the item', []],
  ])('a newer run that was left the tick and %s', async (how, expected) => {
    item();
    const owner = `run:newer:${how}`;
    const unticks: unknown[] = [];
    const untickPlanLines: EngineDeps['untickPlanLines'] = async (_cwd, lines) => {
      unticks.push(lines);
      return lines.map((l) => l.id);
    };
    const older = engine(
      { shape: [resolvedReply()] },
      {
        tickPlanLines: async () => {
          store.updateItem(CWD, ID, { status: 'open' });
          expect(store.claimItem(CWD, ID, { owner, kind: 'run' }).ok).toBe(true);
          return [{ id: ID, was: 'blocked' as const }];
        },
        untickPlanLines,
      }
    );
    const unit = claimed();
    expect(await runUnit(unit, older.deps, { signal: signal() })).toEqual({ kind: 'lost' });
    expect(unticks).toEqual([]);

    // Its tick finds the line `[x]` already, so it gets nothing back.
    const newer = engine(
      {},
      {
        tickPlanLines: async () => {
          if (how === 'is refused its own close') store.updateItem(CWD, ID, { status: 'cancelled' });
          if (how === 'steps aside on a busy plan tick') throw new ProjectBusyError('merging');
          return [];
        },
        untickPlanLines,
      }
    );
    await runUnit({ ...unit, owner }, newer.deps, { signal: signal() });
    expect(newer.stages).toEqual([]);
    expect(unticks).toEqual(expected);
  });

  it('takes the tick back when a session took the item over during it', async () => {
    item();
    const unticks: string[][] = [];
    const e = engine(
      { shape: [resolvedReply()] },
      {
        tickPlanLines: async () => {
          expect(store.claimForSession(CWD, [ID], 'sess-1').ok).toBe(true);
          return [{ id: ID, was: 'pending' as const }];
        },
        untickPlanLines: async (_cwd, lines) => {
          const ids = lines.map((l) => l.id);
          unticks.push(ids);
          return ids;
        },
      }
    );
    const end = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'lost' });
    expect(unticks).toEqual([[ID]]);
    expect(store.getItem(CWD, ID)).toMatchObject({ claimOwner: 'sess-1', claimKind: 'session' });
  });

  it.each(['during the plan tick', 'after a busy plan tick'])('does not finish the resolution after a Take over %s and a return', async (when) => {
    const takeover = await import('../src/server/factory/takeover.js');
    const wt = join(dataDir, 'wt');
    mkdirSync(wt, { recursive: true });
    item();

    let running: Promise<unknown> = Promise.resolve();
    const ac = new AbortController();
    const takeDeps = {
      projectAccount: () => 'personal',
      preflight: () => ({ ok: true }),
      openShell: async ({ name }: { name: string }) => ({ id: 'shell-1', name, type: () => {} }),
      deleteSession: async () => true,
      // As the dispatcher's: abort, then settle once the run has unwound.
      stopUnit: async () => {
        ac.abort();
        await running;
        return true;
      },
      tick: () => {},
      transcriptExists: () => false,
      lastSessionOf: () => null,
      tokensUsed: () => 0,
      features: (_cwd: string, ids: string[]) => ids.map((id) => ({ id, title: `Title ${id}`, spec: null })),
      trackWorktree: () => null,
      headCommit: async () => 'sha',
      commitAll: async () => true,
      writePromptFile: () => join(dataDir, 'prompt.md'),
      claudeSessionOf: () => null,
      sessionName: () => null,
      isSessionRunning: () => false,
      stopSession: async () => {},
      announce: () => {},
      now: () => Date.now(),
    } as unknown as import('../src/server/factory/takeover.js').TakeoverDeps;

    let ticking = () => {};
    const inTick = new Promise<void>((r) => (ticking = r));
    let finishTick = () => {};
    const tickDone = new Promise<void>((r) => (finishTick = r));
    let calls = 0;
    const e = engine(
      // The second shaping, over the session's work, asks something instead.
      { shape: [resolvedReply(), 'not a shaping reply'] },
      {
        prepareWorktree: async () => ({ path: wt, branch: 'factory/x', baseBranch: 'main' }),
        tickPlanLines: async (_cwd, ids) => {
          if (++calls === 1) {
            if (when === 'after a busy plan tick') throw new ProjectBusyError('merging');
            ticking();
            await tickDone;
          }
          return ids.map((id) => ({ id, was: 'pending' as const }));
        },
        untickPlanLines: async (_cwd, lines) => lines.map((l) => l.id),
      }
    );

    const first = runUnit(claimed(), e.deps, { signal: ac.signal });
    running = first;
    if (when === 'during the plan tick') await inTick;
    else expect((await first).kind).toBe('deferred');
    expect(progressOf()?.notes[shape.RESOLVED_NOTE]).toBe(REASON);

    const taking = takeover.takeOver({ projectCwd: CWD, featureId: ID }, takeDeps);
    if (when === 'during the plan tick') {
      for (let i = 0; i < 400 && !ac.signal.aborted; i++) await new Promise((r) => setTimeout(r, 5));
      expect(ac.signal.aborted).toBe(true);
      finishTick();
    }
    await taking;
    expect(progressOf()?.notes[shape.RESOLVED_NOTE]).toBeUndefined();

    await takeover.releaseSessionClaim({ projectCwd: CWD, featureId: ID }, 'returned', takeDeps);
    expect(progressOf()?.notes[shape.RESOLVED_NOTE]).toBeUndefined();

    const end = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(end.kind).toBe('parked');
    expect(e.stages).toEqual(['shape', 'shape']);
    expect(store.getItem(CWD, ID)?.status).toBe('parked');
    expect(intakeStore.getIntake(CWD, ID)?.resolvedAt).toBeNull();
    expect(e.teardowns).toEqual([]);
  });

  it('unticks nothing when the refused close had ticked nothing', async () => {
    item();
    const unticks: string[][] = [];
    const e = engine(
      { shape: [resolvedReply()] },
      {
        tickPlanLines: async () => {
          store.updateItem(CWD, ID, { status: 'cancelled' });
          return [];
        },
        untickPlanLines: async (_cwd, lines) => {
          const ids = lines.map((l) => l.id);
          unticks.push(ids);
          return ids;
        },
      }
    );
    await runUnit(claimed(), e.deps, { signal: signal() });
    expect(unticks).toEqual([]);
  });

  it('leaves the item done when the worktree teardown fails', async () => {
    item();
    const e = engine(
      { shape: [resolvedReply()] },
      {
        removeWorktree: async () => {
          throw new Error('EBUSY');
        },
      }
    );
    const end = await runUnit(claimed(), e.deps, { signal: signal() });
    expect(end.kind).toBe('resolved');
    expect(store.getItem(CWD, ID)?.status).toBe('done');
  });

  it('releases an item blocked on the resolved one', async () => {
    item();
    item('f-res002');
    store.addDependency({ projectCwd: CWD, fromFeature: 'f-res002', toFeature: ID, type: 'blocks' });
    expect(store.readyItems(CWD).map((i) => i.featureId)).not.toContain('f-res002');
    const e = engine({ shape: [resolvedReply()] });
    await runUnit(claimed(), e.deps, { signal: signal() });
    expect(store.readyItems(CWD).map((i) => i.featureId)).toContain('f-res002');
  });

  it('takes the item out of its duplicate group, as a triage Resolve does', async () => {
    item();
    store.createItem({ projectCwd: CWD, featureId: 'f-dup001', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    intakeStore.insertIntake({ projectCwd: CWD, featureId: 'f-dup001', source: 'discovered' });
    intakeStore.setDupGroup(CWD, [ID, 'f-dup001'], 'g1');
    const e = engine({ shape: [resolvedReply()] });
    await runUnit(claimed(), e.deps, { signal: signal() });
    expect(intakeStore.getIntake(CWD, ID)?.dupGroup).toBeNull();
    // Left alone in its group, the other item loses the mark too: a group of one is no group.
    expect(intakeStore.getIntake(CWD, 'f-dup001')?.dupGroup).toBeNull();
  });

  it('emits a resolved event with the reason, for the user and the manager', async () => {
    item();
    const events: unknown[] = [];
    const e = engine({ shape: [resolvedReply()] }, { notify: (ev) => void events.push(ev) });
    await runUnit(claimed(), e.deps, { signal: signal() });
    expect(events).toContainEqual({ kind: 'resolved', projectCwd: CWD, unitId: ID, reason: REASON });
    const recorded = managerEvents.listManagerEvents({ projectCwd: CWD }).filter((m) => m.kind === 'resolved');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ unitId: ID, featureIds: [ID], detail: expect.stringContaining(REASON) });
  });
});
