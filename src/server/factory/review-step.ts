import { join, posix } from 'path';
import { commandsDir, projectAccount } from '../accounts.js';
import { git } from '../utils/git.js';
import { createLogger } from '../utils/logger.js';
import { loadReviewCriteria } from './review-criteria.js';
import { designDecisions, readFeatureSpec } from './build-report.js';
import { countChangedLines, countsTowardDiff, isSensitivePath, type ChangedFile } from './diff-rules.js';
import { unitJobId, type UnitFeature } from './deps.js';
import { factoryLaneSettings, factoryReviewSettings, type FactoryReviewSettings } from './review-settings.js';
import {
  checkFindings,
  registerStepHandler,
  runFix,
  optionalFeature,
  REVIEW_FEATURE_NOTE,
  stepHandler,
  unitFeatureOf,
  type StepContext,
  type StepResult,
} from './steps.js';
import { getItem } from './store.js';
import { listIntake } from './intake-store.js';
import { detailBlock, withMergedFindings } from './report.js';
import { REVIEWER_MODEL } from './run-settings.js';
import { laneRunStates, parseUnitId } from './run-state.js';
import { mockupReference } from './mockup-files.js';
import { DONE, FIX_LOOP_MAX, type Progress } from './templates.js';
import { normaliseFinding, titleFrom, type FactoryCheckFinding, type FactoryCheckSeverity } from './check-results.js';
import type { ReviewGranularity } from './types.js';
import { MAX_DISCOVERED_PER_STEP, type DiscoveredWork } from './triage.js';

const logger = createLogger('factory-review');

/**
 * The reviewer agent (project/code-factory.md, "The review gate is an agent by
 * default, configurable"; Settings → Factory in review-settings.ts).
 *
 * A read-only Opus run reviews the unit's diff against its base: the spec, fit
 * with the codebase, the checks, and the user's own /code-review standard. It
 * answers with a JSON verdict, parsed strictly; anything else is NOT approved
 * and waits for the user. `changes` goes to `review-fix` and back through
 * verify (the template's loop, FIX_LOOP_MAX times); past that it escalates.
 * An approval moves on to merge unless the mode is `agent-escalate` and an
 * escalation rule matches, which parks the unit with the reasons and verdict.
 *
 * The rules are judged on facts read from git, which the reviewer's own escalation
 * facts only add to. The assumptions rule is the exception: every summary page lists
 * assumptions, most of them routine, so only the ones the reviewer calls material count.
 */

// ---------------------------------------------------------------------------
// The verdict

export interface ReviewFinding {
  file: string;
  line: number | null;
  issue: string;
  /** Missing or unknown in the reply: `important` (an older reply has none). */
  severity: FactoryCheckSeverity;
  /** Missing in the reply: the issue's first sentence. */
  title: string;
}

/**
 * The follow-ups an approve leaves (project/review-follow-ups.md, f-kioqfw):
 * its non-critical findings, filed into triage as `review` work so they are
 * not lost in a note nobody reads after the merge. At most
 * MAX_DISCOVERED_PER_STEP (the runner's cap), `important` ones first; a
 * re-run files nothing twice (Inbox titles). `runId` is the reviewer's run.
 */
export function approvedFollowups(verdict: ReviewVerdict, runId: string | null): DiscoveredWork[] {
  if (verdict.verdict !== 'approve') return [];
  const rank = (f: ReviewFinding) => (f.severity === 'important' ? 0 : 1);
  return verdict.findings
    .filter((f) => f.severity !== 'critical' && f.title.trim())
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, MAX_DISCOVERED_PER_STEP)
    .map((f) => ({
      title: f.title.replace(/\s+/g, ' ').trim().slice(0, 200),
      detail: f.issue.slice(0, 2000),
      severity: f.severity,
      ...(f.file.trim() ? { file: f.file.trim().replace(/\\/g, '/') } : {}),
      ...(f.file.trim() && f.line !== null ? { line: f.line } : {}),
      source: 'review' as const,
      ...(runId ? { runId } : {}),
    }));
}

/** A reviewer finding as stored check data (check-results.ts). */
export function reviewFindingToCheck(f: ReviewFinding): FactoryCheckFinding {
  return { severity: f.severity, title: f.title, file: f.file || null, line: f.line, detail: f.issue };
}

