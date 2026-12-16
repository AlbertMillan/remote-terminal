import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * The shaping pass (project/code-factory.md, f-wlr5dc): a spec and a tier,
 * a blocking question that parks the item and the answer that resumes the
 * session that asked, the dependencies shaping finds, and the runner
 * filing discovered work and requeueing an item that now waits. No claude is
 * ever spawned: runClaude is a fake that answers in turn.
 */

// The real store, with its exports spied on. Not dead setup, though only one test reads the
// spies: "one listItems call and no getItem per intake row" needs them.
vi.mock('../src/server/factory/store.js', { spy: true });

const dataDir = makeTmpDataDir('factory-shape');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'me' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const intakeStore = await import('../src/server/factory/intake-store.js');
const shape = await import('../src/server/factory/shape-step.js');
const { emptyProgress } = await import('../src/server/factory/templates.js');
const { answerItem } = await import('../src/server/factory/factory-routes.js');
const { runUnit } = await import('../src/server/factory/runner.js');
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type StepContext = import('../src/server/factory/steps.js').StepContext;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;
type DiscoveredWork = import('../src/server/factory/triage.js').DiscoveredWork;
type IntakeOrigin = import('../src/server/factory/intake-store.js').IntakeOrigin;

const CWD = 'C:\\projects\\shape';
const ID = 'f-shape1';

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => closeDatabase());

beforeEach(() => {
  getDatabase().exec('DELETE FROM factory_runs; DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items');
});

interface Call {
  prompt: string;
  opts: RunOptions;
}

/** A runClaude answering `replies` in turn (a function reply may throw). */
function claude(replies: (string | (() => string))[]) {
  const calls: Call[] = [];
  let n = 0;
  const run = vi.fn(async (_cwd: string, prompt: string, _globs: string[], opts: RunOptions = {}) => {
    calls.push({ prompt, opts });
    const next = replies.shift();
    const result = typeof next === 'function' ? next() : (next ?? '');
    return { isError: false, result, permissionDenials: 0, sessionId: opts.resumeSessionId ?? `sess-${++n}` };
  });
  return { run: run as unknown as EngineDeps['runClaude'], calls };
}

function item(featureId = ID, requirements: string[] = []) {
  store.createItem({ projectCwd: CWD, featureId, trackName: 'Inbox', workflow: 'item' });
  intakeStore.insertIntake({ projectCwd: CWD, featureId, source: 'intake', requirements });
}

function ctx(run: EngineDeps['runClaude'], featureId = ID, spec: string | null = null): StepContext {
  return {
    unit: { projectCwd: CWD, unitId: featureId, trackName: 'Inbox', isTrack: false, featureIds: [featureId] },
    features: [{ id: featureId, title: `Title ${featureId}`, spec }],
    worktree: { path: `C:\\wt\\${featureId}`, branch: `factory/${featureId}`, baseBranch: 'main' },
    progress: emptyProgress(),
    step: { id: 'shape', handler: 'shape', needs: [] },
    signal: new AbortController().signal,
    deps: {
      runClaude: run,
      stepTimeoutMs: () => 60_000,
      features: (_cwd: string, ids: string[]) => ids.map((id) => ({ id, title: `Title ${id}`, spec: null })),
    } as unknown as EngineDeps,
    agent: vi.fn(),
    commit: vi.fn(),
    saveProgress: vi.fn(),
    recordCheck: vi.fn(),
  };
}

const specReply = (files: string[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    spec: { goal: 'Make it so', acceptance: ['it is so'], files, assumptions: ['blue, not green'] },
    tier: 'haiku',
    ...extra,
  });

const QUESTION = JSON.stringify({ question: 'Per user or per device?', options: ['per user', 'per device'], default: 'per device' });

