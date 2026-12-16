import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { getConfig } from '../config.js';
import { RunAbortedError, type ClaudeRunResult } from '../agent/claude-run.js';
import { createLogger } from '../utils/logger.js';
import { projectHash, unitJobId } from './deps.js';
import { attachmentLines, attachmentsBlock } from './attachments.js';
import { detailBlock, withMergedFindings } from './report.js';
import { getIntake, insertIntake, listIntake, updateIntake, type IntakeRecord, type ShapeQuestion } from './intake-store.js';
import { isObject, jsonReply } from './json-reply.js';
import { registerStepHandler, type StepContext, type StepResult } from './steps.js';
import { addDependency, getItem, listDependencies, listItems, updateItem } from './store.js';
import { DONE, isTrackWorkflow, MOCKUP_OUTCOME } from './templates.js';
import { checkDiscovered, MAX_RESOLUTION_NOTE, type DiscoveredWork } from './triage.js';
import { CLOSED_STATUSES, type FactoryItem } from './types.js';

const logger = createLogger('factory-shape');

/**
 * The shaping pass (project/code-factory.md: "Shaping exists only for loose
 * work and is as small as it can be"). Replaces the engine's pass-through
 * `shape` step.
 *
 * A read-only run in the item's worktree writes a short spec (goal,
 * acceptance criteria, likely files, assumptions) and picks a model tier.
 * The spec is a file the later steps read as the item's spec (deps.features).
 * It asks only when truly blocked: a structured {question, options, default}
 * parks the item, and the answer resumes the session that asked. Otherwise it
 * proceeds and records its assumptions, which the summary page lists. When the
 * code already does what the item asks, it may instead resolve it with a reason
 * naming the evidence: the runner then closes the item as done, with no build.
 *
 * Dependencies: the prompt lists the project's other open loose items and the
 * reply says, per item, whether this one depends on its changes or only shares
 * files. Only a dependency makes it wait (an inferred `blocks` edge, dropped once
 * the blocker merges; the run gives the item back so it is claimed again then).
 * Shared files alone never do: the merge queue resolves and re-verifies those.
 */