/** What the reviewer saw that bears on escalation. */
export interface ReviewerFacts {
  sensitivePaths: boolean;
  newDependencies: string[];
  assumptions: string[];
}

export interface ReviewVerdict {
  verdict: 'approve' | 'changes';
  findings: ReviewFinding[];
  escalation: ReviewerFacts;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function checkVerdict(raw: unknown): ReviewVerdict | null {
  if (!isObject(raw)) return null;
  if (raw.verdict !== 'approve' && raw.verdict !== 'changes') return null;
  if (!Array.isArray(raw.findings)) return null;
  const findings: ReviewFinding[] = [];
  for (const f of raw.findings) {
    if (!isObject(f) || typeof f.file !== 'string' || typeof f.issue !== 'string' || !f.issue.trim()) return null;
    const line = f.line ?? null;
    if (line !== null && !(typeof line === 'number' && Number.isInteger(line) && line > 0)) return null;
    // Severity and title are lenient: an older shape without them is still a verdict.
    const check = normaliseFinding(f);
    findings.push({
      file: f.file,
      line,
      issue: f.issue.trim(),
      severity: check?.severity ?? 'important',
      title: check?.title ?? titleFrom(f.issue.trim()),
    });
  }
  // Changes with nothing to change can't be fixed; an approval may still carry notes.
  if (raw.verdict === 'changes' && findings.length === 0) return null;
  const e = raw.escalation;
  if (!isObject(e) || typeof e.sensitivePaths !== 'boolean' || !isStrings(e.newDependencies) || !isStrings(e.assumptions)) {
    return null;
  }
  return {
    verdict: raw.verdict,
    findings,
    escalation: { sensitivePaths: e.sensitivePaths, newDependencies: e.newDependencies, assumptions: e.assumptions },
  };
}

/**
 * Where the balanced `{…}` that closes `text` starts, or -1. Scanned backwards from
 * the final brace, outside any string there, so braces and quotes in the prose
 * before the object don't affect it and braces inside its strings don't count.
 */
function closingObjectStart(text: string): number {
  if (!text.endsWith('}')) return -1;
  let depth = 0;
  let inString = false;
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text[i];
    if (c === '"') {
      let slashes = 0;
      while (text[i - 1 - slashes] === '\\') slashes++;
      if (slashes % 2 === 0) inString = !inString;
    } else if (inString) {
      continue;
    } else if (c === '}') {
      depth++;
    } else if (c === '{' && --depth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * The reviewer's verdict, or null. Strict: the reply must end with the JSON object,
 * bare (alone or after prose) or as its last fenced ```json block; an object with
 * anything after it is not the answer. Every field must have its type; a `changes`
 * must name a finding. Never guessed from prose.
 */
export function parseReviewVerdict(text: string): ReviewVerdict | null {
  const tryParse = (s: string): ReviewVerdict | null => {
    try {
      return checkVerdict(JSON.parse(s));
    } catch {
      return null;
    }
  };
  const trimmed = text.trim();
  const start = closingObjectStart(trimmed);
  if (start !== -1) return tryParse(trimmed.slice(start));
  const fences = [...trimmed.matchAll(/```json\s*\n([\s\S]*?)\n```/g)];
  const last = fences[fences.length - 1];
  // Only a fence that closes the reply: a sample shape quoted mid-reply is not the answer.
  if (!last || last.index + last[0].length !== trimmed.length) return null;
  return tryParse(last[1]);
}

export function formatVerdict(v: ReviewVerdict): string {
  const lines = v.findings.map((f) => `- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.issue}`);
  return `Reviewer: ${v.verdict}${lines.length ? `\n${lines.join('\n')}` : ''}`;
}

// ---------------------------------------------------------------------------
// Escalation facts

// The path and size rules live in diff-rules.ts (small-item.ts reads them too).
export { countsTowardDiff, isSensitivePath, countChangedLines };
export type { ChangedFile };

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/** Package names in `after` that no dependency field of `before` names. */
export function addedDependencies(before: string | null, after: string | null): string[] {
  const names = (json: string | null): Set<string> => {
    const out = new Set<string>();
    try {
      const pkg: unknown = json ? JSON.parse(json) : {};
      if (!isObject(pkg)) return out;
      for (const field of DEP_FIELDS) {
        const deps = pkg[field];
        if (isObject(deps)) for (const name of Object.keys(deps)) out.add(name);
      }
    } catch {
      // An unreadable package.json names nothing.
    }
    return out;
  };
  const had = names(before);
  return [...names(after)].filter((n) => !had.has(n));
}

/**
 * The reviewer's material assumptions, without blanks and a "none" written as an entry.
 * The "none" forms are a closed, anchored set: "None of the old sessions…" is a real entry.
 */
export function materialAssumptions(verdict: ReviewVerdict): string[] {
  return verdict.escalation.assumptions
    .map((a) => a.trim())
    .filter((a) => a && !/^\(?(nothing|none(?: material(?: assumptions?)?| made| were made)?|n\/a|no(?: material)? assumptions?(?: made| were made)?)\)?\.?$/i.test(a));
}

/** What the rules read from the worktree. Tests replace it (`setReviewProbe`). */
export interface ReviewProbe {
  /** Files changed between `from` (a branch or commit) and HEAD. */
  changedFiles(worktreePath: string, from: string): Promise<ChangedFile[]>;
  /** A file's content at the merge-base of `from` and HEAD (`side: 'base'`) or at HEAD; null when absent. */
  fileAt(worktreePath: string, from: string, side: 'base' | 'head', path: string): Promise<string | null>;
}

async function mergeBase(worktreePath: string, from: string): Promise<string | null> {
  return (await git(worktreePath, ['merge-base', from, 'HEAD']))?.trim() || null;
}

export const gitReviewProbe: ReviewProbe = {
  async changedFiles(worktreePath, from) {
    const base = await mergeBase(worktreePath, from);
    if (!base) throw new Error(`no common history between ${from} and HEAD`);
    // -z: paths verbatim, never C-quoted (a quoted path would slip past the path rules).
    const out = await git(worktreePath, ['diff', '--numstat', '-z', '--no-renames', base, 'HEAD']);
    if (out === null) throw new Error(`git diff against ${from} failed`);
    return out
      .split('\0')
      .filter((row) => row.trim())
      .map((row) => {
        const [added, deleted, ...rest] = row.split('\t');
        const n = (s: string) => (/^\d+$/.test(s) ? Number(s) : 0);
        return { path: rest.join('\t'), lines: n(added) + n(deleted) };
      });
  },
  async fileAt(worktreePath, from, side, path) {
    const ref = side === 'head' ? 'HEAD' : await mergeBase(worktreePath, from);
    return ref ? git(worktreePath, ['show', `${ref}:${path}`]) : null;
  },
};

let probe: ReviewProbe = gitReviewProbe;

/** Swap the git reads (tests). Returns the one replaced. */
export function setReviewProbe(next: ReviewProbe): ReviewProbe {
  const was = probe;
  probe = next;
  return was;
}

/** Files changed between `from` and HEAD, through the probe in force (small-item.ts measures with it too). */
export function changedFilesSince(worktreePath: string, from: string): Promise<ChangedFile[]> {
  return probe.changedFiles(worktreePath, from);
}

export interface ReviewFacts {
  sensitiveFiles: string[];
  changedLines: number;
  addedDependencies: string[];
  /** Fix loops the unit has run since its features were built (self-review's and the reviewer's). */
  fixLoops: number;
}

export async function gatherFacts(ctx: StepContext, from: string): Promise<ReviewFacts> {
  const files = await probe.changedFiles(ctx.worktree.path, from);
  const added: string[] = [];
  for (const f of files.filter((x) => posix.basename(x.path) === 'package.json')) {
    const before = await probe.fileAt(ctx.worktree.path, from, 'base', f.path);
    const after = await probe.fileAt(ctx.worktree.path, from, 'head', f.path);
    added.push(...addedDependencies(before, after));
  }
  return {
    sensitiveFiles: files.map((f) => f.path).filter(isSensitivePath),
    changedLines: countChangedLines(files),
    addedDependencies: [...new Set(added)],
    fixLoops: (ctx.progress.loops.fix ?? 0) + (ctx.progress.loops['review-fix'] ?? 0),
  };
}

/** Why an approved unit still goes to the user, one reason per enabled rule that matches. */
export function escalationReasons(settings: FactoryReviewSettings, facts: ReviewFacts, verdict: ReviewVerdict): string[] {
  const { rules } = settings;
  const reasons: string[] = [];
  const short = (xs: string[]) => xs.slice(0, 5).join(', ') + (xs.length > 5 ? `, … (${xs.length})` : '');
  if (rules.sensitivePaths && (facts.sensitiveFiles.length > 0 || verdict.escalation.sensitivePaths)) {
    reasons.push(
      facts.sensitiveFiles.length > 0
        ? `touches auth, the access gate, accounts or migrations (${short(facts.sensitiveFiles)})`
        : 'the reviewer says it touches auth, the access gate, accounts or migrations'
    );
  }
  if (rules.largeDiff && facts.changedLines > settings.largeDiffLines) {
    reasons.push(`${facts.changedLines} changed lines (over ${settings.largeDiffLines}, tests, lockfiles and generated files excluded)`);
  }
  if (rules.fixLoops && facts.fixLoops >= FIX_LOOP_MAX) {
    reasons.push(`it took ${facts.fixLoops} fix loops before the reviewer approved`);
  }
  const assumptions = materialAssumptions(verdict);
  if (rules.assumptions && assumptions.length > 0) {
    reasons.push(`it made material assumptions instead of asking: ${short(assumptions)}`);
  }
  const deps = [...new Set([...facts.addedDependencies, ...verdict.escalation.newDependencies])];
  if (rules.newDependency && deps.length > 0) {
    reasons.push(`adds a dependency (${short(deps)})`);
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Granularity

/** A unit's review granularity: its items' override, else the setting. */
export function unitGranularity(ctx: StepContext, settings: FactoryReviewSettings): ReviewGranularity {
  if (!ctx.unit.isTrack) return 'track';
  for (const id of ctx.unit.featureIds) {
    const override = getItem(ctx.unit.projectCwd, id)?.reviewGranularity;
    if (override) return override;
  }
  return settings.granularity;
}

/** Where a per-feature review's diff starts: HEAD before the feature under review was built. */
const REVIEW_BASE = 'review-base';
/** The feature a per-feature round builds and reviews, until `next-feature` moves on. */
const REVIEW_FEATURE = REVIEW_FEATURE_NOTE;
/** The reviewer's last verdict, for `review-fix` and the user. */
const REVIEW_NOTE = 'review';

// ---------------------------------------------------------------------------
// The reviewer run

/** Read-only: it may run git and the tests, and every edit it makes is reverted. */
const REVIEWER_TOOLS = ['Read', 'Glob', 'Grep', 'Bash'];
export { REVIEWER_MODEL };
export const REVIEWER_EFFORT = 'high';

const VERDICT_SHAPE = `{
  "verdict": "approve" | "changes",
  "findings": [{ "severity": "critical" | "important" | "nice", "title": "<a few words naming the problem>", "file": "src/x.ts", "line": 42, "issue": "<the defect and what to do about it>" }],
  "escalation": {
    "sensitivePaths": <true if it touches auth, the access gate, accounts or DB migrations>,
    "newDependencies": ["<package added to a package.json>", …],
    "assumptions": ["<a MATERIAL decision the unit made instead of asking>", …]
  }
}`;

/**
 * `progress.notes` key: every set of changes a person asked for at this unit's reviews, in
 * order, as a JSON array, recorded when the unit is sent back (unit-commands.ts). Unlike
 * ASKED_CHANGES_NOTE, review-fix never clears it: the whole-track review reads it from each
 * lane long after that lane's fix ran.
 */
const REVIEW_REQUESTS_NOTE = 'review-requests';

function reviewRequests(progress: Progress): string[] {
  try {
    const parsed: unknown = JSON.parse(progress.notes[REVIEW_REQUESTS_NOTE] ?? '[]');
    return isStrings(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * `progress.notes` key: every change a person asked for at a review of this unit and
 * review-fix used, oldest first, as a JSON array. Kept for the unit's later reviewers
 * (`next-feature` included), which would otherwise send the departure back as a
 * contradiction. Apart from ASKED_CHANGES_NOTE, which must go once used, or the next
 * review-fix takes it for a new request.
 */
const KEPT_CHANGES_NOTE = 'asked-changes-kept';

function keptChanges(ctx: StepContext): string[] {
  try {
    const kept: unknown = JSON.parse(ctx.progress.notes[KEPT_CHANGES_NOTE] ?? '[]');
    return isStrings(kept) ? kept : [];
  } catch {
    return [];
  }
}

export function recordReviewRequest(progress: Progress, text: string): void {
  progress.notes[REVIEW_REQUESTS_NOTE] = JSON.stringify([...reviewRequests(progress), text]);
}

/**
 * A person sent the unit back for changes, at its review or from a parked merge
 * (unit-commands.ts releaseUnit `changes`, sendBackMerge): what both write into its progress.
 * The caller saves it. A release may come without a note; it still gets its loops back.
 */
export function recordAskedChanges(progress: Progress, text: string | null): void {
  // A person asked for this pass, so it gets both fix steps' loops back: with them spent,
  // review-fix (earlier Send backs count) would park at its cap without running, and so
  // would `fix` if the requested change breaks the verify that follows it.
  progress.loops.fix = 0;
  progress.loops['review-fix'] = 0;
  if (!text) return;
  // review-fix reads the findings from the `review` note when the reviewer stored none, and
  // the person's own (ASKED_CHANGES_NOTE) always, beside whatever the reviewer found.
  // review-fix clears that `review` text once it used the note (it is not the reviewer's verdict).
  progress.notes.review = `${ASKED_CHANGES_PREFIX}${text}`;
  progress.notes[ASKED_CHANGES_NOTE] = text;
  // Kept past review-fix, for the whole-track review of a laned track.
  recordReviewRequest(progress, text);
}

/** The track reviewer's section on what the user asked for at earlier reviews; '' when nothing. */
function requestedChangesSection(ctx: StepContext): string {
  const lanes = laneRunStates(ctx.unit.projectCwd, ctx.unit.trackName)
    .flatMap((s) => {
      const parsed = parseUnitId(s.unitId);
      return parsed?.kind === 'lane' ? [{ lane: parsed.lane, progress: s.progress }] : [];
    })
    .sort((a, b) => a.lane - b.lane);
  const labelled = [
    ...lanes.map((l) => ({ label: `At lane ${l.lane}'s review`, progress: l.progress })),
    { label: "At the whole track's review", progress: ctx.progress },
  ].flatMap(({ label, progress }) => reviewRequests(progress).map((text) => `- ${label}:\n  ${text.replace(/\n/g, '\n  ')}`));
  if (labelled.length === 0) return '';
  return `
=== CHANGES THE USER ASKED FOR ===
The user asked for these changes when sending work back at a review. Work done to satisfy
them is not a contradiction of the spec.
${labelled.join('\n')}
=== END CHANGES THE USER ASKED FOR ===
`;
}

