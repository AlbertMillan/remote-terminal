import { createLogger } from '../utils/logger.js';
import type { RegistryProject } from '../projects/registry.js';
import { readProjectPlan } from '../projects/project-plan.js';
import { featuresOf } from '../projects/project-doc-format.js';
import { getDatabase } from '../db/schema.js';
import { FINDING_SEVERITIES, insertIntake, type FindingSeverity, type IntakeOrigin, type IntakeSource } from './intake-store.js';
import { addPlanLines, INBOX_TRACK, removePlanLine, TRIAGE_STEP } from './plan-lines.js';
import { addDependency, createItem, deleteItem, getItem, updateItem } from './store.js';
import { ITEM_TEMPLATE } from './templates.js';
import type { FactoryItem } from './types.js';

const logger = createLogger('factory-triage');

/**
 * Discovered work (project/code-factory.md: agents file `discovered-from`
 * work into triage). A headless run has no session token, so it cannot use
 * the CLI: its step output carries a `discovered` list instead, which the
 * runner files here. A session files through `cr factory add --from`.
 *
 * Either way the work becomes an Inbox line and a `triage` item with a
 * `discovered-from` edge to the item it was found on. Triage items never run
 * until the user accepts them; backlog leaves the line as a plain feature,
 * dismiss removes it.
 */

export interface DiscoveredWork {
  title: string;
  detail: string | null;
  /** A review finding's weight; absent for plain discovered work. */
  severity?: FindingSeverity;
  /** The repo-relative file (and line) it names. */
  file?: string;
  line?: number;
  /** Its PROJECT.md priority (1–3); absent: none on the line. */
  priority?: number;
  /** The Claude session of the run that reported it, when one agent reply listed it. */
  runId?: string;
}

/** At most this many discovered items are filed per step: an agent listing twenty is noise. */
export const MAX_DISCOVERED_PER_STEP = 5;
const MAX_TITLE = 200;
const MAX_DETAIL = 2000;
const MAX_FILE = 500;

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Check one entry's optional fields. `strict` (the follow-ups route) names
 * the first bad field; otherwise a bad field is just left out.
 */
function optionalFields(e: Record<string, unknown>, strict: boolean): Partial<DiscoveredWork> | string {
  const out: Partial<DiscoveredWork> = {};
  if (e.severity !== undefined && e.severity !== null) {
    if ((FINDING_SEVERITIES as readonly unknown[]).includes(e.severity)) out.severity = e.severity as FindingSeverity;
    else if (strict) return `severity must be one of ${FINDING_SEVERITIES.join(', ')}`;
  }
  if (e.file !== undefined && e.file !== null) {
    // A path to show, never opened here: one line, relative, no NULs.
    const ok = typeof e.file === 'string' && e.file.trim() !== '' && e.file.length <= MAX_FILE && !/[\0\r\n]/.test(e.file);
    if (ok) out.file = (e.file as string).trim().replace(/\\/g, '/');
    else if (strict) return 'file must be a one-line path';
  }
  if (e.line !== undefined && e.line !== null) {
    if (Number.isInteger(e.line) && (e.line as number) > 0) out.line = e.line as number;
    else if (strict) return 'line must be a positive whole number';
  }
  if (out.line !== undefined && out.file === undefined) {
    if (strict) return 'line needs a file';
    delete out.line;
  }
  if (e.priority !== undefined && e.priority !== null) {
    if (e.priority === 1 || e.priority === 2 || e.priority === 3) out.priority = e.priority;
    else if (strict) return 'priority must be 1, 2 or 3';
  }
  return out;
}

/** Check a `discovered` list (from a step result or an agent's reply); invalid entries are dropped. */
export function checkDiscovered(raw: unknown): DiscoveredWork[] {
  if (!Array.isArray(raw)) return [];
  const out: DiscoveredWork[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.title !== 'string') continue;
    const title = oneLine(e.title);
    if (!title || title.length > MAX_TITLE) continue;
    const detail = typeof e.detail === 'string' && e.detail.trim() ? e.detail.trim().slice(0, MAX_DETAIL) : null;
    const extra = optionalFields(e, false) as Partial<DiscoveredWork>;
    if (!out.some((o) => o.title.toLowerCase() === title.toLowerCase())) out.push({ title, detail, ...extra });
  }
  return out;
}