describe('parseShapeReply', () => {
  it('reads a spec or a question and nothing else', () => {
    expect(shape.parseShapeReply(specReply(['a.ts']))).toMatchObject({ kind: 'spec', tier: 'haiku', spec: { files: ['a.ts'] } });
    expect(shape.parseShapeReply(QUESTION)).toEqual({
      kind: 'question',
      question: { question: 'Per user or per device?', options: ['per user', 'per device'], default: 'per device' },
    });
    for (const bad of [
      'just do it',
      '{"spec": {"goal": "x", "acceptance": []}}',
      '{"question": "x?", "options": ["only one"], "default": "only one"}',
      '{"question": "x?", "options": ["a", "b"], "default": "c"}',
    ]) {
      expect(shape.parseShapeReply(bad), bad).toBeNull();
    }
    // An unknown tier is dropped, not refused.
    expect(shape.parseShapeReply(specReply([], { tier: 'gpt' }))).toMatchObject({ kind: 'spec', tier: null });
  });
});

describe('shapeStep', () => {
  it('writes the spec the later steps read, sets the tier and records its assumptions', async () => {
    item(ID, ['remember per device']);
    const { run, calls } = claude([specReply(['src/a.ts'], { discovered: [{ title: 'Old bug', detail: 'b.ts' }] })]);
    const c = ctx(run);
    const result = await shape.shapeStep(c);

    expect(result).toEqual({ outcome: 'done', discovered: [{ title: 'Old bug', detail: 'b.ts', runId: 'sess-1' }] });
    expect(calls[0].opts).toMatchObject({ allowedTools: ['Read', 'Glob', 'Grep'], model: shape.SHAPE_MODEL });
    expect(calls[0].opts.tag).toMatchObject({ projectCwd: CWD, kind: 'factory', stage: 'shape' });
    expect(calls[0].prompt).toContain('- remember per device');
    const rec = intakeStore.getIntake(CWD, ID);
    expect(rec).toMatchObject({ files: ['src/a.ts'], assumptions: ['blue, not green'] });
    expect(rec?.specPath).toBe(shape.specPathFor(CWD, ID));
    const md = readFileSync(rec?.specPath as string, 'utf-8');
    expect(md).toContain('## Acceptance criteria\n\n- it is so');
    expect(md).toContain('## Requirements (from the request)\n\n- remember per device');
    expect(store.getItem(CWD, ID)?.modelTier).toBe('haiku');
    expect(c.progress.notes.shape).toBe('- blue, not green');
  });

  it("keeps the tier the sender chose", async () => {
    item();
    store.updateItem(CWD, ID, { modelTier: 'opus' });
    await shape.shapeStep(ctx(claude([specReply([])]).run));
    expect(store.getItem(CWD, ID)?.modelTier).toBe('opus');
  });

  it('runs nothing for an item already shaped or a line that links a spec', async () => {
    item();
    const first = claude([specReply(['a.ts'])]);
    await shape.shapeStep(ctx(first.run));
    const again = claude([]);
    expect(await shape.shapeStep(ctx(again.run))).toEqual({ outcome: 'done', discovered: [] });
    store.createItem({ projectCwd: CWD, featureId: 'f-planned', trackName: 'Inbox', workflow: 'item' });
    expect(await shape.shapeStep(ctx(again.run, 'f-planned', 'project/planned.md'))).toEqual({ outcome: 'done' });
    expect(again.calls).toEqual([]);
  });

  it('parks on a blocking question; the answer resumes the session that asked', async () => {
    item();
    const { run, calls } = claude([QUESTION, specReply(['a.ts'])]);
    const asking = ctx(run);
    const parked = await shape.shapeStep(asking);
    // Where the Factory overlay reads it.
    expect(JSON.parse(asking.progress.notes[shape.QUESTIONS_NOTE])).toEqual([
      { question: 'Per user or per device?', options: ['per user', 'per device'], default: 'per device' },
    ]);
    expect(parked).toEqual({ park: 'shape: question: Per user or per device?\nOptions: per user | per device\nDefault: per device' });
    expect(intakeStore.getIntake(CWD, ID)).toMatchObject({ question: { default: 'per device' }, shapeSessionId: 'sess-1', answer: null });

    // The runner parks the item; the answer puts it back in the queue.
    store.updateItem(CWD, ID, { status: 'parked', step: 'shape' });
    expect(answerItem({ cwd: CWD }, ID, '  per user ')).toEqual({ featureId: ID, queued: true });
    expect(store.getItem(CWD, ID)?.status).toBe('open');

    const done = await shape.shapeStep(ctx(run));
    expect(done).toMatchObject({ outcome: 'done' });
    expect(calls[1].opts.resumeSessionId).toBe('sess-1');
    expect(calls[1].prompt).toContain('Answer: per user');
    const rec = intakeStore.getIntake(CWD, ID);
    expect(rec?.question).toBeNull();
    expect(readFileSync(rec?.specPath as string, 'utf-8')).toContain('- Per user or per device? → per user');
  });

  it('asks afresh, with the answer, when the asking session cannot be resumed', async () => {
    item();
    const { run, calls } = claude([
      QUESTION,
      () => {
        throw new Error('No conversation found');
      },
      specReply([]),
    ]);
    await shape.shapeStep(ctx(run));
    store.updateItem(CWD, ID, { status: 'parked', step: 'shape' });
    answerItem({ cwd: CWD }, ID, 'per user');
    expect(await shape.shapeStep(ctx(run))).toMatchObject({ outcome: 'done' });
    expect(calls[2].opts.resumeSessionId).toBeUndefined();
    expect(calls[2].prompt).toContain('The user answered: per user');
  });

  it('refuses an answer for an item not waiting on a question', () => {
    item();
    expect(() => answerItem({ cwd: CWD }, ID, 'x')).toThrow(/not waiting on a question/);
    expect(() => answerItem({ cwd: CWD }, ID, '  ')).toThrow(/answer is required/);
    expect(() => answerItem({ cwd: CWD }, 'f-nothere', 'x')).toThrow(/not a factory item/);
  });

  it('parks when the reply is neither a spec nor a question', async () => {
    item();
    const result = await shape.shapeStep(ctx(claude(['I think it is fine']).run));
    expect(result).toMatchObject({ park: expect.stringMatching(/^shape: the shaping run gave no valid spec/) });
  });
});