export const SHAPE_MODEL = 'sonnet';
/** progress.notes key the overlay reads a shaping question from: a JSON array of {question, options, default}. */
export const QUESTIONS_NOTE = 'questions';
export const MODEL_TIERS = ['haiku', 'sonnet', 'opus'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
const SHAPE_TOOLS = ['Read', 'Glob', 'Grep'];
const MAX_FILES = 50;

export interface ShapedSpec {
  goal: string;
  acceptance: string[];
  files: string[];
  assumptions: string[];
  depends: ShapeDependency[];
}

/** Shaping's verdict on one other open item: wait for its changes, or only share files with it. */
export interface ShapeDependency {
  id: string;
  dependsOn: boolean;
  why: string;
}

export type ShapeReply =
  | { kind: 'question'; question: ShapeQuestion }
  | { kind: 'spec'; spec: ShapedSpec; tier: ModelTier | null; discovered: DiscoveredWork[] }
  /** Nothing needs changing: the item closes as resolved, with `reason` as its note. */
  | { kind: 'resolved'; reason: string; discovered: DiscoveredWork[] };

/**
 * progress.notes key: the reason a shaping run gave for resolving the item with no
 * change. Saved before the item is closed, so a run that dies (or a busy plan tick)
 * finishes the resolution on the next claim without shaping again.
 */
export const RESOLVED_NOTE = 'resolved';

const strings = (v: unknown, max: number): string[] | null => {
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string')) return null;
  return (v as string[]).map((s) => s.trim()).filter(Boolean);
};

/** The reply's verdicts on other items: none when the field is missing, malformed entries dropped. */
function dependencies(v: unknown): ShapeDependency[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((d: unknown) => {
    if (!isObject(d) || typeof d.id !== 'string' || !d.id.trim() || typeof d.dependsOn !== 'boolean' || typeof d.why !== 'string') return [];
    // One line: it goes into a markdown list item and a park reason.
    return [{ id: d.id.trim(), dependsOn: d.dependsOn, why: d.why.replace(/\s+/g, ' ').trim() }];
  });
}

/** A resolution reason as the note stores it: one line, within MAX_RESOLUTION_NOTE. */
export function resolutionReason(reason: string): string {
  const line = reason.replace(/\s+/g, ' ').trim();
  return line.length > MAX_RESOLUTION_NOTE ? `${line.slice(0, MAX_RESOLUTION_NOTE - 1)}…` : line;
}

/** Shaping's answer, or null for anything that is not exactly one of its three shapes. */
export function parseShapeReply(text: string): ShapeReply | null {
  const raw = jsonReply(text);
  if (!isObject(raw)) return null;
  if ('resolved' in raw) {
    // Exactly one outcome: a reply that also plans or asks is not a resolution.
    if ('spec' in raw || 'question' in raw) return null;
    const r = raw.resolved;
    if (!isObject(r) || typeof r.reason !== 'string' || !r.reason.trim()) return null;
    return { kind: 'resolved', reason: resolutionReason(r.reason), discovered: checkDiscovered(raw.discovered ?? []) };
  }
  if ('question' in raw) {
    const q = raw.question;
    const options = strings(raw.options, 6);
    if (typeof q !== 'string' || !q.trim() || q.length > 2000 || !options || options.length < 2) return null;
    if (typeof raw.default !== 'string' || !options.includes(raw.default.trim())) return null;
    return { kind: 'question', question: { question: q.trim(), options, default: raw.default.trim() } };
  }
  const s = raw.spec;
  if (!isObject(s) || typeof s.goal !== 'string' || !s.goal.trim()) return null;
  const acceptance = strings(s.acceptance, 30);
  const files = strings(s.files ?? [], MAX_FILES);
  const assumptions = strings(s.assumptions ?? [], 30);
  if (!acceptance || acceptance.length === 0 || !files || !assumptions) return null;
  const tier = (MODEL_TIERS as readonly unknown[]).includes(raw.tier) ? (raw.tier as ModelTier) : null;
  return {
    kind: 'spec',
    spec: { goal: s.goal.trim(), acceptance, files, assumptions, depends: dependencies(s.depends) },
    tier,
    discovered: checkDiscovered(raw.discovered ?? []),
  };
}

const SHAPE_REPLY = `Reply with ONLY one JSON object, no prose around it. Normally:
{
  "spec": {
    "goal": "<what the change achieves, one or two sentences>",
    "acceptance": ["<a checkable criterion>", ...],
    "files": ["<repo-relative path you expect to change or add>", ...],
    "assumptions": ["<a decision you made that the request left open>", ...],
    "depends": [{"id": "<id of another open item listed above>", "dependsOn": true | false, "why": "<one sentence>"}, ...]
  },
  "tier": "haiku" | "sonnet" | "opus",
  "discovered": [{"title": "<work outside this item worth doing>", "detail": "<where/why>"}]
}
"tier" is the model the work needs: "haiku" for a trivial edit, "sonnet" for most work,
"opus" for subtle or cross-cutting changes. "discovered" may be empty.

ONLY if you are truly blocked, instead:
{"question": "<one question>", "options": ["<choice>", "<choice>", ...], "default": "<the option you would pick>"}

ONLY if you have checked the code and nothing needs changing (the request is already met,
or already fixed), instead:
{"resolved": {"reason": "<why no change is needed, naming the evidence: the file, commit or existing behaviour that already does it>"}, "discovered": [...]}
The factory then closes the item as done with your reason and builds nothing, so never use it
for work that is merely hard, unclear or partly done.`;

/** An item shaping may make another wait for: loose, out of triage and not closed. */
function isOpenLoose(item: FactoryItem | null): item is FactoryItem {
  return item !== null && !CLOSED_STATUSES.includes(item.status) && item.status !== 'triage' && !isTrackWorkflow(item.workflow);
}

/** The project's other open loose items and their intake rows: what the prompt lists and --add-dir depends on. */
interface OpenItems {
  ids: string[];
  rows: Map<string, IntakeRecord>;
}

function openItems(ctx: StepContext): OpenItems {
  const cwd = ctx.unit.projectCwd;
  const ids = listItems({ projectCwd: cwd })
    .filter((i) => isOpenLoose(i) && i.featureId !== ctx.features[0].id)
    .map((i) => i.featureId);
  return { ids, rows: listIntake(cwd, ids) };
}

/** The other open items, for the prompt, with the question asked about them. */
function openItemsBlock(ctx: StepContext, { ids, rows }: OpenItems): string {
  if (ids.length === 0) return '';
  const titles = new Map(ctx.deps.features(ctx.unit.projectCwd, ids).map((f) => [f.id, f.title]));
  const lines = ids.map((id) => {
    const row = rows.get(id);
    const files = row?.files?.length ? `\n  expected files: ${row.files.join(', ')}` : '';
    const spec = row?.specPath ? `\n  spec: ${row.specPath}` : '';
    return `- ${id}: ${titles.get(id) ?? id}${files}${spec}`;
  });
  return `
Other open items of this project, built by other agents:
${lines.join('\n')}

For each of them this item overlaps with or may build on (read its spec when it has one),
say in "depends" whether this item depends on its changes ("dependsOn": true: this item's
spec relies on code that item adds, so it cannot be built until that item is merged) or only
shares files with it ("dependsOn": false: both can be built at once, and merge conflicts are
resolved later). Leave out items unrelated to this one.
`;
}

function shapePrompt(ctx: StepContext, intake: IntakeRecord | null, open: OpenItems): string {
  const f = ctx.features[0];
  const reqs = intake?.requirements.length ? `\nRequirements from the request:\n${intake.requirements.map((r) => `- ${r}`).join('\n')}\n` : '';
  const detail = detailBlock(withMergedFindings(intake));
  const images = attachmentsBlock(intake?.attachments ?? [], 'Images attached to the request (part of the brief: Read each one before you shape it)');
  // The mockup step builds and shows it (mockup-step.ts); a spec that plans one would put it in the repo.
  const mockup = intake?.mockupFirst
    ? '\nThe user will approve a clickable mockup before this is built; the factory makes it in a step of\nits own. Do not plan a mockup file or page in the spec: specify the real change.\n'
    : '';
  const answered =
    intake?.question && intake.answer
      ? `\nYou asked earlier: ${intake.question.question}\nThe user answered: ${intake.answer}\n`
      : '';
  return `You are shaping one item of loose work before another agent implements it in this
repository (the current folder). Read whatever code you need; do not edit anything.

Item ${f.id}: ${f.title}
${reqs}${detail}${images}${mockup}${answered}
Write a short spec for it. Ask a question ONLY when you are truly blocked: two reasonable
readings lead to different work and neither the request nor the code settles it. Otherwise
choose, and record the choice as an assumption.
${openItemsBlock(ctx, open)}
${SHAPE_REPLY}`;
}

function answerPrompt(ctx: StepContext, intake: IntakeRecord, open: OpenItems): string {
  return `The user answered your question.
Question: ${intake.question?.question ?? ''}
Answer: ${intake.answer ?? ''}
${openItemsBlock(ctx, open)}
Now write the spec (or, if the answer means nothing needs changing, resolve the item). ${SHAPE_REPLY}`;
}

export function specMarkdown(id: string, title: string, intake: IntakeRecord | null, spec: ShapedSpec, tier: string | null): string {
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join('\n') : '- (none)');
  const parts = [
    `# ${title} (${id})`,
    '',
    '## Goal',
    '',
    spec.goal,
    '',
    '## Acceptance criteria',
    '',
    list(spec.acceptance),
  ];
  if (intake?.requirements.length) parts.push('', '## Requirements (from the request)', '', list(intake.requirements));
  // The spec is what the mockup, work and review steps read: the images go with it.
  if (intake?.attachments.length) {
    parts.push('', '## Attachments (from the request)', '', 'Images that are part of the brief; Read each one.', '', attachmentLines(intake.attachments));
  }
  parts.push('', '## Likely files', '', list(spec.files), '', '## Assumptions (made while shaping)', '', list(spec.assumptions));
  if (spec.depends.length) {
    const verdict = (d: ShapeDependency) => `${d.id}: ${d.dependsOn ? 'depends on its changes' : 'only shares files'}${d.why ? ` (${d.why})` : ''}`;
    parts.push('', '## Other open items', '', list(spec.depends.map(verdict)));
  }
  if (intake?.question && intake.answer) {
    parts.push('', '## Decided', '', `- ${intake.question.question} → ${intake.answer}`);
  }
  if (intake?.mockupFirst) {
    parts.push('', '## Mockup first', '', 'The user approves a clickable mockup (the factory\'s mockup step) before this is built.');
  }
  if (tier) parts.push('', `Model tier: ${tier}`);
  return `${parts.join('\n')}\n`;
}