function keepChanges(ctx: StepContext, asked: string): void {
  // The same request again moves to the end: listed once, and it is the latest word.
  ctx.progress.notes[KEPT_CHANGES_NOTE] = JSON.stringify([...keptChanges(ctx).filter((t) => t !== asked), asked]);
}

function requestedChanges(ctx: StepContext): string {
  const kept = keptChanges(ctx);
  if (kept.length === 0) return '';
  return `
=== CHANGES THE USER REQUESTED AT AN EARLIER REVIEW ===
The user sent this work back with the requests below, oldest first; where two conflict, the
later one wins. A departure from the spec or its design decisions that they call for is not a
contradiction. Check that the requested changes were actually made.
${kept.map((text, i) => `Request ${i + 1}:\n${text}`).join('\n\n')}
=== END REQUESTED CHANGES ===
`;
}

/** What was reported for each reviewed item that had duplicates merged into it; '' when none had. */
function mergedFindingsSection(ctx: StepContext, reviewed: UnitFeature[]): string {
  const rows = listIntake(ctx.unit.projectCwd, reviewed.map((f) => f.id));
  return reviewed
    .flatMap((f) => {
      const row = rows.get(f.id);
      if (!row?.mergedSources.some((r) => r.finding)) return [];
      return [`\n${f.id} had duplicates merged into it in triage: check that the work covers every finding below.${detailBlock(withMergedFindings(row))}`];
    })
    .join('');
}

