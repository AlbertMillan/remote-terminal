import type { ClaudeRunResult } from '../agent/claude-run.js';
import type { EngineDeps, UnitFeature, UnitRef, UnitWorktree } from './deps.js';
import type { MergeEntry } from './merge-sink.js';
import { DONE, type Progress, type WorkflowStep } from './templates.js';
import { DISCOVERED_INSTRUCTION, type DiscoveredWork } from './triage.js';
import { mockupReference } from './mockup-files.js';
import { formatFinding, latestCheckResult, normaliseFinding, type FactoryCheckFinding, type FactoryCheckResult } from './check-results.js';
import { factoryRunSettings } from './run-settings.js';
import { getIntake } from './intake-store.js';
import { attachmentsBlock } from './attachments.js';
import { detailBlock, withMergedFindings } from './report.js';
import { isSmallRun } from './small-item.js';
import { getRunState } from './run-state.js';
import { isShutdownCode, ShutdownKillError } from './parks.js';
import { FactoryPausedError, isFactoryPaused } from './pause.js';
import { buildHandoff, HANDOFF_FILE, notesFile, notesFromReply, NOTES_INSTRUCTION } from './handoff.js';
import {
  blockingLines,
  blockingReports,
  buildBrief,
  fixReportInstruction,
  hasReportHeadings,
  mergeFixReport,
  openCriteria,
  parseReport,
  readFeatureSpec,
  splitFeatureReports,
  recordBuildReport,
  reportInstruction,
  REPORT_GATE_NOTE,
  REPORT_GATE_REASON,
  type Criterion,
} from './build-report.js';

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
  /**
   * With `work`: start a new conversation even when the unit has one, and make it
   * the unit's working session from here on. `prompt` must carry everything the
   * step needs (a handoff), since nothing before it is in the context. A resume
   * of a session gone cold (Settings → Factory, coldResumeAfterMinutes) is
   * turned into this too.
   */
  fresh?: boolean;
  /** The model for this run, over the unit's tier (summary's Settings → Factory model). */
  model?: string;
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
   * check compares with the step's previous round. Never fails on its bookkeeping;
   * like `agent`, `commit` and `saveProgress` it throws RunAbortedError once a newer
   * run holds the unit (runner.ts `supplanted`): let it through.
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
       * taking the next step: it now waits on something (shaping's dependency
       * check) and is claimed again once that is done.
       */
      requeue?: string;
    }
  /** Stop for the user; the step is taken again once they release the unit. */
  | { park: string }
  /** Hand the unit to the merge sink and let go of it. */
  | { handoff: MergeEntry }
  /**
   * Terminal: nothing needs changing (shaping, shape-step.ts). The runner closes
   * the unit's items as done with `resolved` as their note, takes no further
   * step and queues no merge.
   */
  | { resolved: string; discovered?: DiscoveredWork[] };

export type StepHandler = (ctx: StepContext) => Promise<StepResult>;

const handlers = new Map<string, StepHandler>();

export function registerStepHandler(name: string, handler: StepHandler): void {
  handlers.set(name, handler);
}

export function stepHandler(name: string): StepHandler | null {
  return handlers.get(name) ?? null;
}

// ---------------------------------------------------------------------------

const NO_COMMIT = 'Do not commit; the factory commits your work.';

/**
 * A build run's prompt: the structured brief (build-report.ts) with its numbered
 * criteria, and the report it must end with, which recordReport() parses.
 */
function implementPrompt(ctx: StepContext, f: UnitFeature, context = '', requirements: string[] = []): { prompt: string; criteria: Criterion[] } {
  const { text, criteria } = buildBrief({
    feature: f,
    specText: readFeatureSpec(ctx.unit.projectCwd, ctx.worktree.path, f),
    verifyCommands: ctx.deps.verifyCommands(ctx.worktree.path),
    context,
    requirements,
  });
  const prompt = `Implement feature ${f.id}: ${f.title}

${text}

${DISCOVERED_INSTRUCTION}

${reportInstruction(criteria)}`;
  return { prompt, criteria };
}

/** Parse a build run's reply against its brief and store it (the merge gate reads it). */
function recordReport(ctx: StepContext, f: UnitFeature, criteria: Criterion[], result: ClaudeRunResult): void {
  recordBuildReport(ctx.unit.projectCwd, ctx.unit.unitId, {
    step: ctx.step.id,
    featureId: f.id,
    sessionId: result.sessionId,
    report: parseReport(result.result, criteria),
  }, ctx.deps.now());
}