/** Where an item's shaped spec lives: beside its summary page, outside every worktree. */
export function specPathFor(projectCwd: string, featureId: string): string {
  return join(getConfig().persistence.dataDir, 'factory', projectHash(projectCwd), featureId, 'spec.md');
}

/**
 * Add an inferred `blocks` edge for each verdict that `featureId` depends on
 * another open loose item, and return those. An unknown, own or closed id and
 * an edge that would close a cycle add nothing.
 */
function addShapedDependencies(projectCwd: string, featureId: string, depends: ShapeDependency[]): ShapeDependency[] {
  const added: ShapeDependency[] = [];
  for (const d of depends) {
    logger.info({ cwd: projectCwd, featureId, other: d.id, dependsOn: d.dependsOn, why: d.why }, 'factory shape: dependency verdict');
    if (!d.dependsOn || d.id === featureId || !isOpenLoose(getItem(projectCwd, d.id))) continue;
    try {
      addDependency({ projectCwd, fromFeature: featureId, toFeature: d.id, type: 'blocks', inferred: true });
      added.push(d);
    } catch (error) {
      logger.info({ featureId, other: d.id, error: (error as Error).message }, 'factory shape: dependency edge skipped');
    }
  }
  return added;
}

/** The open items an inferred `blocks` edge holds this one on: what a shaping cut short had recorded, or intake's stated order. */
function openInferredBlockers(projectCwd: string, featureId: string): string[] {
  return listDependencies(projectCwd, featureId)
    .filter((d) => d.fromFeature === featureId && d.type === 'blocks' && d.inferred && isOpenLoose(getItem(projectCwd, d.toFeature)))
    .map((d) => d.toFeature);
}