function reviewerPrompt(ctx: StepContext, from: string, reviewed: UnitFeature[], requested: string): string {
  const { criteria } = loadReviewCriteria(join(commandsDir(projectAccount(ctx.unit.projectCwd)), 'code-review.md'));
  const specs = reviewed
    .map((f) => `- ${f.id} ${f.title}: ${f.spec ? `spec ${f.spec} (read it; it is approved)` : 'no spec; the title is the brief'}`)
    .join('\n');
  const decided = reviewed
    .map((f) => ({ id: f.id, list: designDecisions(readFeatureSpec(ctx.unit.projectCwd, ctx.worktree.path, f), f.id) }))
    .filter((d) => d.list.length > 0)
    .map((d) => `${d.id}:\n${d.list.map((x) => `- ${x}`).join('\n')}`)
    .join('\n');
  const decisions = decided ? `\nDesign decisions of the approved specs, which bind this work:\n${decided}\n` : '';
  const verify = ctx.progress.outcomes.verify ?? (ctx.progress.skipped.includes('verify') ? 'skipped' : 'not run');
  const checks = ctx.progress.notes.verify ? `${verify}; last failing output:\n${ctx.progress.notes.verify}` : verify;
  const summary = ctx.progress.notes.summary ? `The unit's summary page is ${ctx.progress.notes.summary}; read it first.` : 'The unit wrote no summary page.';
  const self = ctx.progress.notes['self-review'] ? `\nIts self-review last raised:\n${ctx.progress.notes['self-review']}\n` : '';
  const mockup = ctx.unit.isTrack ? '' : mockupReference(ctx.progress, ctx.unit.projectCwd, ctx.features[0].id);
  return `You are the reviewer who decides whether this work merges. Review the change on this
branch: \`git diff ${from}...HEAD\` (run it; read the files it touches as needed).

Under review:
${specs}
${decisions}${mergedFindingsSection(ctx, reviewed)}${requestedChanges(ctx)}
${summary}${mockup ? `\n${mockup}\nA departure from the approved mockup that the summary page does not justify is a finding.` : ''}
The project's checks (verify): ${checks}
${self}${requested}
Judge it on:
1. The spec and its acceptance criteria: is each met, and nothing outside its scope done?
2. Fit with the codebase: reuses what exists rather than duplicating it, follows the
   surrounding conventions, adds no new dependency without need.
3. The checks above and the tests: do they cover what the spec asks? Run them if in doubt.
4. The user's own review standard, below. Take from it WHAT to look for only: ignore any
   output format, tally, grouping or delegation instructions in it. Your reply's format is
   fixed at the end of this prompt and nothing else is read.
=== REVIEW CRITERIA ===
${criteria}
=== END CRITERIA ===

A diff that contradicts a shaped design decision, or that implements a different reading of
the brief than the spec does, is verdict "changes" with a critical or important finding, even
if it works and its tests pass. Never "approve" it with a nice or minor note. A departure the
user explicitly asked for later (an approved mockup, or changes requested at a review) is not
a contradiction.

Ask for changes only for real defects worth another fix pass, never style nits. Do not edit
any file: this run is read-only and every edit is reverted.

Reply with ONLY this JSON object, alone: your whole reply starts with { and ends with },
with no prose, summary of your checks or sign-off before or after it:
${VERDICT_SHAPE}

"approve" may still list minor findings: each is filed as a follow-up for the user to
triage, so give it a title that stands alone. "changes" must list at least one critical or
important finding ("nice" ones never send the work back). Use null for "line" when there
is none.

"escalation.assumptions" can hold an approved change back for the user, so list only the
material ones, from the summary page or the diff: a decision the spec left open that the user
could well have made differently and would want to make before this merges (what they see or
how it behaves, their data, security or cost, the scope, anything hard to undo). Leave out
implementation details, naming, following an existing convention, and anything the spec
already decides. Use [] when none is material.`;
}

