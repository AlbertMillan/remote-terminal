import type { ClaudeRunResult } from '../agent/claude-run.js';
import type { EngineDeps, UnitFeature, UnitRef, UnitWorktree } from './deps.js';
import type { MergeEntry } from './merge-sink.js';
import { DONE, type Progress, type WorkflowStep } from './templates.js';
import { DISCOVERED_INSTRUCTION, type DiscoveredWork } from './triage.js';
import { mockupReference } from './mockup-files.js';
import { formatFinding, normaliseFinding, type FactoryCheckFinding, type FactoryCheckResult } from './check-results.js';

/**
 * Step handlers: what each template step does. Templates name a handler, so a
 * later feature replaces one without touching the walk — the shaping pass is
 * shape-step.ts, the reviewer review-step.ts.
 */

export interface AgentRequest {
  prompt: string;
  /**
   * Continue the unit's working conversation (implement, features, fix,
   * summary) when it has one, sending `resumePrompt` (else `prompt`) into it.
   * A failed resume falls back to a fresh run of `prompt`. False starts a
   * fresh conversation every time (self-review: independent eyes).
   */
  work: boolean;
  resumePrompt?: string;
  /** `read` can run commands but every edit it makes is reverted. */
  access: 'write' | 'read';
  /**
   * The feature this call works on, recorded on its run (agent_runs.feature_id).
   * Left out, the runner uses `unitFeatureOf()`: a loose item's one feature, or
   * the feature of a per-feature review round.
   */
  featureId?: string;
}

/** `progress.notes` key: the feature a per-feature review round builds and reviews (review-step.ts). */
export const REVIEW_FEATURE_NOTE = 'review-feature';

/**
 * The feature a run of this unit works on when its step does not name one: a
 * loose item's only feature, or the feature a per-feature review round is on.
 * Null for a run over a whole track (its fix, summary or review).
 */
export function unitFeatureOf(unit: UnitRef, progress: Progress): string | null {
  if (!unit.isTrack) return unit.featureIds[0] ?? null;
  return progress.notes[REVIEW_FEATURE_NOTE] ?? null;
}

/** `{ featureId }` for a run tag, or nothing when the run works on no single feature. */
export function optionalFeature(featureId: string | null | undefined): { featureId?: string } {
  return featureId ? { featureId } : {};
}

export interface StepContext {
  unit: UnitRef;
  features: UnitFeature[];
  worktree: UnitWorktree;
  progress: Progress;
  step: WorkflowStep;
  signal: AbortSignal;
  deps: EngineDeps;
  agent(request: AgentRequest): Promise<ClaudeRunResult>;
  /** Commit everything in the worktree (with a `Feature:` trailer when given) and record the new HEAD. */
  commit(message: string, featureId?: string): Promise<void>;
  /** Persist `progress` now, mid-step (a track records each feature as it lands). */
  saveProgress(): void;
  /**
   * Store this step's check verdict as data (check-results.ts), under the
   * step and `unitFeatureOf()`. A `changes` result is what the runner's loop
   * check compares with the step's previous round. Never throws.
   */
  recordCheck(check: { verdict: FactoryCheckResult['verdict']; findings: FactoryCheckFinding[]; sessionId: string | null }): void;
}

export type StepResult =
  | {
      outcome: string;
      /**
       * Work found outside the unit's scope, which the runner files as triage
       * items (`discovered-from` this unit). Agents' replies add their own
       * fenced ```discovered blocks to it (triage.ts).
       */
      discovered?: DiscoveredWork[];
      /**
       * Record the outcome, then give the unit back to the queue instead of
       * taking the next step: it now waits on something (shaping's overlap
       * check) and is claimed again once that is done.
       */
      requeue?: string;
    }
  /** Stop for the user; the step is taken again once they release the unit. */
  | { park: string }
  /** Hand the unit to the merge sink and let go of it. */
  | { handoff: MergeEntry };