/** A re-entry without shaping's reply. An edge doesn't say who inferred it, so the reason claims no cause. */
function reenter(blockers: string[]): StepResult {
  if (blockers.length === 0) return { outcome: DONE, discovered: [] };
  return { outcome: DONE, discovered: [], requeue: `waits for ${blockers.join('; ')}` };
}

function proceed(blockers: ShapeDependency[], discovered: DiscoveredWork[] = []): StepResult {
  if (blockers.length === 0) return { outcome: DONE, discovered };
  const why = blockers.map((d) => (d.why ? `${d.id} (${d.why})` : d.id)).join('; ');
  return { outcome: DONE, discovered, requeue: `waits for ${why}: it depends on their changes` };
}

/** The folder holding the other items' shaped specs, outside the worktree: the run can't read them without it. */
function specDirs(ctx: StepContext, { rows }: OpenItems): string[] {
  const listed = [...rows.values()].some((r) => r.specPath);
  return listed ? [dirname(dirname(specPathFor(ctx.unit.projectCwd, ctx.features[0].id)))] : [];
}

async function run(ctx: StepContext, open: OpenItems, prompt: string, resume: string | null): Promise<ClaudeRunResult> {
  const cwd = ctx.unit.projectCwd;
  const opts = {
    allowedTools: SHAPE_TOOLS,
    timeoutMs: ctx.deps.stepTimeoutMs(),
    signal: ctx.signal,
    failOnDenial: false,
    tag: { projectCwd: cwd, kind: 'factory' as const, jobId: unitJobId(cwd, ctx.unit.unitId), stage: ctx.step.id },
    model: SHAPE_MODEL,
    addDirs: specDirs(ctx, open),
  };
  if (resume) {
    try {
      return await ctx.deps.runClaude(ctx.worktree.path, prompt, [], { ...opts, resumeSessionId: resume });
    } catch (error) {
      if (error instanceof RunAbortedError || ctx.signal.aborted) throw error;
      logger.warn({ cwd, error: (error as Error).message }, 'factory shape: resume failed, asking afresh');
      // The answer is in the fresh prompt too, so nothing the user said is lost.
      return ctx.deps.runClaude(ctx.worktree.path, shapePrompt(ctx, getIntake(cwd, ctx.features[0].id), open), [], opts);
    }
  }
  return ctx.deps.runClaude(ctx.worktree.path, prompt, [], opts);
}