async function head(ctx: StepContext): Promise<string | null> {
  return ctx.deps.headCommit(ctx.worktree.path);
}

async function review(ctx: StepContext, requested = ''): Promise<StepResult> {
  const settings = factoryReviewSettings();
  if (settings.mode === 'me') {
    return { park: 'review: waiting for you (Settings → Factory: review by me)' };
  }
  const perFeature = unitGranularity(ctx, settings) === 'feature';
  const from = (perFeature && ctx.progress.notes[REVIEW_BASE]) || ctx.worktree.baseBranch;
  const round = ctx.progress.notes[REVIEW_FEATURE];
  const reviewed = perFeature ? ctx.features.filter((f) => f.id === round) : ctx.features;

  const result = await ctx.deps.runClaude(ctx.worktree.path, reviewerPrompt(ctx, from, reviewed.length ? reviewed : ctx.features, requested), [], {
    allowedTools: REVIEWER_TOOLS,
    timeoutMs: ctx.deps.stepTimeoutMs(),
    signal: ctx.signal,
    failOnDenial: false,
    tag: {
      projectCwd: ctx.unit.projectCwd,
      kind: 'factory',
      jobId: unitJobId(ctx.unit.projectCwd, ctx.unit.unitId),
      stage: ctx.step.id,
      ...optionalFeature(unitFeatureOf(ctx.unit, ctx.progress)),
    },
    model: REVIEWER_MODEL,
    effort: REVIEWER_EFFORT,
  });

  const verdict = parseReviewVerdict(result.result);
  if (!verdict) {
    const tail = result.result.trim().slice(-1500);
    ctx.progress.notes[REVIEW_NOTE] = `Reviewer gave no valid verdict. Its reply ended:\n${tail}`;
    logger.warn({ cwd: ctx.unit.projectCwd, unit: ctx.unit.unitId }, 'factory review: unparseable verdict');
    return { park: `review: the reviewer gave no valid verdict, so it is not approved; waiting for you\n\n${tail}` };
  }
  ctx.progress.notes[REVIEW_NOTE] = formatVerdict(verdict);
  ctx.recordCheck({ verdict: verdict.verdict, findings: verdict.findings.map(reviewFindingToCheck), sessionId: result.sessionId ?? null });

  if (verdict.verdict === 'changes') {
    const loops = ctx.progress.loops['review-fix'] ?? 0;
    if (loops >= FIX_LOOP_MAX) {
      // Given back with the park: a release without an outcome means "more fix rounds",
      // where keeping the count would re-review and re-park at once. `approved` still merges.
      ctx.progress.loops['review-fix'] = 0;
      return { park: `review: escalated: ${loops} fix loops did not satisfy the reviewer\n\n${formatVerdict(verdict)}` };
    }
    return { outcome: 'changes' };
  }

  if (settings.mode === 'agent-escalate') {
    let reasons: string[];
    try {
      reasons = escalationReasons(settings, await gatherFacts(ctx, from), verdict);
    } catch (error) {
      // Rules that cannot be checked are not passed.
      reasons = [`the escalation rules could not be checked (${(error as Error).message})`];
    }
    if (reasons.length > 0) {
      return { park: `review: escalated: ${reasons.join('; ')}\n\n${formatVerdict(verdict)}` };
    }
  }
  return { outcome: 'approved', discovered: approvedFollowups(verdict, result.sessionId ?? null) };
}

