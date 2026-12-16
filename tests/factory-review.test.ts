import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * The reviewer agent (project/code-factory.md, f-o5veqv): verdict parsing,
 * the escalation rules, the three modes, the changes → fix → re-review loop
 * and its cap, review per track or per feature, and Settings → Factory.
 * runClaude and git are fakes: no claude is ever spawned.
 */

const dataDir = makeTmpDataDir('factory-review');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig, getConfig, setFactoryReviewConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const { runUnit } = await import('../src/server/factory/runner.js');
const runState = await import('../src/server/factory/run-state.js');
const { releaseParked } = await import('../src/server/factory/dispatcher.js');
const review =await import('../src/server/factory/review-step.js');
const { openParkOf } = await import('../src/server/factory/parks.js');
const checks = await import('../src/server/factory/check-results.js');
const settingsMod = await import('../src/server/factory/review-settings.js');
const limitsMod = await import('../src/server/factory/limits.js');
const seatsMod = await import('../src/server/factory/seats.js');
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type MergeEntry = import('../src/server/factory/merge-sink.js').MergeEntry;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;
type ReviewFacts = import('../src/server/factory/review-step.js').ReviewFacts;
type ReviewVerdict = import('../src/server/factory/review-step.js').ReviewVerdict;
type DiscoveredWork = import('../src/server/factory/triage.js').DiscoveredWork;
type IntakeOrigin = import('../src/server/factory/intake-store.js').IntakeOrigin;
const { MAX_DISCOVERED_PER_STEP } = await import('../src/server/factory/triage.js');
const { passingReport } = await import('./helpers/build-report.js');
const { registerStepHandler, stepHandler } = await import('../src/server/factory/steps.js');
const { templateFor } = await import('../src/server/factory/templates.js');
// Loaded here, not in the test that first uses it: a cold transform can outlast a test's
// timeout, and the timed-out test keeps running into the tests after it.
const { releaseUnit } = await import('../src/server/factory/unit-commands.js');

const ALPHA = 'C:\\projects\\alpha';
const T0 = Date.parse('2026-11-26T10:00:00.000Z');

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => closeDatabase());

/** What the fake git probe reports for the unit's diff. */
const git = {
  files: [] as { path: string; lines: number }[],
  pkgBefore: null as string | null,
  pkgAfter: null as string | null,
};

beforeEach(() => {
  getDatabase().exec('DELETE FROM factory_runs; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_check_results; DELETE FROM factory_build_reports');
  writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
  loadConfig();
  git.files = [{ path: 'src/a.ts', lines: 10 }];
  git.pkgBefore = null;
  git.pkgAfter = null;
  review.setReviewProbe({
    changedFiles: async () => git.files,
    fileAt: async (_wt, _from, side) => (side === 'base' ? git.pkgBefore : git.pkgAfter),
  });
});

const NO_FACTS = { sensitivePaths: false, newDependencies: [], assumptions: [] };
const approve = (extra: Partial<ReviewVerdict> = {}) => JSON.stringify({ verdict: 'approve', findings: [], escalation: NO_FACTS, ...extra });
/** A different problem per review round: the loop check sees progress, not a stuck unit. */
const ROUNDS = [
  'missing null check',
  'off by one in the loop',
  'leaks the file handle',
  'races the cache write',
  'drops the error message',
  'ignores the timeout setting',
];
const changes = (issue = 'missing null check') =>
  JSON.stringify({ verdict: 'changes', findings: [{ file: 'src/a.ts', line: 3, issue }], escalation: NO_FACTS });

interface Run {
  prompt: string;
  globs: string[];
  opts: RunOptions;
}

function fake(opts: { review?: (n: number) => string; summary?: string } = {}) {
  const runs: Run[] = [];
  const enqueued: MergeEntry[] = [];
  const commits: string[] = [];
  let sessions = 0;
  const deps: EngineDeps = {
    runClaude: vi.fn(async (_cwd: string, prompt: string, globs: string[], o: RunOptions = {}) => {
      runs.push({ prompt, globs, opts: o });
      const step = o.tag?.stage ?? '?';
      const n = runs.filter((r) => r.opts.tag?.stage === step).length;
      const result =
        step === 'review'
          ? (opts.review?.(n) ?? approve())
          : step === 'self-review'
            ? '{"verdict": "pass", "findings": []}'
            : step === 'summary'
              ? (opts.summary ?? '## What changed\nstuff\n## Assumptions\nNone.')
              : `${step} done${passingReport(prompt)}`;
      return { isError: false, result, permissionDenials: 0, sessionId: o.resumeSessionId ?? `sess-${++sessions}` };
    }) as unknown as EngineDeps['runClaude'],
    prepareWorktree: async (unit) => ({ path: `C:\\wt\\${unit.unitId}`, branch: `factory/${unit.unitId}`, baseBranch: 'main' }),
    dirtyFiles: async () => [],
    commit: async (_path, message) => {
      commits.push(message);
      return true;
    },
    headCommit: async () => `sha${commits.length}`,
    features: (_cwd, ids) => ids.map((id) => ({ id, title: `Title ${id}`, spec: `project/${id}.md` })),
    verifyCommands: () => ['npm test'],
    runCommand: async () => ({ ok: true, output: '' }),
    tickFeature: async () => {},
    tokensUsed: () => 0,
    lastSessionOf: () => null,
    writeSummary: (_cwd, unitId, markdown) => {
      const path = join(dataDir, `summary-${unitId.replace(/[^a-z0-9-]/gi, '-')}.md`);
      writeFileSync(path, markdown);
      return path;
    },
    planUsage: () => null,
    mergeSink: () => ({ enqueue: (e) => enqueued.push(e) }),
    notify: () => {},
    stepTimeoutMs: () => 60_000,
    now: () => T0,
  };
  return { deps, runs, enqueued, commits, reviews: () => runs.filter((r) => r.opts.tag?.stage === 'review') };
}

const OWNER = { owner: 'run:test', kind: 'run' as const };
const signal = () => new AbortController().signal;

function looseUnit(featureId = 'f-aaa111') {
  store.createItem({ projectCwd: ALPHA, featureId, trackName: 'Inbox', workflow: 'item' }, T0);
  expect(store.claimItem(ALPHA, featureId, OWNER, T0).ok).toBe(true);
  return {
    ref: { projectCwd: ALPHA, unitId: featureId, trackName: 'Inbox', isTrack: false, featureIds: [featureId] },
    workflow: 'item',
    owner: OWNER.owner,
    modelTier: null,
  };
}

function trackUnit(ids: string[], override?: 'track' | 'feature') {
  for (const id of ids) {
    store.createItem({ projectCwd: ALPHA, featureId: id, trackName: 'Factory', workflow: 'track', reviewGranularity: override }, T0);
    expect(store.claimItem(ALPHA, id, OWNER, T0).ok).toBe(true);
  }
  return {
    ref: { projectCwd: ALPHA, unitId: 'track:Factory', trackName: 'Factory', isTrack: true, featureIds: ids },
    workflow: 'track',
    owner: OWNER.owner,
    modelTier: null,
  };
}

const parkReason = (unitId = 'f-aaa111') => runState.getRunState(ALPHA, unitId)?.parkReason ?? '';

// ---------------------------------------------------------------------------