export type StepHandler = (ctx: StepContext) => Promise<StepResult>;

const handlers = new Map<string, StepHandler>();

export function registerStepHandler(name: string, handler: StepHandler): void {
  handlers.set(name, handler);
}

export function stepHandler(name: string): StepHandler | null {
  return handlers.get(name) ?? null;
}

// ---------------------------------------------------------------------------

const specLine = (f: UnitFeature) => (f.spec ? `Spec: ${f.spec} (read it first; it is approved)` : 'Spec: none; the title is the brief');

const ASSUMPTIONS = `Where the spec leaves a decision open, make the sensible choice and note it in
your final message under "## Assumptions" instead of stopping to ask.`;

const NO_COMMIT = 'Do not commit; the factory commits your work.';

function implementPrompt(f: UnitFeature, mockup = ''): string {
  return `Implement feature ${f.id}: ${f.title}
${specLine(f)}${mockup ? `\n${mockup}` : ''}

1. Make the changes the spec plans, matching the surrounding code's conventions.
2. Write the tests it calls for and RUN them with the project's own test command.
3. Run the project's lint or typecheck if it has one and fix what you broke.
4. Stay inside its "Out of scope"; no unrelated refactors, no new dependencies.
${ASSUMPTIONS}
${NO_COMMIT}

${DISCOVERED_INSTRUCTION}`;
}

// 'shape': shape-step.ts.

registerStepHandler('implement', async (ctx) => {
  const f = ctx.features[0];
  // An approved mockup (mockup-step.ts) is binding: implement follows it.
  const mockup = mockupReference(ctx.progress, ctx.unit.projectCwd, f.id);
  await ctx.agent({ prompt: implementPrompt(f, mockup), work: true, access: 'write', featureId: f.id });
  await ctx.commit(f.title, f.id);
  return { outcome: DONE };
});

/**
 * A track run as one agent: its features in plan order, in one conversation,
 * each committed on its own with its tick in the worktree's PROJECT.md (a lane
 * leaves the tick to its merge into the track: two lanes' ticks in their own
 * copies of PROJECT.md would conflict there). A
 * resumed run skips the features already committed, and for one already built
 * (agent finished, commit not made) only ticks and commits. The tick and the
 * commit are idempotent, so a run that died between them redoes them safely.
 */
registerStepHandler('track-features', async (ctx) => {
  const all = ctx.features;
  for (const f of all) {
    if (ctx.progress.featuresDone.includes(f.id)) continue;
    if (!ctx.progress.featuresBuilt.includes(f.id)) {
      await buildFeature(ctx, f);
      ctx.progress.featuresBuilt.push(f.id);
      ctx.saveProgress();
    }
    // May throw ProjectBusyError (the lock is never waited on): the runner steps
    // the unit aside, and the retry lands here again without re-running the agent.
    if (ctx.unit.lane == null) await ctx.deps.tickFeature(ctx.unit.projectCwd, ctx.worktree.path, f.id);
    await ctx.commit(f.title, f.id);
    ctx.progress.featuresBuilt = ctx.progress.featuresBuilt.filter((id) => id !== f.id);
    ctx.progress.featuresDone.push(f.id);
    ctx.saveProgress();
  }
  return { outcome: DONE };
});

async function buildFeature(ctx: StepContext, f: UnitFeature): Promise<void> {
  const all = ctx.features;
  const first = ctx.progress.featuresDone.length === 0;
  const plan = all.map((x) => `- ${x.id} ${x.title}${ctx.progress.featuresDone.includes(x.id) ? ' (done)' : ''}`).join('\n');
  const where =
    ctx.unit.lane != null
      ? `lane ${ctx.unit.lane} of the track "${ctx.unit.trackName}" in this worktree (the track's other lanes run
in parallel in worktrees of their own and merge into the track separately; do not edit PROJECT.md,
the factory ticks each feature when this lane merges into the track), one feature at a time,`
      : `the track "${ctx.unit.trackName}" in this worktree, one feature at a time,`;
  const intro = `You are working ${where}
in this order:
${plan}

Do only the feature named below now; the next ones come after it is committed.

`;
  await ctx.agent({
    prompt: `${intro}${implementPrompt(f)}`,
    // The conversation already holds the track; it needs only the next feature.
    resumePrompt: first ? undefined : `${f.id} is next.\n\n${implementPrompt(f)}`,
    work: true,
    access: 'write',
    featureId: f.id,
  });
}