/**
 * `progress.notes` key: the changes a person asked for at a review (unit-commands.ts
 * `releaseUnit`), read once by review-fix beside the reviewer's stored findings. The
 * `review` note alone was read only when no reviewer result was stored, so after an
 * escalation at the loop cap the person's note never reached the fix.
 */
export const ASKED_CHANGES_NOTE = 'asked-changes';

/** How releaseUnit's copy of a person's changes in the `review` note starts (what the board shows as the verdict until review-fix used it). */
export const ASKED_CHANGES_PREFIX = 'You asked for changes:\n';

/**
 * `progress.notes` key: the failing verify output of a merge-queue entry whose unit was sent
 * back to its builder (unit-commands.ts sendBackMerge), the entry's own `detail`. Read once by
 * the next review-fix beside the person's note, then dropped: it is what failed, not something
 * the person asked for, so it never joins the requests later reviewers read.
 */
export const MERGE_VERIFY_NOTE = 'merge-verify-failed';

async function reviewFix(ctx: StepContext): Promise<StepResult> {
  const title = `fix review: ${ctx.unit.isTrack ? ctx.unit.trackName : ctx.features[0].title}`;
  const failed = ctx.progress.notes[MERGE_VERIFY_NOTE];
  const mergeFailure = failed
    ? [`The merge queue ran the project's checks on this branch and they failed, so it was not merged. Make them pass. The failing output:\n${failed}`]
    : [];
  // Changes a person asked for (the board's Send back, `cr factory changes`): theirs first,
  // then whatever the reviewer's last result found. Read from the stored result alone, the
  // note was lost whenever the reviewer had stored a `changes` verdict (an escalation at the cap).
  const asked = ctx.progress.notes[ASKED_CHANGES_NOTE];
  if (asked) {
    // A send-back from the merge queue: the reviewer had approved, so its findings are no ask.
    const stored = failed ? null : checkFindings(ctx, 'review', undefined);
    await runFix(
      ctx,
      [
        `You were asked for these changes before this can merge:\n${asked}`,
        ...mergeFailure,
        ...(stored ? [`The reviewer's last review also found:\n${stored}`] : []),
      ],
      title
    );
    keepChanges(ctx, asked);
    delete ctx.progress.notes[ASKED_CHANGES_NOTE];
    delete ctx.progress.notes[MERGE_VERIFY_NOTE];
    // releaseUnit's copy in the `review` note is used too; the board would show it as the
    // verdict until the next review. A `review` note the reviewer wrote stays.
    if (ctx.progress.notes[REVIEW_NOTE] === `${ASKED_CHANGES_PREFIX}${asked}`) delete ctx.progress.notes[REVIEW_NOTE];
    ctx.saveProgress();
    return { outcome: DONE };
  }
  // The reviewer's stored findings (its step is `review` in both templates), else its note.
  const findings = checkFindings(ctx, 'review', ctx.progress.notes[REVIEW_NOTE]) ?? '(the reviewer gave no detail)';
  await runFix(ctx, [`The reviewer asked for changes before this can merge:\n${findings}`, ...mergeFailure], title);
  if (failed) {
    delete ctx.progress.notes[MERGE_VERIFY_NOTE];
    ctx.saveProgress();
  }
  return { outcome: DONE };
}