describe('verdict parsing', () => {
  it('reads a verdict that is the whole reply, or its closing ```json block', () => {
    expect(review.parseReviewVerdict(approve())).toEqual({ verdict: 'approve', findings: [], escalation: NO_FACTS });
    const fenced = `I read the diff.\n\n\`\`\`json\n${changes()}\n\`\`\``;
    expect(review.parseReviewVerdict(fenced)).toMatchObject({
      verdict: 'changes',
      findings: [{ file: 'src/a.ts', line: 3, issue: 'missing null check' }],
    });
    const noLine = JSON.stringify({ verdict: 'changes', findings: [{ file: 'a', line: null, issue: 'x' }], escalation: NO_FACTS });
    expect(review.parseReviewVerdict(noLine)?.findings[0].line).toBeNull();
  });

  it.each([
    ['plain prose', `I read the diff and ran the tests.\n\n${approve()}`],
    ['prose on the same line', `Verdict: ${approve()}`],
    ['braces and a quote in the prose', `The "if (x) {" branch and {y} are fine.\n${approve()}`],
    ['an earlier JSON object', `The shape is {"verdict": "changes"}.\n${approve()}`],
    ['a fenced sample before it', `\`\`\`json\n{"verdict": "changes"}\n\`\`\`\nMine:\n${approve()}`],
  ])('reads a bare verdict that ends the reply after %s', (_label, text) => {
    expect(review.parseReviewVerdict(text)).toEqual({ verdict: 'approve', findings: [], escalation: NO_FACTS });
  });

  it('matches the closing object past braces and escaped quotes in its strings', () => {
    const findings = [{ file: 'a.ts', line: 2, issue: 'the "}" closes early, and { is never matched \\' }];
    const json = JSON.stringify({ verdict: 'changes', findings, escalation: NO_FACTS }, null, 2);
    expect(review.parseReviewVerdict(`One problem.\n${json}`)).toMatchObject({ verdict: 'changes', findings });
  });

  it('reads severity and title, and an older reply without them as important, titled from the issue', () => {
    const withBoth = JSON.stringify({
      verdict: 'changes',
      findings: [{ severity: 'critical', title: 'SQL injection', file: 'src/q.ts', line: 9, issue: 'Interpolates the name. Bind it.' }],
      escalation: NO_FACTS,
    });
    expect(review.parseReviewVerdict(withBoth)?.findings[0]).toMatchObject({ severity: 'critical', title: 'SQL injection' });
    const old = JSON.stringify({ verdict: 'changes', findings: [{ file: 'a', line: 1, issue: 'No test. Add one.' }], escalation: NO_FACTS });
    expect(review.parseReviewVerdict(old)?.findings[0]).toMatchObject({ severity: 'important', title: 'No test.' });
    const odd = JSON.stringify({ verdict: 'changes', findings: [{ severity: 'blocker', file: 'a', line: 1, issue: 'x' }], escalation: NO_FACTS });
    expect(review.parseReviewVerdict(odd)?.findings[0].severity).toBe('important');
  });

  it.each([
    ['garbage', 'lgtm, ship it'],
    ['empty', ''],
    ['truncated JSON', approve().slice(0, 20)],
    ['an unknown verdict', JSON.stringify({ verdict: 'pass', findings: [], escalation: NO_FACTS })],
    ['changes with no findings', JSON.stringify({ verdict: 'changes', findings: [], escalation: NO_FACTS })],
    ['a finding without an issue', JSON.stringify({ verdict: 'changes', findings: [{ file: 'a', line: 1 }], escalation: NO_FACTS })],
    ['a fractional line', JSON.stringify({ verdict: 'changes', findings: [{ file: 'a', line: 1.5, issue: 'x' }], escalation: NO_FACTS })],
    ['no escalation facts', JSON.stringify({ verdict: 'approve', findings: [] })],
    ['mistyped escalation facts', JSON.stringify({ verdict: 'approve', findings: [], escalation: { ...NO_FACTS, sensitivePaths: 'no' } })],
    ['prose after the JSON', `${approve()}\nThanks!`],
    ['prose, JSON, then more prose', `I read the diff.\n${approve()}\nBut really I have concerns.`],
    ['prose, JSON, then prose ending in a brace', `I read the diff.\n${approve()}\nExcept for {this}`],
    ['the JSON nested in a closing object', `Example:\n{"sample": ${approve()}}`],
    ['prose claiming approval', 'Everything checks out. verdict: approve {}'],
    ['a sample block mid-reply', `\`\`\`json\n${approve()}\n\`\`\`\nBut really I have concerns.`],
  ])('counts %s as no verdict', (_label, text) => {
    expect(review.parseReviewVerdict(text)).toBeNull();
  });
});

describe('a shaped spec binds the build and the review (f-rdgw67)', () => {
  const ID = 'f-aaa111';
  const DECISION = 'Store the setting per user, not per device';

  async function run(assumptions: string[]) {
    const { insertIntake, updateIntake } = await import('../src/server/factory/intake-store.js');
    const { specMarkdown, specPathFor } = await import('../src/server/factory/shape-step.js');
    getDatabase().exec('DELETE FROM factory_intake');
    const path = specPathFor(ALPHA, ID);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, specMarkdown(ID, 'Setting', null, { goal: 'Add it.', acceptance: ['The toggle persists'], files: [], assumptions, depends: [] }, null));
    const unit = looseUnit(ID);
    insertIntake({ projectCwd: ALPHA, featureId: ID, source: 'intake' });
    updateIntake(ALPHA, ID, { specPath: path, files: [] });
    const f = fake();
    f.deps.features = (_cwd, ids) => ids.map((id) => ({ id, title: 'Setting', spec: path }));
    await runUnit(unit, f.deps, { signal: signal() });
    return f;
  }

  it('briefs implement from the shaped spec outside the worktree, decisions as criteria', async () => {
    const f = await run([DECISION]);
    const brief = f.runs.find((r) => r.opts.tag?.stage === 'implement')?.prompt ?? '';
    expect(brief).toContain('- C1: The toggle persists');
    expect(brief).toContain(`- C2: Design decision: ${DECISION}`);
  });

  it("shows the reviewer the spec's decisions and the departure rule", async () => {
    const f = await run([DECISION]);
    const prompt = f.reviews()[0].prompt;
    expect(prompt).toContain(`${ID}:\n- ${DECISION}`);
    expect(prompt).toContain('contradicts a shaped design decision');
    expect(prompt).toContain('different reading of\nthe brief than the spec does, is verdict "changes" with a critical or important finding');
    expect(prompt).toContain('Never "approve" it with a nice or minor note');
  });

  it('adds no decisions section for a spec with none', async () => {
    const f = await run([]);
    expect(f.reviews()[0].prompt).not.toContain('Design decisions of the approved specs');
  });

  it("reads no absolute path but the item's own shaped spec under the factory folder", async () => {
    const { readFeatureSpec } = await import('../src/server/factory/build-report.js');
    const { insertIntake, updateIntake } = await import('../src/server/factory/intake-store.js');
    const { specPathFor } = await import('../src/server/factory/shape-step.js');
    getDatabase().exec('DELETE FROM factory_intake');
    const own = specPathFor(ALPHA, ID);
    const other = specPathFor(ALPHA, 'f-bbb222');
    const outside = join(dataDir, 'outside.md');
    for (const p of [own, other, outside]) {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, 'text');
    }
    const read = (spec: string) => readFeatureSpec(ALPHA, 'C:\\wt\\x', { id: ID, title: 't', spec });
    expect(read(own)).toBeNull();
    looseUnit(ID);
    insertIntake({ projectCwd: ALPHA, featureId: ID, source: 'intake' });
    updateIntake(ALPHA, ID, { specPath: own });
    expect(read(own)).toBe('text');
    expect(read(other)).toBeNull();
    expect(read(outside)).toBeNull();
    // Even the recorded path is refused outside <dataDir>/factory/.
    updateIntake(ALPHA, ID, { specPath: outside });
    expect(read(outside)).toBeNull();
  });
});