/**
 * Check a follow-ups request's `items` strictly: 1 to MAX_DISCOVERED_PER_STEP
 * entries, each with a one-line title; a bad entry is a 400 naming its index,
 * since a session (unlike a step's reply) can correct and resend.
 */
export function checkFollowups(raw: unknown): DiscoveredWork[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new TriageError(400, 'items must be a non-empty list');
  if (raw.length > MAX_DISCOVERED_PER_STEP) {
    throw new TriageError(400, `at most ${MAX_DISCOVERED_PER_STEP} follow-ups per request (got ${raw.length})`);
  }
  const seen = new Map<string, number>();
  return raw.map((entry, i) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new TriageError(400, `items[${i}] must be an object`);
    const e = entry as Record<string, unknown>;
    const title = typeof e.title === 'string' ? oneLine(e.title) : '';
    if (!title) throw new TriageError(400, `items[${i}].title is required`);
    if (title.length > MAX_TITLE) throw new TriageError(400, `items[${i}].title is too long (at most ${MAX_TITLE} characters)`);
    const twin = seen.get(title.toLowerCase());
    if (twin !== undefined) throw new TriageError(400, `items[${i}] repeats the title of items[${twin}]`);
    seen.set(title.toLowerCase(), i);
    if (e.detail !== undefined && e.detail !== null && typeof e.detail !== 'string') throw new TriageError(400, `items[${i}].detail must be text`);
    const detail = typeof e.detail === 'string' && e.detail.trim() ? e.detail.trim() : null;
    if (detail && detail.length > MAX_DETAIL) throw new TriageError(400, `items[${i}].detail is too long (at most ${MAX_DETAIL} characters)`);
    const extra = optionalFields(e, true);
    if (typeof extra === 'string') throw new TriageError(400, `items[${i}]: ${extra}`);
    return { title, detail, ...extra };
  });
}

/**
 * The work an agent's reply lists in a fenced ```discovered block (a JSON
 * array of {title, detail}). Every such block counts; one that is not valid
 * JSON names nothing.
 */
export function parseDiscovered(text: string): DiscoveredWork[] {
  const all: unknown[] = [];
  for (const m of text.matchAll(/```discovered\s*\n([\s\S]*?)\n```/g)) {
    try {
      const parsed: unknown = JSON.parse(m[1]);
      if (Array.isArray(parsed)) all.push(...parsed);
    } catch {
      // Not JSON: nothing filed from this block.
    }
  }
  return checkDiscovered(all);
}

/** What implement and fix prompts tell the agent about work outside the item. */
export const DISCOVERED_INSTRUCTION = `If you notice work outside this item's scope that should be done (a bug, a missing
test elsewhere, a needed refactor), do NOT do it. List it at the very end of your final
message as a fenced block, which the factory files for the user to triage:
\`\`\`discovered
[{"title": "<one line>", "detail": "<what you saw and where>"}]
\`\`\``;

/** How a filing came about: its source kind and who filed it (intake-store.ts IntakeOrigin). */
export interface Filing {
  source: Exclude<IntakeSource, 'intake'>;
  origin: Partial<IntakeOrigin>;
}

/** One requested entry's outcome, by its index in the request. */
export interface FiledWork {
  index: number;
  /** The new feature; for a title already in the Inbox, that feature. */
  featureId: string;
  /** False: the Inbox already had this title, so nothing was filed. */
  filed: boolean;
  /** The item it repeats (an Inbox title, or a likely duplicate in triage). */
  duplicateOf?: string;
}

/**
 * File work as triage items in the Inbox, each with a `discovered-from` edge
 * to every `from` feature that is a factory item. Titles already in the
 * Inbox are not filed again (a step that re-runs after a crash files nothing
 * twice); at most MAX_DISCOVERED_PER_STEP are filed per call. Throws what the
 * plan write throws (a busy project is a 409): `fileDiscovered` is the
 * never-throwing door for steps.
 */