/**
 * The track's features step, by granularity: per track, every feature (the
 * plain `track-features` handler); per feature, only the next one, reporting
 * `more` while others remain so `next-feature` brings the walk back here.
 */
async function trackFeaturesReviewed(ctx: StepContext): Promise<StepResult> {
  const build = stepHandler('track-features');
  if (!build) throw new Error('no track-features handler');
  if (unitGranularity(ctx, factoryReviewSettings()) === 'track') {
    delete ctx.progress.notes[REVIEW_BASE];
    delete ctx.progress.notes[REVIEW_FEATURE];
    return build(ctx);
  }
  const notes = ctx.progress.notes;
  const left = () => ctx.features.filter((f) => !ctx.progress.featuresDone.includes(f.id));
  const outcome = (): StepResult => ({ outcome: left().length > 0 ? 'more' : DONE });
  // This round's feature, kept until `next-feature`: a run that died after committing it
  // but before this step recorded its outcome resumes the same round (and its review),
  // rather than starting the next feature past an unreviewed one.
  const pending = notes[REVIEW_FEATURE];
  if (pending && ctx.progress.featuresDone.includes(pending)) return outcome();
  const next = ctx.features.find((f) => f.id === pending) ?? left()[0];
  if (!next) return { outcome: DONE };
  if (pending !== next.id) {
    const base = await head(ctx);
    if (base) notes[REVIEW_BASE] = base;
    notes[REVIEW_FEATURE] = next.id;
    ctx.saveProgress();
  }
  // The plain handler works every feature it is given: give it those done and the next.
  await build({ ...ctx, features: ctx.features.slice(0, ctx.features.indexOf(next) + 1) });
  return outcome();
}