describe('escalation rules', () => {
  const settings = settingsMod.DEFAULT_REVIEW_SETTINGS;
  const verdict = review.parseReviewVerdict(approve())!;
  const facts = (over: Partial<ReviewFacts> = {}): ReviewFacts => ({
    sensitiveFiles: [],
    changedLines: 10,
    addedDependencies: [],
    fixLoops: 0,
    ...over,
  });
  const all = { ...settings, rules: { ...settings.rules, newDependency: true } };

  it('a clean unit matches none', () => {
    expect(review.escalationReasons(all, facts(), verdict)).toEqual([]);
  });

  it.each([
    ['sensitivePaths', facts({ sensitiveFiles: ['src/server/auth/access-gate.ts'] }), /auth, the access gate/],
    ['largeDiff', facts({ changedLines: 601 }), /601 changed lines \(over 600/],
    ['fixLoops', facts({ fixLoops: 2 }), /2 fix loops/],
    ['newDependency', facts({ addedDependencies: ['left-pad'] }), /adds a dependency \(left-pad\)/],
  ] as const)('%s matches, and is silent when switched off', (rule, f, reason) => {
    expect(review.escalationReasons(all, f, verdict)).toEqual([expect.stringMatching(reason)]);
    const off = { ...all, rules: { ...all.rules, [rule]: false } };
    expect(review.escalationReasons(off, f, verdict)).toEqual([]);
  });

  it("assumptions matches on the reviewer's material ones, and is silent when switched off", () => {
    const seen = review.parseReviewVerdict(approve({ escalation: { ...NO_FACTS, assumptions: ['used UTC'] } }))!;
    expect(review.escalationReasons(all, facts(), seen)).toEqual(['it made material assumptions instead of asking: used UTC']);
    const off = { ...all, rules: { ...all.rules, assumptions: false } };
    expect(review.escalationReasons(off, facts(), seen)).toEqual([]);
  });

  it.each([
    [['']],
    [['None.']],
    [['(none)']],
    [['n/a', '  ']],
    [['No material assumptions.']],
    [['Nothing']],
    [['None made']],
    [['None were made']],
    [['No assumptions made']],
    [['No assumptions were made']],
    [['None material']],
    [['None material assumptions']],
    [['none material.']],
    [['nothing.']],
    [['NO ASSUMPTIONS WERE MADE']],
  ])('%j is no material assumption', (assumptions) => {
    const seen = review.parseReviewVerdict(approve({ escalation: { ...NO_FACTS, assumptions } }))!;
    expect(review.escalationReasons(all, facts(), seen)).toEqual([]);
  });

  it.each([
    ['None of the old sessions need migrating'],
    ['Nothing is migrated for old sessions'],
    ['No assumptions about the migration were made'],
    ['None material to the migration'],
  ])('keeps an assumption that only starts with a none phrase: %s', (entry) => {
    const seen = review.parseReviewVerdict(approve({ escalation: { ...NO_FACTS, assumptions: [entry] } }))!;
    expect(review.materialAssumptions(seen)).toEqual([entry]);
  });

  it('the diff rule takes its threshold from the settings', () => {
    expect(review.escalationReasons({ ...all, largeDiffLines: 1000 }, facts({ changedLines: 900 }), verdict)).toEqual([]);
  });

  it("adds the reviewer's own facts to what git shows", () => {
    const seen = review.parseReviewVerdict(
      approve({ escalation: { sensitivePaths: true, newDependencies: ['zod'], assumptions: ['kept v1 API'] } })
    )!;
    expect(review.escalationReasons(all, facts(), seen)).toHaveLength(3);
  });

  it('only new dependencies are off by default', () => {
    expect(settings.rules).toEqual({ sensitivePaths: true, largeDiff: true, fixLoops: true, assumptions: true, newDependency: false });
  });

  it('knows sensitive paths, what counts toward the diff and added dependencies', () => {
    for (const p of ['src/server/auth/tailscale.ts', 'src/server/auth/access-gate.ts', 'src/server/accounts.ts', 'src/server/db/schema.ts', 'db/migrations/001.sql']) {
      expect(review.isSensitivePath(p)).toBe(true);
    }
    for (const p of ['src/server/factory/runner.ts', 'src/client/author.ts', 'docs/accountsy-notes/x.md']) {
      expect(review.isSensitivePath(p)).toBe(false);
    }
    for (const p of ['tests/a.test.ts', 'src/a.spec.ts', 'package-lock.json', 'sub/yarn.lock', 'dist/app.js', 'x.min.js', 'tests/fixtures/protocol/messages.json']) {
      expect(review.countsTowardDiff(p)).toBe(false);
    }
    expect(review.countsTowardDiff('src/server/factory/review-step.ts')).toBe(true);

    expect(review.addedDependencies('{"dependencies":{"a":"1"}}', '{"dependencies":{"a":"2"},"devDependencies":{"b":"1"}}')).toEqual(['b']);
    expect(review.addedDependencies(null, '{"dependencies":{"a":"1"}}')).toEqual(['a']);
    expect(review.addedDependencies('{"dependencies":{"a":"1"}}', '{}')).toEqual([]);
  });
});

describe('the review step, by mode', () => {
  it('runs the reviewer read-only on Opus at high effort, tagged, with the /code-review criteria and the spec', async () => {
    const f = fake();
    const end = await runUnit(looseUnit(), f.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'handed-off' });
    const [run] = f.reviews();
    expect(run.globs).toEqual([]);
    expect(run.opts).toMatchObject({ model: 'opus', effort: 'high', failOnDenial: false });
    // A step's run is admitted by seat, never by the project's lane.
    expect(run.opts.laneKey).toBeUndefined();
    expect(run.opts.allowedTools).not.toContain('Edit');
    expect(run.opts.allowedTools).not.toContain('Write');
    expect(run.opts.tag).toMatchObject({ projectCwd: ALPHA, kind: 'factory', stage: 'review' });
    expect(run.opts.resumeSessionId).toBeUndefined();
    expect(run.prompt).toContain('git diff main...HEAD');
    expect(run.prompt).toContain('project/f-aaa111.md');
    expect(run.prompt).toContain('=== REVIEW CRITERIA ===');
    expect(run.prompt).toMatch(/verify\): pass/);
  });

  it('"me" parks every unit without running the reviewer; approving it moves on to merge', async () => {
    setFactoryReviewConfig({ mode: 'me' });
    const f = fake();
    const end = await runUnit(looseUnit(), f.deps, { signal: signal() });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review: waiting for you/) });
    expect(f.reviews()).toHaveLength(0);
    expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'parked', step: 'review' });
  });

  it('"agent" merges an approval even when a rule would match', async () => {
    setFactoryReviewConfig({ mode: 'agent' });
    git.files = [{ path: 'src/server/auth/access-gate.ts', lines: 5000 }];
    const f = fake();
    expect(await runUnit(looseUnit(), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    expect(f.enqueued).toHaveLength(1);
  });

  it('"agent, escalate when risky" (the default) merges a clean approval', async () => {
    const f = fake();
    expect(await runUnit(looseUnit(), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
  });

  it('"agent, escalate when risky" parks a risky approval with the reasons and the verdict', async () => {
    git.files = [
      { path: 'src/server/db/schema.ts', lines: 20 },
      { path: 'src/big.ts', lines: 700 },
      { path: 'tests/big.test.ts', lines: 5000 },
    ];
    const f = fake({
      review: () =>
        JSON.stringify({
          verdict: 'approve',
          findings: [{ file: 'src/big.ts', line: null, issue: 'consider splitting' }],
          escalation: { ...NO_FACTS, assumptions: ['chose UTC'] },
        }),
    });
    const end = await runUnit(looseUnit(), f.deps, { signal: signal() });
    expect(end.kind).toBe('parked');
    const reason = parkReason();
    expect(reason).toMatch(/^review: escalated: /);
    expect(reason).toContain('src/server/db/schema.ts');
    // schema.ts and src/big.ts; the test file is not counted.
    expect(reason).toContain('720 changed lines');
    expect(reason).toContain('chose UTC');
    expect(reason).toContain('Reviewer: approve\n- [important] src/big.ts: consider splitting');
    expect(f.enqueued).toHaveLength(0);
  });

  it("assumptions the summary lists don't escalate an approval the reviewer found none material in", async () => {
    const f = fake({ summary: '## What changed\nx\n## Assumptions\n- named the helper parseRow' });
    expect(await runUnit(looseUnit(), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    expect(f.enqueued).toHaveLength(1);
    expect(f.reviews()[0].prompt).toMatch(/list only the\nmaterial ones/);
  });

  it('a new dependency escalates only once its rule is switched on', async () => {
    git.files = [{ path: 'package.json', lines: 1 }];
    git.pkgBefore = '{"dependencies":{}}';
    git.pkgAfter = '{"dependencies":{"left-pad":"1.0.0"}}';
    const f = fake();
    expect(await runUnit(looseUnit('f-aaa111'), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });

    setFactoryReviewConfig({ rules: { ...settingsMod.DEFAULT_REVIEW_SETTINGS.rules, newDependency: true } });
    const g = fake();
    expect((await runUnit(looseUnit('f-bbb222'), g.deps, { signal: signal() })).kind).toBe('parked');
    expect(parkReason('f-bbb222')).toContain('adds a dependency (left-pad)');
  });

  it('an unparseable verdict is not approved: it parks for the user', async () => {
    const f = fake({ review: () => 'Looks fine to me!' });
    const end = await runUnit(looseUnit(), f.deps, { signal: signal() });
    expect(end.kind).toBe('parked');
    expect(parkReason()).toMatch(/no valid verdict, so it is not approved[\s\S]*Looks fine to me!/);
    expect(f.enqueued).toHaveLength(0);
  });
});

describe('changes → fix → re-review', () => {
  it('sends the findings to a fix, checks again and re-reviews, then merges on approval', async () => {
    const f = fake({ review: (n) => (n === 1 ? changes('handle the empty list') : approve()) });
    const end = await runUnit(looseUnit(), f.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'handed-off' });
    const steps = f.runs.map((r) => r.opts.tag?.stage);
    expect(steps).toEqual(['implement', 'self-review', 'summary', 'review', 'review-fix', 'self-review', 'summary', 'review']);
    const fix = f.runs.find((r) => r.opts.tag?.stage === 'review-fix')!;
    // The reviewer's stored result, as structured findings, not its note's prose.
    expect(fix.prompt).toContain('- [important] handle the empty list (src/a.ts:3)');
    expect(fix.globs).toEqual(['**']);
    // Fresh from the findings and the diff, not the build's conversation.
    expect(fix.opts.resumeSessionId).toBeUndefined();
    expect(fix.prompt).toContain('You are fixing feature f-aaa111');
    expect(fix.prompt).toContain('git diff main...HEAD -- <file>');
    expect(f.commits).toContain('fix review: Title f-aaa111');
  });

  it('stores each verdict as data and parks as stuck when the same finding comes back after a fix', async () => {
    const f = fake({ review: () => changes('missing null check') });
    const end = await runUnit(looseUnit(), f.deps, { signal: signal() });
    expect(end).toMatchObject({ kind: 'parked', reason: expect.stringMatching(/^review: stuck: the same finding came back after a fix/) });
    expect(f.runs.filter((r) => r.opts.tag?.stage === 'review-fix')).toHaveLength(1);
    const results = checks.listCheckResults(ALPHA, 'f-aaa111').filter((r) => r.step === 'review');
    expect(results.map((r) => [r.verdict, r.stuck])).toEqual([
      ['changes', false],
      ['changes', true],
    ]);
    expect(results[0].findings).toEqual([
      { severity: 'important', title: 'missing null check', file: 'src/a.ts', line: 3, detail: 'missing null check' },
    ]);
  });

  it('after the loop-cap park and a release, the re-run review is not stuck before a fix runs', async () => {
    // The cap resets the review-fix loop count: the loop check must not read that as a new round.
    const f = fake({ review: (n) => (n <= 4 ? changes(ROUNDS[Math.min(n, 3) - 1]) : approve()) });
    const unit = looseUnit();
    expect(await runUnit(unit, f.deps, { signal: signal() })).toMatchObject({ reason: expect.stringMatching(/^review: escalated: 2 fix loops/) });
    releaseParked(ALPHA, 'f-aaa111', {}, f.deps);
    expect(store.claimItem(ALPHA, 'f-aaa111', OWNER, T0).ok).toBe(true);
    const end = await runUnit(unit, f.deps, { signal: signal() });
    expect(end.kind === 'parked' ? parkReason() : '').not.toMatch(/stuck/);
    expect(f.runs.filter((r) => r.opts.tag?.stage === 'review-fix')).toHaveLength(3);
  });

  it('escalates once the reviewer still asks for changes after two fix loops', async () => {
    // A new problem every round, so the same-finding check never stops it. All in one file, which
    // makes it stuck by file too: the escalation keeps its verdict and names the file.
    const f = fake({ review: (n) => changes(ROUNDS[n - 1]) });
    const end = await runUnit(looseUnit(), f.deps, { signal: signal() });
    expect(end.kind).toBe('parked');
    expect(f.runs.filter((r) => r.opts.tag?.stage === 'review-fix')).toHaveLength(2);
    expect(f.reviews()).toHaveLength(3);
    expect(parkReason()).toMatch(
      /^review: escalated: 2 fix loops did not satisfy the reviewer; src\/a\.ts had findings in 3 check rounds running\n\nReviewer: changes\n- \[important\] src\/a\.ts:3: leaks the file handle/
    );
    expect(openParkOf(ALPHA, 'f-aaa111')).toMatchObject({ kind: 'stuck', detail: 'src/a.ts' });
    expect(store.getItem(ALPHA, 'f-aaa111')).toMatchObject({ status: 'parked', step: 'review' });
    // Released without an outcome, it gets fix rounds again rather than re-parking at once.
    expect(runState.getRunState(ALPHA, 'f-aaa111')?.progress.loops['review-fix']).toBe(0);
  });

  it('an approval that needed every fix loop escalates under the fix-loop rule, and merges with it off', async () => {
    const f = fake({ review: (n) => (n < 3 ? changes(ROUNDS[n - 1]) : approve()) });
    expect((await runUnit(looseUnit('f-aaa111'), f.deps, { signal: signal() })).kind).toBe('parked');
    expect(parkReason('f-aaa111')).toMatch(/took 2 fix loops before the reviewer approved/);

    setFactoryReviewConfig({ rules: { ...settingsMod.DEFAULT_REVIEW_SETTINGS.rules, fixLoops: false } });
    const g = fake({ review: (n) => (n < 3 ? changes(ROUNDS[n - 1]) : approve()) });
    expect(await runUnit(looseUnit('f-bbb222'), g.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
  });
});

describe('the whole-track review and changes asked for at a review (f-q5xbl4)', () => {
  const HEADING = '=== CHANGES THE USER ASKED FOR ===';

  function recorded(unitId: string, texts: string[], cwd = ALPHA) {
    const state = runState.ensureRunState(cwd, unitId);
    for (const text of texts) review.recordReviewRequest(state.progress, text);
    runState.saveRunState(cwd, unitId, { progress: state.progress });
  }

  function trackReviewUnit() {
    store.createItem({ projectCwd: ALPHA, featureId: 'f-aaa111', trackName: 'Factory', workflow: 'track-review' }, T0);
    expect(store.claimItem(ALPHA, 'f-aaa111', OWNER, T0).ok).toBe(true);
    return {
      ref: { projectCwd: ALPHA, unitId: 'track:Factory', trackName: 'Factory', isTrack: true, featureIds: ['f-aaa111'] },
      workflow: 'track-review',
      owner: OWNER.owner,
      modelTier: null,
    };
  }

  it('gives the reviewer the requests of every lane, by lane number, and its own', async () => {
    recorded('lane:Factory:2', ['Call the flag --dry-run.']);
    recorded('lane:Factory:1', ['Cap the retries at 3.', 'Log each retry.\nAt warn level.']);
    recorded('track:Factory', ['Put both under one heading.']);
    const f = fake();
    await runUnit(trackReviewUnit(), f.deps, { signal: signal() });
    expect(f.reviews()).toHaveLength(1);
    expect(f.reviews()[0].prompt).toContain(`${HEADING}
The user asked for these changes when sending work back at a review. Work done to satisfy
them is not a contradiction of the spec.
- At lane 1's review:
  Cap the retries at 3.
- At lane 1's review:
  Log each retry.
  At warn level.
- At lane 2's review:
  Call the flag --dry-run.
- At the whole track's review:
  Put both under one heading.
=== END CHANGES THE USER ASKED FOR ===`);
  });

  it('has no section without requests, and takes none from another track or project', async () => {
    runState.ensureRunState(ALPHA, 'lane:Factory:1');
    recorded('lane:Other:1', ['From another track.']);
    recorded('track:Other', ['From another track review.']);
    recorded('lane:Factory:1', ['From another project.'], 'C:\\projects\\beta');
    const f = fake();
    await runUnit(trackReviewUnit(), f.deps, { signal: signal() });
    expect(f.reviews()).toHaveLength(1);
    expect(f.reviews()[0].prompt).not.toContain(HEADING);
    expect(f.reviews()[0].prompt).not.toContain('From another');
  });

  it("leaves the ordinary review's prompt alone", async () => {
    recorded('lane:Factory:1', ['Cap the retries at 3.']);
    recorded('track:Factory', ['Put both under one heading.']);
    const f = fake();
    await runUnit(trackUnit(['f-aaa111']), f.deps, { signal: signal() });
    expect(f.reviews().length).toBeGreaterThan(0);
    for (const run of f.reviews()) expect(run.prompt).not.toContain(HEADING);
  });
});

describe('review granularity', () => {
  const ids = ['f-ttt001', 'f-ttt002'];

  it('per track (the default): one review of the whole track after all its features', async () => {
    const f = fake();
    const end = await runUnit(trackUnit(ids), f.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'handed-off' });
    expect(f.runs.map((r) => r.opts.tag?.stage)).toEqual(['features', 'features', 'self-review', 'summary', 'review']);
    expect(f.reviews()[0].prompt).toContain('git diff main...HEAD');
    expect(f.reviews()[0].prompt).toContain('f-ttt001');
    expect(f.reviews()[0].prompt).toContain('f-ttt002');
    expect(f.enqueued).toEqual([expect.objectContaining({ kind: 'track', featureIds: ids })]);
  });

  it('per feature (the setting): each feature is checked and reviewed after its own commit, then the track merges once', async () => {
    setFactoryReviewConfig({ granularity: 'feature' });
    const f = fake();
    const end = await runUnit(trackUnit(ids), f.deps, { signal: signal() });
    expect(end).toEqual({ kind: 'handed-off' });
    const round = ['features', 'self-review', 'summary', 'review'];
    expect(f.runs.map((r) => r.opts.tag?.stage)).toEqual([...round, ...round]);
    const [first, second] = f.reviews();
    // Each review sees only its own feature's commits.
    expect(first.prompt).toContain('git diff sha0...HEAD');
    expect(first.prompt).toContain('f-ttt001');
    expect(first.prompt).not.toContain('f-ttt002');
    expect(second.prompt).toContain('git diff sha1...HEAD');
    expect(second.prompt).toContain('f-ttt002');
    expect(second.prompt).not.toContain('f-ttt001');
    expect(f.commits).toEqual(['Title f-ttt001\n\nFeature: f-ttt001', 'Title f-ttt002\n\nFeature: f-ttt002']);
    expect(f.enqueued).toHaveLength(1);
  });

  it('per feature gives each feature its own fix loops', async () => {
    setFactoryReviewConfig({ granularity: 'feature', rules: { ...settingsMod.DEFAULT_REVIEW_SETTINGS.rules, fixLoops: false } });
    // Each feature uses the full two fix loops: shared, the second feature would hit the cap.
    const f = fake({ review: (n) => (n % 3 !== 0 ? changes(ROUNDS[n - 1]) : approve()) });
    expect(await runUnit(trackUnit(ids), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    expect(f.runs.filter((r) => r.opts.tag?.stage === 'review-fix')).toHaveLength(4);
  });

  it('per feature, a run that died after committing a feature resumes its review, not the next feature', async () => {
    setFactoryReviewConfig({ granularity: 'feature' });
    const unit = trackUnit(ids);
    runState.ensureRunState(ALPHA, 'track:Factory');
    const progress = runState.getRunState(ALPHA, 'track:Factory')!.progress;
    progress.featuresDone = ['f-ttt001'];
    progress.current = 'features';
    progress.notes = { 'review-feature': 'f-ttt001', 'review-base': 'sha-before-1' };
    runState.saveRunState(ALPHA, 'track:Factory', { progress });

    const f = fake();
    expect(await runUnit(unit, f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    const steps = f.runs.map((r) => r.opts.tag?.stage);
    // No build first: the round for f-ttt001 goes straight to its checks and review.
    expect(steps.slice(0, 3)).toEqual(['self-review', 'summary', 'review']);
    const [first, second] = f.reviews();
    expect(first.prompt).toContain('git diff sha-before-1...HEAD');
    expect(first.prompt).toContain('f-ttt001');
    expect(first.prompt).not.toContain('f-ttt002');
    expect(second.prompt).toContain('f-ttt002');
    expect(f.runs.filter((r) => r.opts.tag?.stage === 'features')).toHaveLength(1);
  });

  it("a track's own granularity overrides the setting", async () => {
    const f = fake();
    expect(await runUnit(trackUnit(ids, 'feature'), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    expect(f.reviews()).toHaveLength(2);

    getDatabase().exec('DELETE FROM factory_runs; DELETE FROM factory_items');
    setFactoryReviewConfig({ granularity: 'feature' });
    const g = fake();
    expect(await runUnit(trackUnit(ids, 'track'), g.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    expect(g.reviews()).toHaveLength(1);
  });

  it('the store keeps the override and refuses a bad one', () => {
    store.createItem({ projectCwd: ALPHA, featureId: 'f-ggg001', trackName: 'T', workflow: 'track', reviewGranularity: 'feature' }, T0);
    expect(store.getItem(ALPHA, 'f-ggg001')?.reviewGranularity).toBe('feature');
    expect(store.updateItem(ALPHA, 'f-ggg001', { reviewGranularity: null })?.reviewGranularity).toBeNull();
    expect(() => store.updateItem(ALPHA, 'f-ggg001', { reviewGranularity: 'epic' as 'track' })).toThrow(store.FactoryStoreError);
  });
});

describe('changes the user asked for at an earlier review (f-qg11c3)', () => {
  const ID = 'f-aaa111';
  const BLOCK = 'CHANGES THE USER REQUESTED AT AN EARLIER REVIEW';
  const NO_VERDICT = 'let me think about it';

  /** Send the parked review back with `note`, as the board does, and walk the unit on. */
  async function sendBack(f: ReturnType<typeof fake>, unit: ReturnType<typeof looseUnit>, note: string) {
    const first = unit.ref.featureIds[0];
    releaseUnit(ALPHA, first, { outcome: 'changes', note, by: 'board' });
    for (const id of unit.ref.featureIds) {
      if (store.getItem(ALPHA, id)?.status === 'open') expect(store.claimItem(ALPHA, id, OWNER, T0).ok).toBe(true);
    }
    return runUnit(unit, f.deps, { signal: signal() });
  }

  it('no request: the reviewer prompt has no such block', async () => {
    const f = fake();
    expect(await runUnit(looseUnit(ID), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    expect(f.reviews()).toHaveLength(1);
    expect(f.reviews()[0].prompt).not.toContain(BLOCK);
  });

  it('one request: every later reviewer sees it, across a reviewer-driven fix round, and it is not the verdict', async () => {
    setFactoryReviewConfig({ rules: { ...settingsMod.DEFAULT_REVIEW_SETTINGS.rules, fixLoops: false } });
    const f = fake({ review: (n) => (n === 1 ? NO_VERDICT : n === 2 ? changes() : approve()) });
    const unit = looseUnit(ID);
    expect(await runUnit(unit, f.deps, { signal: signal() })).toMatchObject({ kind: 'parked' });
    expect(await sendBack(f, unit, 'Store it per device after all.')).toEqual({ kind: 'handed-off' });

    const [before, ...after] = f.reviews();
    expect(before.prompt).not.toContain(BLOCK);
    expect(after).toHaveLength(2);
    for (const r of after) {
      expect(r.prompt).toContain(BLOCK);
      expect(r.prompt).toContain('Request 1:\nStore it per device after all.');
      expect(r.prompt).not.toContain('Request 2:');
      expect(r.prompt).toContain('is not a\ncontradiction. Check that the requested changes were actually made.');
    }
    // Used once: the reviewer-driven fix that followed is not told it was asked again.
    const fixes = f.runs.filter((r) => r.opts.tag?.stage === 'review-fix');
    expect(fixes).toHaveLength(2);
    expect(fixes[0].prompt).toContain('Store it per device after all.');
    expect(fixes[1].prompt).not.toContain('Store it per device after all.');
    const notes = runState.getRunState(ALPHA, ID)!.progress.notes;
    expect(notes[review.ASKED_CHANGES_NOTE]).toBeUndefined();
    expect(notes.review).not.toContain('per device');
  });

  it('two requests: both in order, and one sent again is listed once, as the latest', async () => {
    setFactoryReviewConfig({ rules: { ...settingsMod.DEFAULT_REVIEW_SETTINGS.rules, fixLoops: false } });
    const f = fake({ review: (n) => (n <= 3 ? NO_VERDICT : approve()) });
    const unit = looseUnit(ID);
    expect(await runUnit(unit, f.deps, { signal: signal() })).toMatchObject({ kind: 'parked' });
    expect(await sendBack(f, unit, 'Cap it at 3.')).toMatchObject({ kind: 'parked' });
    expect(await sendBack(f, unit, 'Cap it at 5.')).toMatchObject({ kind: 'parked' });
    expect(f.reviews()[2].prompt).toContain('Request 1:\nCap it at 3.\n\nRequest 2:\nCap it at 5.\n=== END');
    expect(f.reviews()[2].prompt).toContain('where two conflict, the\nlater one wins');

    expect(await sendBack(f, unit, 'Cap it at 3.')).toEqual({ kind: 'handed-off' });
    expect(f.reviews()[3].prompt).toContain('Request 1:\nCap it at 5.\n\nRequest 2:\nCap it at 3.\n=== END');
  });

  it('a third Send back gets its fix run, with the fix loops given back (f-bohjig)', async () => {
    setFactoryReviewConfig({ rules: { ...settingsMod.DEFAULT_REVIEW_SETTINGS.rules, fixLoops: false } });
    const f = fake({ review: (n) => (n <= 3 ? NO_VERDICT : approve()) });
    const unit = looseUnit(ID);
    const fixes = () => f.runs.filter((r) => r.opts.tag?.stage === 'review-fix');
    expect(await runUnit(unit, f.deps, { signal: signal() })).toMatchObject({ kind: 'parked' });
    expect(await sendBack(f, unit, 'Rename the flag.')).toMatchObject({ kind: 'parked' });
    expect(await sendBack(f, unit, 'Default it to off.')).toMatchObject({ kind: 'parked' });
    expect(fixes()).toHaveLength(2);

    expect(await sendBack(f, unit, 'Hide it on mobile.')).toEqual({ kind: 'handed-off' });
    expect(fixes()).toHaveLength(3);
    expect(fixes()[2].prompt).toContain('Hide it on mobile.');
    // Counted from the Send back: only the pass it asked for.
    expect(runState.getRunState(ALPHA, ID)!.progress.loops['review-fix']).toBe(1);
  });

  it('a Send back that breaks verify gets its fix run, with the verify-fail loops given back (f-rc29hd)', async () => {
    setFactoryReviewConfig({ rules: { ...settingsMod.DEFAULT_REVIEW_SETTINGS.rules, fixLoops: false } });
    const f = fake({ review: (n) => (n === 1 ? NO_VERDICT : approve()) });
    const failures: string[] = [];
    f.deps.runCommand = async () => {
      const output = failures.shift();
      return output ? { ok: false, output } : { ok: true, output: '' };
    };
    const unit = looseUnit(ID);
    const fixes = () => f.runs.filter((r) => r.opts.tag?.stage === 'fix');
    // The first build spends both verify-fail fix loops before it reaches the review.
    failures.push('type error in a.ts', 'snapshot of b.ts is stale');
    expect(await runUnit(unit, f.deps, { signal: signal() })).toMatchObject({ kind: 'parked' });
    expect(f.reviews()).toHaveLength(1);
    expect(fixes()).toHaveLength(2);
    expect(runState.getRunState(ALPHA, ID)!.progress.loops.fix).toBe(2);

    failures.push('the renamed flag is still imported');
    expect(await sendBack(f, unit, 'Rename the flag.')).toEqual({ kind: 'handed-off' });
    expect(fixes()).toHaveLength(3);
    expect(fixes()[2].prompt).toContain('the renamed flag is still imported');
    // Counted from the Send back: only the pass its change needed.
    expect(runState.getRunState(ALPHA, ID)!.progress.loops.fix).toBe(1);
  });

  // Default rules: the fix-loop escalation reads `fix` + `review-fix`, so the reset reaches it too.
  it.each([
    { title: 'merges on approval: the two verify-fail fixes before it no longer count', breaksVerify: false, fix: 0 },
    { title: 'escalates on approval once its own review-fix and verify-fail fix make two', breaksVerify: true, fix: 1 },
  ])('with the fix-loop rule on, a Send back after two verify-fail fixes $title (f-nzr4pm)', async ({ breaksVerify, fix }) => {
    expect(settingsMod.factoryReviewSettings()).toMatchObject({ mode: 'agent-escalate', rules: { fixLoops: true } });
    const f = fake({ review: (n) => (n === 1 ? NO_VERDICT : approve()) });
    const failures = ['type error in a.ts', 'snapshot of b.ts is stale'];
    f.deps.runCommand = async () => {
      const output = failures.shift();
      return output ? { ok: false, output } : { ok: true, output: '' };
    };
    const unit = looseUnit(ID);
    expect(await runUnit(unit, f.deps, { signal: signal() })).toMatchObject({ kind: 'parked' });
    expect(f.reviews()).toHaveLength(1);
    expect(runState.getRunState(ALPHA, ID)!.progress.loops.fix).toBe(2);

    if (breaksVerify) failures.push('the renamed flag is still imported');
    const end = await sendBack(f, unit, 'Rename the flag.');
    // The reviewer judged the result in both cases; the rule only decides what its approval does.
    expect(f.reviews()).toHaveLength(2);
    expect(runState.getRunState(ALPHA, ID)!.progress.loops).toMatchObject({ fix, 'review-fix': 1 });
    if (breaksVerify) {
      expect(end).toMatchObject({ kind: 'parked' });
      expect(parkReason(ID)).toMatch(/^review: escalated: it took 2 fix loops before the reviewer approved/);
      expect(f.enqueued).toHaveLength(0);
    } else {
      expect(end).toEqual({ kind: 'handed-off' });
      expect(f.enqueued).toHaveLength(1);
    }
  });

  it("per feature: the next feature's reviewer still sees it, past next-feature", async () => {
    setFactoryReviewConfig({ granularity: 'feature' });
    const f = fake({ review: (n) => (n === 1 ? NO_VERDICT : approve()) });
    const unit = trackUnit(['f-ttt001', 'f-ttt002']);
    expect(await runUnit(unit, f.deps, { signal: signal() })).toMatchObject({ kind: 'parked' });
    expect(await sendBack(f, unit, 'No modal, use a toast.')).toEqual({ kind: 'handed-off' });
    const last = f.reviews()[2].prompt;
    expect(last).toContain('f-ttt002');
    expect(last).toContain('Request 1:\nNo modal, use a toast.');
  });
});

describe('Settings → Factory', () => {
  const SAME_ORIGIN = { origin: 'http://localhost:4220', host: 'localhost:4220' };

  async function app(verify: (ip: string) => Promise<unknown> = async () => ({ userId: 'me' })) {
    const a = Fastify();
    settingsMod.registerFactorySettingsRoutes(a, { verify });
    await a.ready();
    return a;
  }
  // The first Fastify boot is slow on a loaded machine; pay it outside the tests' timeouts.
  beforeAll(async () => {
    await (await app()).close();
  }, 60_000);

  const put = async (payload: unknown, headers: Record<string, string> = SAME_ORIGIN) =>
    (await app()).inject({ method: 'PUT', url: '/api/factory/settings', headers, payload: payload as object });

  it('reports the defaults, the fix-loop cap and the engine limits', async () => {
    const res = await (await app()).inject({ method: 'GET', url: '/api/factory/settings' });
    expect(res.json()).toMatchObject({
      mode: 'agent-escalate',
      granularity: 'track',
      largeDiffLines: 600,
      rules: settingsMod.DEFAULT_REVIEW_SETTINGS.rules,
      fixLoopMax: 2,
      limits: { pauseWhenParked: 3, runawayTokens: 3_000_000 },
      seats: { total: 3, backToBack: true },
      seatsRange: { min: 1, max: 20 },
    });
    expect(res.json().limits).not.toHaveProperty('seats');
    expect(res.json().limits).not.toHaveProperty('seatsPerProject');
  });

  it('round-trips through config.json: applies at once and survives a reload', async () => {
    const res = await put({ mode: 'me', granularity: 'feature', largeDiffLines: 900, rules: { newDependency: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mode: 'me', granularity: 'feature', largeDiffLines: 900 });
    // One switch sent; the others kept.
    expect(res.json().rules).toEqual({ ...settingsMod.DEFAULT_REVIEW_SETTINGS.rules, newDependency: true });
    expect(settingsMod.factoryReviewSettings().mode).toBe('me');

    loadConfig();
    expect(settingsMod.factoryReviewSettings()).toMatchObject({ mode: 'me', granularity: 'feature', largeDiffLines: 900 });
    const onDisk = JSON.parse(readFileSync(configPath, 'utf-8'));
    // Only what was set is written; other sections stay as they were.
    expect(onDisk.persistence).toEqual({ dataDir });
    expect(Object.keys(onDisk.factory.review).sort()).toEqual(['granularity', 'largeDiffLines', 'mode', 'rules']);
  });

  it.each([
    [{ mode: 'robot' }],
    [{ granularity: 'epic' }],
    [{ largeDiffLines: 10 }],
    [{ largeDiffLines: 600.5 }],
    [{ rules: { sensitivePaths: 'yes' } }],
    [{ rules: { madeUp: true } }],
    [{}],
    // The old seat keys are Seats now (factory.seats), never limits.
    [{ limits: { seats: 3 } }],
    [{ limits: { seatsPerProject: 1 } }],
    [{ seats: { total: 0 } }],
    [{ seats: { total: 21 } }],
    [{ seats: { total: 1.5 } }],
    [{ seats: { backToBack: 'yes' } }],
    [{ seats: { perProject: 2 } }],
    [{ seats: {} }],
    [{ seats: 3 }],
    [{ limits: { fiveHourCapPct: 101 } }],
    [{ limits: { runawayTokens: 10 } }],
    [{ limits: { stepTimeoutMinutes: -1 } }],
    [{ limits: { stepTimeoutMinutes: 1441 } }],
    [{ limits: { stepTimeoutMinutes: 2.5 } }],
    [{ limits: { mergeVerifyTimeoutMinutes: -1 } }],
    [{ limits: { mergeVerifyTimeoutMinutes: 1441 } }],
    [{ limits: { intakeTimeoutMinutes: 0 } }],
    [{ limits: { intakeTimeoutMinutes: 61 } }],
    [{ limits: { coldResumeAfterMinutes: -1 } }],
    [{ limits: { coldResumeAfterMinutes: 1441 } }],
    [{ limits: { madeUp: 3 } }],
    [{ limits: 3 }],
    [{ split: 'sometimes' }],
    [{ trackReview: 'robot' }],
    [{ summaryModel: 'gpt' }],
    // Every key is checked before any is kept.
    [{ mode: 'me', limits: { seats: 0 } }],
    [{ mode: 'me', seats: { total: 0 } }],
  ])('refuses %j and changes nothing', async (body) => {
    const res = await put(body);
    expect(res.statusCode).toBe(400);
    expect(getConfig().factory).toBeUndefined();
  });

  it('refuses a cross-origin write and an unverified caller', async () => {
    expect((await put({ mode: 'me' }, { origin: 'https://evil.example', host: 'localhost:4220' })).statusCode).toBe(403);
    const denied = await (await app(async () => null)).inject({
      method: 'PUT',
      url: '/api/factory/settings',
      headers: SAME_ORIGIN,
      payload: { mode: 'me' },
    });
    expect(denied.statusCode).toBe(403);
    expect(settingsMod.factoryReviewSettings().mode).toBe('agent-escalate');
  });

  it('saves the limits, Seats and lane settings, each section on its own', async () => {
    const res = await put({ limits: { pauseWhenParked: 5 }, seats: { total: 5, backToBack: false }, split: 'never', trackReview: 'me' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      split: 'never',
      trackReview: 'me',
      limits: { pauseWhenParked: 5, fiveHourCapPct: 80, weeklyCapPct: 90, runawayTokens: 3_000_000 },
      limitRanges: { pauseWhenParked: { min: 1, max: 50 } },
      seats: { total: 5, backToBack: false },
    });
    expect(limitsMod.factoryLimits()).toMatchObject({ pauseWhenParked: 5 });
    loadConfig();
    expect(seatsMod.factorySeatSettings()).toEqual({ total: 5, backToBack: false });
    const onDisk = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(onDisk.factory.limits).toEqual({ pauseWhenParked: 5 });
    expect(onDisk.factory.seats).toEqual({ total: 5, backToBack: false });
    expect(onDisk.factory.lanes).toEqual({ split: 'never', trackReview: 'me' });
    expect(onDisk.factory.review).toBeUndefined();
    // One key sent; the other kept.
    expect((await put({ seats: { total: 2 } })).json().seats).toEqual({ total: 2, backToBack: false });
  });

  it('sets the summary model, Sonnet by default', async () => {
    const view = await (await app()).inject({ method: 'GET', url: '/api/factory/settings' });
    expect(view.json().summaryModel).toBe('sonnet');
    const saved = await put({ summaryModel: 'opus' });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().summaryModel).toBe('opus');
    loadConfig();
    expect(JSON.parse(readFileSync(configPath, 'utf-8')).factory.runs).toEqual({ summaryModel: 'opus' });
  });

  it('sets the cold-resume threshold, 55 by default and 0 never starting fresh', async () => {
    expect(limitsMod.factoryLimits().coldResumeAfterMinutes).toBe(55);
    const res = await put({ limits: { coldResumeAfterMinutes: 0 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().limitRanges.coldResumeAfterMinutes).toEqual({ min: 0, max: 1440 });
    loadConfig();
    expect(limitsMod.factoryLimits().coldResumeAfterMinutes).toBe(0);
    expect(limitsMod.factoryColdResumeMs()).toBe(0);
    expect((await put({ limits: { coldResumeAfterMinutes: 30 } })).statusCode).toBe(200);
    // What the runner reads on its next resume, with no restart and no new pass.
    expect(limitsMod.factoryColdResumeMs()).toBe(30 * 60_000);
  });

  it('sets the step timeout, 0 being no time limit, read by the next run', async () => {
    expect(limitsMod.factoryStepTimeoutMs()).toBe(limitsMod.DEFAULT_FACTORY_LIMITS.stepTimeoutMinutes * 60_000);
    const res = await put({ limits: { stepTimeoutMinutes: 90 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().limits.stepTimeoutMinutes).toBe(90);
    expect(res.json().limitRanges.stepTimeoutMinutes).toEqual({ min: 0, max: 1440 });
    expect(limitsMod.factoryStepTimeoutMs()).toBe(90 * 60_000);
    expect((await put({ limits: { stepTimeoutMinutes: 0 } })).statusCode).toBe(200);
    loadConfig();
    expect(limitsMod.factoryStepTimeoutMs()).toBe(0);
  });

  it('sets the merge verify and intake timeouts, read by the next run', async () => {
    expect(limitsMod.factoryMergeVerifyTimeoutMs()).toBe(5 * 60_000);
    expect(limitsMod.factoryIntakeTimeoutMs()).toBe(2 * 60_000);
    const res = await put({ limits: { mergeVerifyTimeoutMinutes: 30, intakeTimeoutMinutes: 10 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().limitRanges.mergeVerifyTimeoutMinutes).toEqual({ min: 0, max: 1440 });
    expect(res.json().limitRanges.intakeTimeoutMinutes).toEqual({ min: 1, max: 60 });
    expect(limitsMod.factoryMergeVerifyTimeoutMs()).toBe(30 * 60_000);
    expect(limitsMod.factoryIntakeTimeoutMs()).toBe(10 * 60_000);
    expect((await put({ limits: { mergeVerifyTimeoutMinutes: 0 } })).statusCode).toBe(200);
    loadConfig();
    expect(limitsMod.factoryMergeVerifyTimeoutMs()).toBe(0);
  });

  it('hand-edited bad limits and lane settings fall back to their defaults', () => {
    expect(limitsMod.factoryLimits({ seats: -1, seatsPerProject: 'two', weeklyCapPct: 50 })).toEqual({
      ...limitsMod.DEFAULT_FACTORY_LIMITS,
      weeklyCapPct: 50,
    });
    expect(settingsMod.factoryLaneSettings({ split: 1, trackReview: 'x' })).toEqual(settingsMod.DEFAULT_LANE_SETTINGS);
  });

  it('a hand-edited bad value falls back to its default', () => {
    expect(settingsMod.factoryReviewSettings({ mode: 'x', granularity: 3, largeDiffLines: -1, rules: { largeDiff: 'no' } })).toEqual(
      settingsMod.DEFAULT_REVIEW_SETTINGS
    );
  });
});

describe('approve follow-ups (project/review-follow-ups.md, f-kioqfw)', () => {
  const finding = (severity: string, title: string, file = 'src/a.ts', line: number | null = 3) => ({ severity, title, file, line, issue: `${title}, in detail` });

  it("files an approve's non-critical findings into triage as review work, from the reviewer's run", async () => {
    const f = fake({
      review: () =>
        approve({ findings: [finding('nice', 'Name the retry limit'), finding('important', 'Cover the timeout path', 'src/b.ts', null)] } as never),
    });
    const filed: { from: string; work: DiscoveredWork[]; origin?: Partial<IntakeOrigin> }[] = [];
    f.deps.fileDiscovered = async (_cwd, from, work, origin) => (filed.push({ from, work, origin }), []);
    expect(await runUnit(looseUnit(), f.deps, { signal: signal() })).toEqual({ kind: 'handed-off' });
    // The reviewer runs fresh, so its session is a new one of the fake's.
    const reviewSession = expect.stringMatching(/^sess-\d+$/);
    expect(filed).toEqual([
      {
        from: 'f-aaa111',
        origin: { unitId: 'f-aaa111', stage: 'review' },
        work: [
          // `important` first.
          { title: 'Cover the timeout path', detail: 'Cover the timeout path, in detail', severity: 'important', file: 'src/b.ts', source: 'review', runId: reviewSession },
          { title: 'Name the retry limit', detail: 'Name the retry limit, in detail', severity: 'nice', file: 'src/a.ts', line: 3, source: 'review', runId: reviewSession },
        ],
      },
    ]);
  });

  it.each(['cancel', 'take over'])('a %s while the filing waits on its size guess is not overwritten by the park', async (how) => {
    const unit = looseUnit();
    const template = templateFor(unit.workflow)!;
    const first = template.steps[0].handler;
    const real = stepHandler(first)!;
    registerStepHandler(first, async (ctx) => {
      await ctx.agent({ prompt: 'look around', access: 'read' });
      return { park: 'stuck on something' };
    });
    const f = fake();
    f.deps.runClaude = (async () => ({
      isError: false,
      result: '```discovered\n[{"title": "Dead export"}]\n```',
      permissionDenials: 0,
      sessionId: 'sess-1',
    })) as unknown as EngineDeps['runClaude'];
    const ac = new AbortController();
    let filings = 0;
    f.deps.fileDiscovered = async () => {
      // What happens while the guess is pending: the items change hands, then the run is aborted.
      filings++;
      if (how === 'cancel') store.updateItem(ALPHA, 'f-aaa111', { status: 'cancelled' }, T0);
      else {
        expect(store.releaseClaim(ALPHA, 'f-aaa111', OWNER, T0)).toBeTruthy();
        expect(store.claimForSession(ALPHA, ['f-aaa111'], 'session:s-1', T0).ok).toBe(true);
      }
      await Promise.resolve();
      ac.abort();
      return [];
    };
    try {
      expect(await runUnit(unit, f.deps, { signal: ac.signal })).toEqual({ kind: 'stopped' });
    } finally {
      registerStepHandler(first, real);
    }
    expect(filings).toBe(1);
    const item = store.getItem(ALPHA, 'f-aaa111');
    if (how === 'cancel') expect(item?.status).toBe('cancelled');
    else expect(item).toMatchObject({ status: 'in_progress', claimOwner: 'session:s-1' });
    expect(parkReason()).toBe('');
    expect(openParkOf(ALPHA, 'f-aaa111')).toBeNull();
  });

  it('leaves out critical findings, a changes verdict, and caps what one approve files', () => {
    const many = Array.from({ length: 8 }, (_, i) => finding('nice', `Thing ${i}`));
    const v = review.parseReviewVerdict(approve({ findings: [finding('critical', 'Odd critical'), ...many] } as never))!;
    const out = review.approvedFollowups(v, 'run-9');
    expect(out).toHaveLength(MAX_DISCOVERED_PER_STEP);
    expect(out.map((w) => w.title)).not.toContain('Odd critical');
    expect(out.every((w) => w.source === 'review' && w.runId === 'run-9')).toBe(true);
    const changes = review.parseReviewVerdict(JSON.stringify({ verdict: 'changes', findings: [finding('important', 'Fix it')], escalation: NO_FACTS }))!;
    expect(review.approvedFollowups(changes, null)).toEqual([]);
  });
});