export async function shapeStep(ctx: StepContext): Promise<StepResult> {
  const cwd = ctx.unit.projectCwd;
  const f = ctx.features[0];
  // An item filed some other way gets its row now: the question, the answer and
  // the spec path all live there.
  const intake = getIntake(cwd, f.id) ?? insertIntake({ projectCwd: cwd, featureId: f.id, source: 'intake' });

  // Resolved already (the item's close was cut short or the project was busy): finish it, unshaped again.
  const resolved = ctx.progress.notes[RESOLVED_NOTE];
  if (resolved) return { resolved };
  // Shaped already (a run cut short after writing its spec): don't pay for it twice.
  if (intake.specPath && intake.files) return reenter(openInferredBlockers(cwd, f.id));
  // A line that links a spec was planned: the spec is the input.
  if (f.spec) return { outcome: DONE };

  const open = openItems(ctx);
  const answering = Boolean(intake.question && intake.answer && intake.shapeSessionId);
  const result = answering
    ? await run(ctx, open, answerPrompt(ctx, intake, open), intake.shapeSessionId)
    : await run(ctx, open, shapePrompt(ctx, intake, open), null);

  const reply = parseShapeReply(result.result);
  if (!reply) {
    const tail = result.result.trim().slice(-1000);
    return { park: `shape: the shaping run gave no valid spec or question; waiting for you\n\n${tail}` };
  }
  if (reply.kind === 'question') {
    updateIntake(cwd, f.id, { question: reply.question, answer: null, shapeSessionId: result.sessionId });
    // Where the Factory overlay reads it: the unit's progress, saved by the park.
    ctx.progress.notes[QUESTIONS_NOTE] = JSON.stringify([reply.question]);
    const q = reply.question;
    return { park: `shape: question: ${q.question}\nOptions: ${q.options.join(' | ')}\nDefault: ${q.default}` };
  }
  // Already done: no spec, no dependency edges; the runner closes the item (runner.ts).
  // Saved before the runner ticks the plan, so a lost run finishes it on the next claim.
  if (reply.kind === 'resolved') {
    updateIntake(cwd, f.id, { question: null });
    delete ctx.progress.notes[QUESTIONS_NOTE];
    ctx.progress.notes[RESOLVED_NOTE] = reply.reason;
    ctx.saveProgress();
    const runId = result.sessionId;
    return { resolved: reply.reason, discovered: runId ? reply.discovered.map((w) => ({ ...w, runId })) : reply.discovered };
  }

  const { spec, tier } = reply;
  const path = specPathFor(cwd, f.id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, specMarkdown(f.id, f.title, intake, spec, tier), 'utf-8');
  // Edges before the spec is recorded: a run cut short after it re-enters on the
  // recorded spec, without this reply, and would otherwise not wait.
  const blockers = addShapedDependencies(cwd, f.id, spec.depends);
  updateIntake(cwd, f.id, { specPath: path, files: spec.files, assumptions: spec.assumptions, question: null });
  delete ctx.progress.notes[QUESTIONS_NOTE];
  // A tier the sender chose wins over shaping's.
  if (tier && !getItem(cwd, f.id)?.modelTier) updateItem(cwd, f.id, { modelTier: tier });
  if (spec.assumptions.length > 0) {
    ctx.progress.notes.shape = spec.assumptions.map((a) => `- ${a}`).join('\n');
  }
  // Shaping runs outside ctx.agent, so its entries name their run here.
  const runId = result.sessionId;
  return proceed(blockers, runId ? reply.discovered.map((w) => ({ ...w, runId })) : reply.discovered);
}

/**
 * The `shape` step as the template runs it: an item flagged "mockup first"
 * (intake's flag, or Add work's option) reports MOCKUP_OUTCOME instead of
 * done, which is what the template's `mockup` step waits on (mockup-step.ts).
 * Every way shaping finishes counts: a planned spec, a resumed run, and a
 * requeue behind work it depends on (its mockup runs once it is claimed again).
 * A park is left as it is, and so is a resolution: an item that needs no change
 * gets no mockup either.
 */
export async function shapeWithMockupFlag(ctx: StepContext): Promise<StepResult> {
  const result = await shapeStep(ctx);
  if (!('outcome' in result) || result.outcome !== DONE) return result;
  if (!getIntake(ctx.unit.projectCwd, ctx.features[0].id)?.mockupFirst) return result;
  return { ...result, outcome: MOCKUP_OUTCOME };
}

registerStepHandler('shape', shapeWithMockupFlag);