// 'shape': shape-step.ts.

registerStepHandler('implement', async (ctx) => {
  const f = ctx.features[0];
  // An approved mockup (mockup-step.ts) is binding: implement follows it.
  const mockup = mockupReference(ctx.progress, ctx.unit.projectCwd, f.id);
  // A small item skipped shaping (small-item.ts): the request's requirements, images and
  // what was reported, which shaping would have read, are its brief.
  let requirements: string[] = [];
  let images = '';
  let reported = '';
  if (isSmallRun(ctx.progress) && !f.spec) {
    const intake = getIntake(ctx.unit.projectCwd, f.id);
    requirements = intake?.requirements ?? [];
    images = attachmentsBlock(intake?.attachments ?? [], 'The request attaches these images');
    reported = detailBlock(withMergedFindings(intake));
  }
  const brief = implementPrompt(ctx, f, [mockup, reported, images].filter((s) => s.trim()).join('\n'), requirements);
  const result = await ctx.agent({ prompt: brief.prompt, work: true, access: 'write', featureId: f.id });
  recordReport(ctx, f, brief.criteria, result);
  // Its assumptions, for the summary, which runs fresh.
  // Written even when empty: a file left by an earlier send of the unit must not pass for this run's.
  ctx.deps.writeUnitFile?.(ctx.unit.projectCwd, ctx.unit.unitId, notesFile(f.id), notesFromReply(result.result) ?? '');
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
    // The runner checks Pause between steps only, and the whole track is this one step.
    // The feature before is committed, so nothing was cut short (`current`).
    if (isFactoryPaused()) {
      ctx.progress.current = null;
      throw new FactoryPausedError();
    }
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

/**
 * `progress.notes` key: the feature the unit's working session was started for. A
 * feature cut short resumes its own session (the work in progress is in it); any
 * other starts fresh from a handoff (handoff.ts) instead of the whole track's history.
 */
export const SESSION_FEATURE_NOTE = 'session-feature';

async function buildFeature(ctx: StepContext, f: UnitFeature): Promise<void> {
  const all = ctx.features;
  const done = ctx.progress.featuresDone;
  const plan = all.map((x) => `- ${x.id} ${x.title}${done.includes(x.id) ? ' (done)' : ''}`).join('\n');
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
  const { projectCwd, unitId } = ctx.unit;
  const previousId = done[done.length - 1];
  const previous = previousId ? (all.find((x) => x.id === previousId) ?? { id: previousId, title: previousId, spec: null }) : null;
  let handoff = '';
  if (previous) {
    const diffStat = (await ctx.deps.diffStat?.(ctx.worktree.path, ctx.worktree.baseBranch)) ?? '';
    handoff = buildHandoff({
      feature: f,
      all,
      done,
      baseBranch: ctx.worktree.baseBranch,
      diffStat,
      previousNotes: ctx.deps.readUnitFile?.(projectCwd, unitId, notesFile(previous.id)) ?? null,
      previousFeature: previous,
    });
  }
  const continuing = ctx.progress.notes[SESSION_FEATURE_NOTE] === f.id;
  const brief = implementPrompt(ctx, f);
  const prompt = `${intro}${handoff ? `${handoff}\n\n` : ''}${brief.prompt}\n\n${NOTES_INSTRUCTION}`;
  if (!continuing) {
    ctx.progress.notes[SESSION_FEATURE_NOTE] = f.id;
    ctx.saveProgress();
    ctx.deps.writeUnitFile?.(projectCwd, unitId, HANDOFF_FILE, prompt);
  }
  const result = await ctx.agent({
    prompt,
    // Cut short: its own session already holds this feature and its work so far.
    resumePrompt: `Carry on with ${f.id}.\n\n${brief.prompt}\n\n${NOTES_INSTRUCTION}`,
    fresh: !continuing,
    work: true,
    access: 'write',
    featureId: f.id,
  });
  recordReport(ctx, f, brief.criteria, result);
  // Written even when empty: a file left by an earlier send of the track (its run state is
  // deleted on send, the prompt folder is not) must never reach the next feature's handoff.
  ctx.deps.writeUnitFile?.(projectCwd, unitId, notesFile(f.id), notesFromReply(result.result) ?? '');
}

registerStepHandler('verify', async (ctx) => {
  const commands = ctx.deps.verifyCommands(ctx.worktree.path);
  delete ctx.progress.notes.verify;
  for (const command of commands) {
    const result = await ctx.deps.runCommand(ctx.worktree.path, command, {
      timeoutMs: ctx.deps.stepTimeoutMs(),
      signal: ctx.signal,
    });
    // Killed by a logoff or shutdown (cargo's 0x40010004, review B4): not the code's
    // failure. The runner requeues the unit and verify runs again.
    if (!result.ok && isShutdownCode(result.code)) throw new ShutdownKillError(result.code, `verify: ${command}`);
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

/** `progress.notes` key: the fix attempt (`<step>:<fixRounds>`) the working session was started for. */
export const SESSION_FIX_NOTE = 'session-fix';

/**
 * A check's findings as prompt lines, from its stored result (check-results.ts) for
 * this unit's run state and feature; `fallback` (the step's note) when none is
 * stored, as for a unit whose check ran before results were recorded.
 */
export function checkFindings(ctx: StepContext, checkStep: string, fallback: string | undefined): string | null {
  const since = getRunState(ctx.unit.projectCwd, ctx.unit.unitId)?.createdAt;
  const result = latestCheckResult(ctx.unit.projectCwd, ctx.unit.unitId, checkStep, unitFeatureOf(ctx.unit, ctx.progress), since);
  if (result && result.verdict === 'changes' && result.findings.length > 0) {
    return result.findings.map((f) => `- ${formatFinding(f)}`).join('\n');
  }
  return fallback?.trim() || null;
}

/**
 * Fix and review-fix run fresh (project/factory-fresh-handoffs.md, f-0eoa5c): the
 * findings and the current diff, not the build's conversation, which by then held
 * every feature (531–586k tokens of context measured on one fix). The session it
 * starts becomes the unit's working one. A fix cut short resumes its own session:
 * its edits so far are there.
 */
export async function runFix(ctx: StepContext, findings: string[], commitMessage: string): Promise<void> {
  const base = ctx.worktree.baseBranch;
  const what = ctx.unit.isTrack
    ? `the track "${ctx.unit.trackName}"${ctx.unit.lane != null ? ` (lane ${ctx.unit.lane})` : ''}`
    : `feature ${ctx.features[0].id}: ${ctx.features[0].title}`;
  const specs = ctx.features.map((f) => `- ${f.id} ${f.title}: ${f.spec ?? 'no spec; the title is the brief'}`).join('\n');
  const diffStat = ((await ctx.deps.diffStat?.(ctx.worktree.path, base)) ?? '').trim();
  const prompt = `You are fixing ${what} in this worktree, in a fresh session: the work was built by
earlier sessions and is committed on this branch. Specs (read the parts the findings touch):
${specs}

Changed since the base (\`git diff --stat ${base}...HEAD\`):
${diffStat || '(nothing)'}

Read \`git diff ${base}...HEAD -- <file>\` for each file the findings name before you change it.

${findings.join('\n\n')}

Fix these, re-run the tests and lint, and stay inside the spec. ${NO_COMMIT}`;
  // A blocking build report stays the feature's newest until a later run reports on
  // it: ask this run for one, so a fix that closes the criteria clears the gate.
  const since = getRunState(ctx.unit.projectCwd, ctx.unit.unitId)?.createdAt;
  const blocking = blockingReports(ctx.unit.projectCwd, ctx.unit.unitId, ctx.unit.featureIds, since);
  const reportAsk = blocking.length > 0 ? `\n\n${fixReportInstruction(blocking)}` : '';
  const attempt = `${ctx.step.id}:${ctx.progress.fixRounds}`;
  const continuing = ctx.progress.notes[SESSION_FIX_NOTE] === attempt;
  if (!continuing) {
    ctx.progress.notes[SESSION_FIX_NOTE] = attempt;
    ctx.saveProgress();
    ctx.deps.writeUnitFile?.(ctx.unit.projectCwd, ctx.unit.unitId, HANDOFF_FILE, prompt);
  }
  const result = await ctx.agent({
    prompt: prompt + reportAsk,
    resumePrompt: `Carry on with the fix.\n\n${findings.join('\n\n')}\n\nFix these, re-run the tests and lint, and stay inside the spec. ${NO_COMMIT}${reportAsk}`,
    fresh: !continuing,
    work: true,
    access: 'write',
  });
  if (blocking.length > 0) {
    const chunks = splitFeatureReports(result.result, blocking.map((r) => r.featureId ?? ''));
    // A reply with headings that reach no feature is not "no report": it may list open work.
    const unreported = hasReportHeadings(result.result) ? [] : blocking.map((r) => r.featureId ?? '');
    for (const r of blocking) {
      const chunk = chunks.get(r.featureId ?? '') ?? '';
      const merged = mergeFixReport(r, chunk);
      recordBuildReport(ctx.unit.projectCwd, ctx.unit.unitId, {
        step: ctx.step.id,
        featureId: r.featureId,
        sessionId: result.sessionId,
        report: merged,
      }, ctx.deps.now());
    }
    // The fix reply had no report at all: the merge step clears these only if verify passes.
    if (unreported.length) ctx.progress.notes[FIX_UNREPORTED_NOTE] = unreported.join(',');
    else delete ctx.progress.notes[FIX_UNREPORTED_NOTE];
    ctx.saveProgress();
  }
  await ctx.commit(commitMessage);
}

registerStepHandler('fix', async (ctx) => {
  const parts: string[] = [];
  if (ctx.progress.outcomes.verify === 'fail' && ctx.progress.notes.verify) {
    parts.push(`The project's checks fail:\n${ctx.progress.notes.verify}`);
  }
  if (ctx.progress.outcomes['self-review'] === 'changes') {
    const found = checkFindings(ctx, 'self-review', ctx.progress.notes['self-review']);
    if (found) parts.push(`A review of the branch found:\n${found}`);
  }
  await runFix(ctx, parts, `fix: ${ctx.unit.isTrack ? ctx.unit.trackName : ctx.features[0].title}`);
  return { outcome: DONE };
});

/**
 * The summary runs fresh, never in the working session: it is written from the diff,
 * the specs, the checks' outcomes and the notes each build left (handoff.ts), on
 * Settings → Factory's summary model (Sonnet by default) rather than the build's.
 * Resuming put the whole build conversation (hundreds of thousands of tokens on a
 * track) into a run that only has to describe its result.
 */
registerStepHandler('summary', async (ctx) => {
  const { projectCwd, unitId } = ctx.unit;
  const base = ctx.worktree.baseBranch;
  const sections = ctx.features.map((f) => `### ${f.id} ${f.title}`).join('\n');
  const specs = ctx.features.map((f) => `- ${f.id} ${f.title}: ${f.spec ?? 'no spec; the title is the brief'}`).join('\n');
  // Shaping's choices are assumptions too: the reviewer reads them from this page.
  const shaped = ctx.progress.notes.shape
    ? `\nList these, made while shaping the item, under Assumptions as well:\n${ctx.progress.notes.shape}\n`
    : '';
  const mockup = ctx.unit.isTrack ? '' : mockupReference(ctx.progress, projectCwd, ctx.features[0].id);
  const mockupNote = mockup
    ? `\n${mockup}\nAdd "## Mockup" with that path and every place the change departs from it.\n`
    : '';
  const commands = ctx.deps.verifyCommands(ctx.worktree.path);
  const fixLoops = (ctx.progress.loops.fix ?? 0) + (ctx.progress.loops['review-fix'] ?? 0);
  const checks = [
    commands.length
      ? `The project's checks (${commands.map((c) => `\`${c}\``).join(', ')}) last ${
          ctx.progress.outcomes.verify === 'fail' ? 'FAILED' : ctx.progress.outcomes.verify ? 'passed' : 'did not run'
        }.`
      : 'The project declares no check commands.',
    ctx.progress.notes.verify ? `Their last failing output:\n${ctx.progress.notes.verify}` : '',
    ctx.progress.notes['self-review'] ? `The self-review last raised:\n${ctx.progress.notes['self-review']}` : '',
    fixLoops > 0 ? `Fix rounds run so far: ${fixLoops}.` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const built = ctx.features
    .map((f) => {
      const notes = ctx.deps.readUnitFile?.(projectCwd, unitId, notesFile(f.id));
      return notes ? `#### ${f.id} ${f.title}\n${notes.trim()}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
  const result = await ctx.agent({
    work: false,
    access: 'read',
    model: factoryRunSettings().summaryModel,
    prompt: `Write the summary page a reviewer reads instead of the whole diff. The work on this branch
was built by other sessions: read it rather than recall it.

Read the diff with \`git diff ${base}...HEAD\` (\`git diff --stat ${base}...HEAD\` first) and the specs:
${specs}

${checks}
${built ? `\nWhat the builders noted while working (their decisions and assumptions):\n${built}\n` : ''}
Reply with ONLY the page's markdown:

## What changed
## Checks run (commands and results)
${sections}
## Assumptions (decisions the builders made instead of asking)
${shaped}${mockupNote}
Report the checks from what is stated above; do not run the tests or checks again. Do not edit files.`,
  });
  ctx.progress.notes.summary = ctx.deps.writeSummary(projectCwd, unitId, result.result);
  return { outcome: DONE };
});

// 'review', 'review-fix', 'track-features-reviewed' and 'next-feature': review-step.ts.

// A lane merges into its track branch as an `item` entry (the queue merges it in the
// track worktree, re-verifies and ticks its features there); a whole track lands.
registerStepHandler('merge', async (ctx) => {
  applyVerifyFallback(ctx);
  const held = reportGate(ctx);
  if (held) return { park: held };
  return {
    handoff: {
      projectCwd: ctx.unit.projectCwd,
      kind: ctx.unit.isTrack && ctx.unit.lane == null ? 'track' : 'item',
      branch: ctx.worktree.branch,
      worktreePath: ctx.worktree.path,
      baseBranch: ctx.worktree.baseBranch,
      featureIds: [...ctx.unit.featureIds],
      ...(ctx.unit.isTrack ? { trackName: ctx.unit.trackName } : {}),
    },
  };
});

export { REPORT_GATE_NOTE };

const FIX_UNREPORTED_NOTE = 'fix-unreported';

/**
 * Fallback: a fix run that returned no parseable report, followed by passing checks
 * (verify runs after the fix, so this is judged at the merge step), records a
 * non-blocking report for the feature. Failed or never-run checks leave it blocking.
 * Older reports are never edited.
 */
function applyVerifyFallback(ctx: StepContext): void {
  const raw = ctx.progress.notes[FIX_UNREPORTED_NOTE];
  if (!raw) return;
  if (ctx.progress.outcomes.verify !== 'pass') return;
  // No checks configured means verify passes vacuously: nothing named by the report ran.
  if (ctx.deps.verifyCommands(ctx.worktree.path).length === 0) return;
  delete ctx.progress.notes[FIX_UNREPORTED_NOTE];
  ctx.saveProgress();
  const since = getRunState(ctx.unit.projectCwd, ctx.unit.unitId)?.createdAt;
  const ids = new Set(raw.split(','));
  for (const r of blockingReports(ctx.unit.projectCwd, ctx.unit.unitId, ctx.unit.featureIds, since)) {
    if (!ids.has(r.featureId ?? '')) continue;
    recordBuildReport(ctx.unit.projectCwd, ctx.unit.unitId, {
      step: ctx.step.id,
      featureId: r.featureId,
      sessionId: null,
      report: {
        closed: r.closed,
        openNote: r.openNote,
        toReview: r.toReview,
        summary: 'The fix run sent no report; the unit\'s checks pass after it.',
        openBlocking: [],
        missingHeadings: [],
        criteria: r.criteria.map((c) => (c.status === 'unanswered' || c.status === 'open-blocking' ? { ...c, status: 'unverified' as const } : c)),
        unverified: [
          ...r.unverified,
          ...openCriteria(r).map((c) => ({ text: `${c.id}: ${c.text} (no report; checks pass)`, criterion: c.id })),
          ...r.openBlocking.filter((i) => !i.criterion).map((i) => ({ text: `${i.text} (no report; checks pass)`, criterion: null })),
        ],
        blocking: false,
      },
    }, ctx.deps.now());
  }
}

/**
 * Why the merge waits for the user: a feature's newest build report in this run
 * state is blocking (build-report.ts). Released, the same reports pass: the user
 * has read them and decided. A newer blocking report (a rebuild) parks again.
 */
export function reportGate(ctx: StepContext): string | null {
  const since = getRunState(ctx.unit.projectCwd, ctx.unit.unitId)?.createdAt;
  const blocking = blockingReports(ctx.unit.projectCwd, ctx.unit.unitId, ctx.unit.featureIds, since);
  if (blocking.length === 0) return null;
  const seen = blocking.map((r) => r.id).join(',');
  if (ctx.progress.notes[REPORT_GATE_NOTE] === seen) return null;
  ctx.progress.notes[REPORT_GATE_NOTE] = seen;
  ctx.saveProgress();
  const lines = blocking.flatMap((r) => blockingLines(r).map((l) => `${r.featureId}: ${l}`));
  const shown = lines.slice(0, 6).join('; ') + (lines.length > 6 ? `; … (${lines.length} in all)` : '');
  return `${REPORT_GATE_REASON} (${shown}); release to merge anyway`;
}