registerStepHandler('verify', async (ctx) => {
  const commands = ctx.deps.verifyCommands(ctx.worktree.path);
  delete ctx.progress.notes.verify;
  for (const command of commands) {
    const result = await ctx.deps.runCommand(ctx.worktree.path, command, {
      timeoutMs: ctx.deps.stepTimeoutMs(),
      signal: ctx.signal,
    });
    if (!result.ok) {
      ctx.progress.notes.verify = `$ ${command}\n${result.output}`;
      return { outcome: 'fail' };
    }
  }
  return { outcome: 'pass' };
});

/**
 * The balanced `{…}` starting at `start` (strings and escapes respected), or
 * null when it never closes. Findings are objects now, so a flat-brace match
 * no longer finds the verdict.
 */
function balancedObject(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/**
 * The verdict a self-review ends with: the last `{"verdict": …}` object in its
 * reply. Findings in the structured shape keep their severity and title; an old
 * reply's bare strings, or a finding with no severity, read as `important`.
 */
export function parseVerdict(text: string): { verdict: 'pass' | 'changes'; findings: FactoryCheckFinding[] } | null {
  // The object around each `"verdict"` key, last first, in any key order: walk back to
  // the few `{` before the key (bounded, so a long reply stays linear) and keep the first
  // that parses with a verdict in it.
  const keys = [...text.matchAll(/"verdict"\s*:/g)].map((m) => m.index);
  const starts: number[] = [];
  for (const key of keys.reverse()) {
    let at = key;
    for (let tries = 0; tries < 64; tries++) {
      at = text.lastIndexOf('{', at - 1);
      if (at < 0) break;
      starts.push(at);
    }
  }
  for (const start of starts) {
    const candidate = balancedObject(text, start);
    if (!candidate) continue;
    try {
      const j = JSON.parse(candidate) as { verdict?: unknown; findings?: unknown };
      if (j.verdict !== 'pass' && j.verdict !== 'changes') continue;
      const findings = Array.isArray(j.findings)
        ? j.findings.map(normaliseFinding).filter((f): f is FactoryCheckFinding => f !== null)
        : [];
      return { verdict: j.verdict, findings };
    } catch {
      // Not JSON after all; try an earlier one.
    }
  }
  return null;
}

const SELF_REVIEW_SHAPE = `{"verdict": "pass" | "changes", "findings": [{"severity": "critical" | "important" | "nice", "title": "<a few words naming the problem>", "file": "src/x.ts", "line": 42, "detail": "<what is wrong and what to do>"}]}`;

registerStepHandler('self-review', async (ctx) => {
  const specs = ctx.features.map((f) => `- ${f.id} ${f.title}: ${f.spec ?? 'no spec'}`).join('\n');
  const failed = ctx.progress.notes.verify ? `\nThe project's checks failed:\n${ctx.progress.notes.verify}\n` : '';
  const result = await ctx.agent({
    work: false,
    access: 'read',
    prompt: `Review the work on this branch against its spec before anyone else sees it.
Read the diff with \`git diff ${ctx.worktree.baseBranch}...HEAD\`.
Features:
${specs}
${failed}
Check that each spec is met, that the code fits the codebase (reuses what exists, adds no
dependency) and that tests cover it. Only real problems; no style nits. Do not edit files.

End with one line of JSON:
${SELF_REVIEW_SHAPE}
"critical": broken or unsafe; "important": a spec point missed or a real defect; "nice": worth
doing but not a reason to send the work back. Use "changes" only for a critical or important
finding. "line" is null when there is none.`,
  });
  const verdict = parseVerdict(result.result);
  if (!verdict) {
    // A review that gave no verdict found nothing it would stand behind; the
    // summary and the reviewer still see the diff.
    ctx.progress.notes['self-review'] = 'self-review gave no verdict';
    return { outcome: 'pass' };
  }
  ctx.recordCheck({ verdict: verdict.verdict, findings: verdict.findings, sessionId: result.sessionId ?? null });
  if (verdict.verdict === 'changes') {
    ctx.progress.notes['self-review'] = verdict.findings.map((x) => `- ${formatFinding(x)}`).join('\n') || '- (no detail given)';
    return { outcome: 'changes' };
  }
  delete ctx.progress.notes['self-review'];
  return { outcome: 'pass' };
});

registerStepHandler('fix', async (ctx) => {
  const parts: string[] = [];
  if (ctx.progress.outcomes.verify === 'fail' && ctx.progress.notes.verify) {
    parts.push(`The project's checks fail:\n${ctx.progress.notes.verify}`);
  }
  if (ctx.progress.outcomes['self-review'] === 'changes' && ctx.progress.notes['self-review']) {
    parts.push(`A review of your branch found:\n${ctx.progress.notes['self-review']}`);
  }
  const prompt = `${parts.join('\n\n')}

Fix these, re-run the tests and lint, and stay inside the spec. ${NO_COMMIT}`;
  await ctx.agent({ prompt, work: true, access: 'write' });
  await ctx.commit(`fix: ${ctx.unit.isTrack ? ctx.unit.trackName : ctx.features[0].title}`);
  return { outcome: DONE };
});

registerStepHandler('summary', async (ctx) => {
  const sections = ctx.features.map((f) => `### ${f.id} ${f.title}`).join('\n');
  // Shaping's choices are assumptions too: the reviewer reads them from this page.
  const shaped = ctx.progress.notes.shape
    ? `\nList these, made while shaping the item, under Assumptions as well:\n${ctx.progress.notes.shape}\n`
    : '';
  const mockup = ctx.unit.isTrack ? '' : mockupReference(ctx.progress, ctx.unit.projectCwd, ctx.features[0].id);
  const mockupNote = mockup
    ? `\n${mockup}\nAdd "## Mockup" with that path and every place the change departs from it.\n`
    : '';
  const result = await ctx.agent({
    work: true,
    access: 'read',
    prompt: `Write the summary page a reviewer reads instead of the whole diff. Reply with ONLY
its markdown:

## What changed
## Checks run (commands and results)
${sections}
## Assumptions (decisions you made instead of asking)
${shaped}${mockupNote}
Base it on \`git diff ${ctx.worktree.baseBranch}...HEAD\` and what you did. Do not edit files.`,
  });
  ctx.progress.notes.summary = ctx.deps.writeSummary(ctx.unit.projectCwd, ctx.unit.unitId, result.result);
  return { outcome: DONE };
});

// 'review', 'review-fix', 'track-features-reviewed' and 'next-feature': review-step.ts.

// A lane merges into its track branch as an `item` entry (the queue merges it in the
// track worktree, re-verifies and ticks its features there); a whole track lands.
registerStepHandler('merge', async (ctx) => ({
  handoff: {
    projectCwd: ctx.unit.projectCwd,
    kind: ctx.unit.isTrack && ctx.unit.lane == null ? 'track' : 'item',
    branch: ctx.worktree.branch,
    worktreePath: ctx.worktree.path,
    baseBranch: ctx.worktree.baseBranch,
    featureIds: [...ctx.unit.featureIds],
    ...(ctx.unit.isTrack ? { trackName: ctx.unit.trackName } : {}),
  },
}));