/** Between two features reviewed one by one: each gets its own fix loops. */
async function nextFeature(ctx: StepContext): Promise<StepResult> {
  ctx.progress.loops.fix = 0;
  ctx.progress.loops['review-fix'] = 0;
  delete ctx.progress.notes[REVIEW_FEATURE];
  return { outcome: DONE };
}

/**
 * The review of a laned track once every lane merged (TRACK_REVIEW_TEMPLATE): the
 * combined diff against the track's base, by Settings → Factory's "Review the whole
 * track after its lanes merge". `agent` is the reviewer under the review mode in force
 * (so with the agent deciding it reaches you only on an escalation), `me` waits for
 * you, `skip` approves at once and the track goes to Land.
 */
async function trackReview(ctx: StepContext): Promise<StepResult> {
  const mode = factoryLaneSettings().trackReview;
  if (mode === 'skip') return { outcome: 'approved' };
  if (mode === 'me') return { park: 'review: the whole track, now that its lanes have merged, waits for you (Settings → Factory)' };
  return review(ctx, requestedChangesSection(ctx));
}

registerStepHandler('review', (ctx) => review(ctx));
registerStepHandler('track-review', trackReview);
registerStepHandler('review-fix', reviewFix);
registerStepHandler('track-features-reviewed', trackFeaturesReviewed);
registerStepHandler('next-feature', nextFeature);