describe('dependencies between items', () => {
  const depends = (...entries: { id: string; dependsOn: boolean; why: string }[]) =>
    JSON.stringify({ spec: { goal: 'Make it so', acceptance: ['it is so'], files: ['src/app.ts'], depends: entries } });
  const blocksOf = (id: string) => store.listDependencies(CWD, id).filter((d) => d.fromFeature === id && d.type === 'blocks');
  const ready = () => store.readyItems(CWD).map((i) => i.featureId);

  it('reads the verdicts, a missing field as none, and drops malformed entries', () => {
    expect(shape.parseShapeReply(specReply([]))).toMatchObject({ spec: { depends: [] } });
    const reply = shape.parseShapeReply(
      JSON.stringify({
        spec: {
          goal: 'g',
          acceptance: ['a'],
          depends: [{ id: ' f-a1 ', dependsOn: true, why: 'uses its\nroute' }, { id: 'f-a2', dependsOn: 'yes', why: 'x' }, { dependsOn: true, why: 'x' }, { id: 'f-a3', dependsOn: false }, null, 'f-a4'],
        },
      })
    );
    expect(reply).toMatchObject({ spec: { depends: [{ id: 'f-a1', dependsOn: true, why: 'uses its route' }] } });
    expect(shape.parseShapeReply('{"spec": {"goal": "g", "acceptance": ["a"], "depends": "f-a1"}}')).toMatchObject({ spec: { depends: [] } });
  });

  it('lists the other open loose items in the prompt, with files and spec once shaped', async () => {
    item('f-first1');
    await shape.shapeStep(ctx(claude([specReply(['src/App.ts', 'README.md'])]).run, 'f-first1'));
    item('f-raw001');
    item('f-done01');
    store.updateItem(CWD, 'f-done01', { status: 'done' });
    store.createItem({ projectCwd: CWD, featureId: 'f-triage', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    store.createItem({ projectCwd: CWD, featureId: 'f-track1', trackName: 'Big', workflow: 'track' });

    item(ID);
    const { run, calls } = claude([specReply([])]);
    await shape.shapeStep(ctx(run));
    const { prompt, opts } = calls[0];
    expect(prompt).toContain(`- f-first1: Title f-first1\n  expected files: src/App.ts, README.md\n  spec: ${shape.specPathFor(CWD, 'f-first1')}`);
    expect(prompt).toContain('- f-raw001: Title f-raw001');
    expect(prompt).toContain('"dependsOn": false');
    for (const absent of [ID, 'f-done01', 'f-triage', 'f-track1']) expect(prompt, absent).not.toContain(`- ${absent}:`);
    expect(opts.addDirs).toEqual([join(shape.specPathFor(CWD, 'f-first1'), '..', '..')]);
  });

  it('opens no spec folder when only closed, triage or track items, or the item itself, have a spec', async () => {
    for (const id of ['f-done01', 'f-triage', 'f-track1', ID]) {
      item(id);
      intakeStore.updateIntake(CWD, id, { specPath: shape.specPathFor(CWD, id) });
    }
    store.updateItem(CWD, 'f-done01', { status: 'done' });
    store.updateItem(CWD, 'f-triage', { status: 'triage' });
    store.updateItem(CWD, 'f-track1', { workflow: 'track' });
    item('f-raw001');
    const { run, calls } = claude([QUESTION]);
    await shape.shapeStep(ctx(run));
    expect(calls[0].opts.addDirs).toEqual([]);
  });

  it('works out the open items with one listItems call and no getItem per intake row', async () => {
    item();
    for (let i = 0; i < 5; i++) {
      item(`f-old00${i}`);
      store.updateItem(CWD, `f-old00${i}`, { status: 'done' });
      intakeStore.updateIntake(CWD, `f-old00${i}`, { specPath: shape.specPathFor(CWD, `f-old00${i}`) });
    }
    item('f-first1');
    intakeStore.updateIntake(CWD, 'f-first1', { specPath: shape.specPathFor(CWD, 'f-first1') });
    const { run, calls } = claude([QUESTION]);
    // Only what the step itself calls: the setup above used the store too.
    vi.mocked(store.getItem).mockClear();
    vi.mocked(store.listItems).mockClear();
    await shape.shapeStep(ctx(run));
    // listItems first: it shows the spies see shape-step's calls, so the `not` can fail.
    expect(store.listItems).toHaveBeenCalledExactlyOnceWith({ projectCwd: CWD });
    expect(store.getItem).not.toHaveBeenCalled();
    expect(calls[0].opts.addDirs).toEqual([join(shape.specPathFor(CWD, 'f-first1'), '..', '..')]);
  });

  it('lists them in the prompt that resumes after an answered question too', async () => {
    item('f-raw001');
    item();
    const { run, calls } = claude([QUESTION, specReply([])]);
    await shape.shapeStep(ctx(run));
    store.updateItem(CWD, ID, { status: 'parked', step: 'shape' });
    answerItem({ cwd: CWD }, ID, 'per user');
    await shape.shapeStep(ctx(run));
    expect(calls[1].opts.resumeSessionId).toBe('sess-1');
    expect(calls[1].prompt).toContain('- f-raw001: Title f-raw001');
  });

  it('lets two items that share a file both start', async () => {
    item('f-first1');
    item(ID);
    expect(await shape.shapeStep(ctx(claude([specReply(['src/app.ts'])]).run, 'f-first1'))).toEqual({ outcome: 'done', discovered: [] });
    const shared = depends({ id: 'f-first1', dependsOn: false, why: 'both edit the router' });
    expect(await shape.shapeStep(ctx(claude([shared]).run))).toEqual({ outcome: 'done', discovered: [] });
    expect(store.listDependencies(CWD).filter((d) => d.type === 'blocks')).toEqual([]);
    expect(ready()).toEqual(expect.arrayContaining(['f-first1', ID]));
    const md = readFileSync(intakeStore.getIntake(CWD, ID)?.specPath as string, 'utf-8');
    expect(md).toContain('## Other open items\n\n- f-first1: only shares files (both edit the router)');
  });

  it('makes an item wait for an open item whose changes it depends on', async () => {
    item('f-first1');
    item(ID);
    const reply = depends({ id: 'f-first1', dependsOn: true, why: 'calls the route it adds' });
    expect(await shape.shapeStep(ctx(claude([reply]).run))).toEqual({
      outcome: 'done',
      discovered: [],
      requeue: 'waits for f-first1 (calls the route it adds): it depends on their changes',
    });
    expect(blocksOf(ID)).toMatchObject([{ toFeature: 'f-first1', inferred: true }]);
    expect(ready()).not.toContain(ID);
    expect(readFileSync(shape.specPathFor(CWD, ID), 'utf-8')).toContain('- f-first1: depends on its changes (calls the route it adds)');

    store.updateItem(CWD, 'f-first1', { status: 'done' });
    expect(ready()).toContain(ID);
  });

  it('still waits on re-entry after being cut short, until the blocker is done', async () => {
    item('f-first1');
    item(ID);
    await shape.shapeStep(ctx(claude([depends({ id: 'f-first1', dependsOn: true, why: 'x' })]).run));
    const again = claude([]);
    expect(await shape.shapeStep(ctx(again.run))).toEqual({ outcome: 'done', discovered: [], requeue: 'waits for f-first1' });
    store.updateItem(CWD, 'f-first1', { status: 'done' });
    expect(await shape.shapeStep(ctx(again.run))).toEqual({ outcome: 'done', discovered: [] });
    expect(again.calls).toEqual([]);
  });

  it("names every open inferred blocker on re-entry, intake's order edges too, without claiming a cause", async () => {
    item('f-first1');
    item('f-order1');
    item(ID);
    await shape.shapeStep(ctx(claude([depends({ id: 'f-first1', dependsOn: true, why: 'x' })]).run));
    // As intake records a request's stated order.
    store.addDependency({ projectCwd: CWD, fromFeature: ID, toFeature: 'f-order1', type: 'blocks', inferred: true });
    const result = await shape.shapeStep(ctx(claude([]).run));
    expect(result).toEqual({ outcome: 'done', discovered: [], requeue: expect.stringMatching(/^waits for f-(first1; f-order1|order1; f-first1)$/) });
  });

  it('adds nothing for an unknown id, itself, a closed, triage or track item, or a cycle', async () => {
    item(ID);
    item('f-done01');
    store.updateItem(CWD, 'f-done01', { status: 'done' });
    store.createItem({ projectCwd: CWD, featureId: 'f-triage', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    store.createItem({ projectCwd: CWD, featureId: 'f-track1', trackName: 'Big', workflow: 'track' });
    item('f-cycle1');
    store.addDependency({ projectCwd: CWD, fromFeature: 'f-cycle1', toFeature: ID, type: 'blocks' });
    const ids = ['f-nothere', ID, 'f-done01', 'f-triage', 'f-track1', 'f-cycle1'];
    const reply = depends(...ids.map((id) => ({ id, dependsOn: true, why: 'x' })));
    expect(await shape.shapeStep(ctx(claude([reply]).run))).toEqual({ outcome: 'done', discovered: [] });
    expect(blocksOf(ID)).toEqual([]);
  });

  it('leaves a declared edge declared', async () => {
    item('f-first1');
    item(ID);
    store.addDependency({ projectCwd: CWD, fromFeature: ID, toFeature: 'f-first1', type: 'blocks' });
    // The upsert doesn't throw, so the verdict counts as a blocker: the item is requeued.
    expect(await shape.shapeStep(ctx(claude([depends({ id: 'f-first1', dependsOn: true, why: 'x' })]).run))).toEqual({
      outcome: 'done',
      discovered: [],
      requeue: 'waits for f-first1 (x): it depends on their changes',
    });
    expect(blocksOf(ID)).toMatchObject([{ toFeature: 'f-first1', inferred: false }]);
  });
});

describe('the runner around shaping', () => {
  function engine(replies: Record<string, string[]>) {
    const filed: { from: string; work: DiscoveredWork[]; origin?: Partial<IntakeOrigin> }[] = [];
    const stages: string[] = [];
    const deps = {
      runClaude: (async (_cwd: string, _prompt: string, _globs: string[], o: RunOptions = {}) => {
        const stage = o.tag?.stage ?? '?';
        stages.push(`${stage}:${o.model ?? '-'}`);
        const result = replies[stage]?.shift() ?? (stage === 'self-review' ? '{"verdict": "pass", "findings": []}' : `${stage} done`);
        return { isError: false, result, permissionDenials: 0, sessionId: 'sess-x' };
      }) as unknown as EngineDeps['runClaude'],
      prepareWorktree: async (unit: { unitId: string }) => ({ path: `C:\\wt\\${unit.unitId}`, branch: `factory/${unit.unitId}`, baseBranch: 'main' }),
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
      mergeSink: () => ({ enqueue: () => {} }),
      fileDiscovered: async (_cwd: string, from: string, work: DiscoveredWork[], origin?: Partial<IntakeOrigin>) => {
        filed.push({ from, work, origin });
        return work.map((_, i) => `f-new00${i}`);
      },
      notify: () => {},
      stepTimeoutMs: () => 60_000,
      now: () => Date.now(),
    } satisfies EngineDeps;
    return { deps, filed, stages };
  }

  const claimed = (featureId: string) => {
    expect(store.claimItem(CWD, featureId, { owner: 'run:t', kind: 'run' }).ok).toBe(true);
    return {
      ref: { projectCwd: CWD, unitId: featureId, trackName: 'Inbox', isTrack: false, featureIds: [featureId] },
      workflow: 'item',
      owner: 'run:t',
      modelTier: null,
    };
  };

  it("files discovered work from shaping's reply and from an agent's fenced block, and uses shaping's tier", async () => {
    item();
    const e = engine({
      shape: [specReply(['a.ts'], { discovered: [{ title: 'From shaping' }] })],
      implement: ['Done.\n```discovered\n[{"title": "From implement", "detail": "x.ts"}]\n```'],
    });
    const end = await runUnit(claimed(ID), e.deps, { signal: new AbortController().signal });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review/) });
    expect(e.filed).toEqual([
      // Each filing names its unit and step, each entry the run that listed it.
      { from: ID, work: [{ title: 'From shaping', detail: null, runId: 'sess-x' }], origin: { unitId: ID, stage: 'shape' } },
      { from: ID, work: [{ title: 'From implement', detail: 'x.ts', runId: 'sess-x' }], origin: { unitId: ID, stage: 'implement' } },
    ]);
    // Shaping runs on its own model; the work after it on the tier it chose.
    expect(e.stages.slice(0, 2)).toEqual([`shape:${shape.SHAPE_MODEL}`, 'implement:haiku']);
  });

  it('gives an item that now waits back to the queue, shaping recorded', async () => {
    item('f-first1');
    item();
    const e = engine({
      shape: [JSON.stringify({ spec: { goal: 'g', acceptance: ['a'], depends: [{ id: 'f-first1', dependsOn: true, why: 'uses its table' }] } })],
    });
    const end = await runUnit(claimed(ID), e.deps, { signal: new AbortController().signal });
    expect(end).toEqual({ kind: 'deferred', reason: expect.stringContaining('waits for f-first1') });
    expect(store.getItem(CWD, ID)).toMatchObject({ status: 'open', claimOwner: null, step: 'shape' });
    const state = getDatabase().prepare('SELECT progress FROM factory_runs WHERE unit_id = ?').get(ID) as { progress: string };
    expect(JSON.parse(state.progress).outcomes).toEqual({ shape: 'done' });
  });
});