export async function fileWork(project: RegistryProject, from: string[], work: DiscoveredWork[], filing: Filing): Promise<FiledWork[]> {
  const inbox = readProjectPlan(project).doc.tracks.find((t) => t.name === INBOX_TRACK);
  const known = new Map((inbox ? featuresOf(inbox) : []).map((f) => [f.title.toLowerCase(), f.id]));
  const results: FiledWork[] = [];
  const fresh: { index: number; work: DiscoveredWork }[] = [];
  work.forEach((w, index) => {
    const existing = known.get(w.title.toLowerCase());
    if (existing) results.push({ index, featureId: existing, filed: false, duplicateOf: existing });
    else if (fresh.length < MAX_DISCOVERED_PER_STEP) fresh.push({ index, work: w });
  });
  if (fresh.length > 0) {
    const ids = await addPlanLines(
      project,
      INBOX_TRACK,
      fresh.map(({ work: w }) => ({ title: w.title, priority: w.priority ?? null }))
    );
    const parents = from.filter((id) => getItem(project.cwd, id) !== null);
    // All the rows or none: dispatch and the board never see an item without its intake row.
    getDatabase().transaction(() =>
      fresh.forEach(({ index, work: w }, i) => {
        createItem({
          projectCwd: project.cwd,
          featureId: ids[i],
          trackName: INBOX_TRACK,
          workflow: ITEM_TEMPLATE.name,
          status: 'triage',
          step: TRIAGE_STEP,
          ...(w.priority !== undefined ? { priority: w.priority } : {}),
        });
        insertIntake({
          projectCwd: project.cwd,
          featureId: ids[i],
          source: filing.source,
          detail: w.detail,
          origin: { ...filing.origin, ...(w.runId ? { runId: w.runId } : {}) },
          severity: w.severity ?? null,
          file: w.file ?? null,
          line: w.line ?? null,
        });
        for (const parent of parents) {
          addDependency({ projectCwd: project.cwd, fromFeature: ids[i], toFeature: parent, type: 'discovered-from' });
        }
        results.push({ index, featureId: ids[i], filed: true });
      })
    )();
    logger.info({ cwd: project.cwd, from, ids, source: filing.source }, 'factory: filed work into triage');
  }
  return results.sort((a, b) => a.index - b.index);
}

/**
 * File discovered work as triage items found on `fromFeature`. Returns the
 * new feature ids. Never throws: discovered work is a side channel and must
 * not fail the step that found it.
 */
export async function fileDiscovered(
  project: RegistryProject,
  fromFeature: string,
  work: DiscoveredWork[],
  origin: Partial<IntakeOrigin> = {}
): Promise<string[]> {
  try {
    const results = await fileWork(project, [fromFeature], work, { source: 'discovered', origin });
    return results.filter((r) => r.filed).map((r) => r.featureId);
  } catch (error) {
    logger.warn({ cwd: project.cwd, from: fromFeature, error: (error as Error).message }, 'factory: could not file discovered work');
    return [];
  }
}

export type TriageAction = 'accept' | 'backlog' | 'dismiss';
export const TRIAGE_ACTIONS: readonly TriageAction[] = ['accept', 'backlog', 'dismiss'];

export class TriageError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'TriageError';
  }
}

export interface TriageResult {
  featureId: string;
  action: TriageAction;
  /** The item as it now is; null once it left the factory (backlog). */
  item: FactoryItem | null;
}

/**
 * Settle a triage item: `accept` queues it (shaping first, like any loose
 * work); `backlog` takes it out of the factory and leaves its line as a plain
 * pending feature; `dismiss` cancels it and removes its line.
 */
export async function triageItem(project: RegistryProject, featureId: string, action: unknown): Promise<TriageResult> {
  if (!(TRIAGE_ACTIONS as readonly unknown[]).includes(action)) {
    throw new TriageError(400, `action must be one of ${TRIAGE_ACTIONS.join(', ')}`);
  }
  const item = getItem(project.cwd, featureId);
  if (!item) throw new TriageError(404, `${featureId} is not a factory item of this project`);
  if (item.status !== 'triage') throw new TriageError(409, `${featureId} is not waiting in triage (it is ${item.status})`);
  const act = action as TriageAction;
  if (act === 'accept') {
    // Off the triage step: the runner starts it at its workflow's first step.
    return { featureId, action: act, item: updateItem(project.cwd, featureId, { status: 'open', step: null }) };
  }
  if (act === 'backlog') {
    deleteItem(project.cwd, featureId);
    return { featureId, action: act, item: null };
  }
  const title = readProjectPlan(project).doc.tracks.flatMap(featuresOf).find((f) => f.id === featureId)?.title ?? featureId;
  await removePlanLine(project, featureId, title);
  return { featureId, action: act, item: updateItem(project.cwd, featureId, { status: 'cancelled' }) };
}
