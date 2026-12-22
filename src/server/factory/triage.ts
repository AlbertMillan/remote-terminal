import { existsSync } from 'fs';
import { createLogger } from '../utils/logger.js';
import type { RegistryProject } from '../projects/registry.js';
import { readProjectPlan } from '../projects/project-plan.js';
import { allFeatures, featuresOf } from '../projects/project-doc-format.js';
import { getDatabase } from '../db/schema.js';
import {
  addMergedRequest,
  addMergedSources,
  FINDING_SEVERITIES,
  getIntake,
  insertIntake,
  listBacklogged,
  listIntake,
  ownReport,
  setDupGroup,
  setIntakeStatus,
  setIntakeSize,
  setResolution,
  type FindingSeverity,
  type ItemSize,
  type IntakeOrigin,
  type IntakeRecord,
  type IntakeReporter,
  type IntakeSource,
} from './intake-store.js';
import { findDuplicate, type DupCandidate } from './duplicates.js';
import { SWEEP_REQUIREMENT, type ChainChoice } from './follow-up-chain.js';
import { factoryRunSettings } from './run-settings.js';
import { defaultSizeGuessDeps, guessSizes, type SizeGuessDeps } from './size-guess.js';
import { effectiveSize, parseSizeOverride, type SizeOverride } from './small-item.js';
import { addPlanLines, INBOX_TRACK, removePlanLine, tickPlanLines, TRIAGE_STEP, untickPlanLines } from './plan-lines.js';
import { addDependency, createItem, getItem, listDependencies, listItems, updateItem } from './store.js';
import { deleteRunState, getRunState, unitKey } from './run-state.js';
import { ITEM_TEMPLATE, isTrackWorkflow } from './templates.js';
import type { FactoryItem } from './types.js';
import { recordDecision } from '../manager/decisions.js';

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
  /** Filed as this source instead of the filing's (a review step's approve follow-ups). */
  source?: 'review';
  /** The sender's size (small-item.ts); absent: guessed as it is filed. Never read from an agent's reply. */
  size?: ItemSize;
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
    // An agent's own find never sets its priority: the user does, in triage.
    const extra = optionalFields(e, false) as Partial<DiscoveredWork>;
    delete extra.priority;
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
    const size = parseSizeOverride(e.size);
    if (size === null) throw new TriageError(400, `items[${i}]: size must be small, normal or auto`);
    return { title, detail, ...extra, ...(size.size ? { size: size.size } : {}) };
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
  source: Exclude<IntakeSource, 'intake' | 'bug'>;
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
export async function fileWork(
  project: RegistryProject,
  from: string[],
  work: DiscoveredWork[],
  filing: Filing,
  guess: SizeGuessDeps = defaultSizeGuessDeps
): Promise<FiledWork[]> {
  // Read once: a switch flipped mid-filing must not size half the entries one way.
  const smallItems = factoryRunSettings().smallItems;
  const guessed = smallItems ? await guessNewSizes(project, work, guess) : new Map<DiscoveredWork, ItemSize>();
  // Read only now: the guess takes a while, and another filing may have added these titles meanwhile.
  const doc = readProjectPlan(project).doc;
  const inbox = doc.tracks.find((t) => t.name === INBOX_TRACK);
  const pool = duplicatePool(project.cwd, new Map(allFeatures(doc).map((f) => [f.id, f.title])));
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
    const filed: DupCandidate[] = fresh.map(({ work: w }, i) => ({ featureId: ids[i], title: w.title, detail: w.detail, file: w.file ?? null }));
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
          source: w.source ?? filing.source,
          detail: w.detail,
          origin: { ...filing.origin, ...(w.runId ? { runId: w.runId } : {}) },
          fromFeatures: from,
          severity: w.severity ?? null,
          file: w.file ?? null,
          line: w.line ?? null,
          size: effectiveSize({ guess: guessed.get(w) ?? 'normal', override: w.size, mockupFirst: false, enabled: smallItems }),
        });
        for (const parent of parents) {
          addDependency({ projectCwd: project.cwd, fromFeature: ids[i], toFeature: parent, type: 'discovered-from' });
        }
        const twin = groupAsDuplicate(project.cwd, filed[i], pool);
        results.push({ index, featureId: ids[i], filed: true, ...(twin ? { duplicateOf: twin } : {}) });
      })
    )();
    logger.info({ cwd: project.cwd, from, ids, source: filing.source }, 'factory: filed work into triage');
  }
  return results.sort((a, b) => a.index - b.index);
}

/** One guess run for the entries that will be filed and name no size; none when there are none. */
async function guessNewSizes(project: RegistryProject, work: DiscoveredWork[], deps: SizeGuessDeps): Promise<Map<DiscoveredWork, ItemSize>> {
  const inbox = readProjectPlan(project).doc.tracks.find((t) => t.name === INBOX_TRACK);
  const known = new Set((inbox ? featuresOf(inbox) : []).map((f) => f.title.toLowerCase()));
  const unsized = work
    .filter((w) => !known.has(w.title.toLowerCase()))
    .slice(0, MAX_DISCOVERED_PER_STEP)
    .filter((w) => w.size === undefined);
  const sizes = await guessSizes(project.cwd, unsized, deps);
  return new Map(unsized.map((w, i) => [w, sizes[i]]));
}

/** A triage item (or a backlogged one) a new filing may repeat, with its group. */
type PoolEntry = DupCandidate & { dupGroup: string | null };

/** What new work is compared with: the project's items waiting in triage, and those in the backlog. */
function duplicatePool(projectCwd: string, titles: Map<string, string>): PoolEntry[] {
  const waiting = [
    // Not a held item: a report grouped with it would wait, unseen, behind your own hold.
    ...listItems({ projectCwd, status: ['triage'] }).filter((i) => !i.held).map((i) => i.featureId),
    ...listBacklogged(projectCwd).map((b) => b.featureId),
  ];
  const intake = listIntake(projectCwd, waiting);
  return waiting.flatMap((id) => {
    const title = titles.get(id);
    const row = intake.get(id);
    return title ? [{ featureId: id, title, detail: row?.detail ?? null, file: row?.file ?? null, dupGroup: row?.dupGroup ?? null }] : [];
  });
}

/**
 * Put a just-filed item in the group of the first pool entry it looks like
 * (factory/duplicates.ts), and add it to the pool for the next one. Returns
 * the entry it repeats, or undefined.
 */
function groupAsDuplicate(projectCwd: string, item: DupCandidate, pool: PoolEntry[]): string | undefined {
  const twin = findDuplicate(item, pool) as PoolEntry | null;
  const group = twin ? (twin.dupGroup ?? twin.featureId) : null;
  if (twin && group) {
    if (!twin.dupGroup) {
      setDupGroup(projectCwd, [twin.featureId], group);
      twin.dupGroup = group;
    }
    setDupGroup(projectCwd, [item.featureId], group);
  }
  pool.push({ ...item, dupGroup: group });
  return twin?.featureId;
}

/** Group items intake just filed into triage (`cr factory add --from`) with what waits there. */
export function groupFiledDuplicates(project: RegistryProject, filed: { featureId: string; title: string }[]): void {
  try {
    const titles = new Map(allFeatures(readProjectPlan(project).doc).map((f) => [f.id, f.title]));
    const ids = new Set(filed.map((f) => f.featureId));
    const pool = duplicatePool(project.cwd, titles).filter((p) => !ids.has(p.featureId));
    const intake = listIntake(project.cwd, [...ids]);
    for (const f of filed) {
      groupAsDuplicate(project.cwd, { featureId: f.featureId, title: f.title, detail: intake.get(f.featureId)?.detail ?? null, file: null }, pool);
    }
  } catch (error) {
    // Grouping is a hint: a failure never fails the filing.
    logger.warn({ cwd: project.cwd, error: (error as Error).message }, 'factory: could not group duplicates');
  }
}

/** An item's own report, from its intake row and its `discovered-from` edges. */
export function reporterOf(projectCwd: string, featureId: string, row: IntakeRecord | null | undefined): IntakeReporter {
  const edges = listDependencies(projectCwd, featureId)
    .filter((d) => d.fromFeature === featureId && d.type === 'discovered-from')
    .map((d) => d.toFeature);
  return ownReport(featureId, row, edges);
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
  origin: Partial<IntakeOrigin> = {},
  guess: SizeGuessDeps = defaultSizeGuessDeps
): Promise<string[]> {
  try {
    const results = await fileWork(project, [fromFeature], work, { source: 'discovered', origin }, guess);
    return results.filter((r) => r.filed).map((r) => r.featureId);
  } catch (error) {
    logger.warn({ cwd: project.cwd, from: fromFeature, error: (error as Error).message }, 'factory: could not file discovered work');
    return [];
  }
}

export type TriageAction = 'accept' | 'backlog' | 'dismiss' | 'merge' | 'separate' | 'resolve';
export const TRIAGE_ACTIONS: readonly TriageAction[] = ['accept', 'backlog', 'dismiss', 'merge', 'separate', 'resolve'];

/** A resolve note's longest length: a one-line "fixed in 61d487e", not a report. */
export const MAX_RESOLUTION_NOTE = 500;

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
  /** The item as it now is (a backlogged one is `cancelled`, its record kept). */
  item: FactoryItem | null;
  /** `merge`: the duplicates dismissed into this one. */
  merged?: string[];
  /** `resolve`: every item it resolved (the path id first, then `others`), now `done`. */
  resolved?: string[];
}

/**
 * Settle a triage item: `accept` queues it (shaping first, like any loose
 * work); `backlog` keeps it for later (backlogAction sends it on) and leaves
 * its line as a plain pending feature; `dismiss` cancels it and removes its line; `merge` keeps
 * it and dismisses its duplicates (mergeDuplicates); `separate` takes it out of
 * its duplicate group ("Not a duplicate") and leaves it waiting; `resolve` closes it (and
 * `others`) as already done outside the factory, with a `note` (resolveItems).
 */
/**
 * Settle a triage item, and log it (manager/decisions.ts): `by` the board's actor or a
 * session id, `reason` the manager's. `separate` only regroups, so it is no decision.
 */
export async function triageItem(
  project: RegistryProject,
  featureId: string,
  action: unknown,
  others?: unknown,
  note?: unknown,
  by?: string,
  reason?: string | null,
  size?: unknown,
  chain?: ChainChoice
): Promise<TriageResult> {
  const result = await settleTriage(project, featureId, action, others, note, size, chain);
  if (result.action !== 'separate') {
    const ids = [featureId, ...(Array.isArray(others) ? others.filter((x): x is string => typeof x === 'string') : [])];
    recordDecision({ projectCwd: project.cwd, unitId: featureId, featureIds: [...new Set(ids)], action: result.action, reason, note: typeof note === 'string' ? note : null, by });
  }
  return result;
}

async function settleTriage(
  project: RegistryProject,
  featureId: string,
  action: unknown,
  others?: unknown,
  note?: unknown,
  size?: unknown,
  chain?: ChainChoice
): Promise<TriageResult> {
  if (!(TRIAGE_ACTIONS as readonly unknown[]).includes(action)) {
    throw new TriageError(400, `action must be one of ${TRIAGE_ACTIONS.join(', ')}`);
  }
  const act = action as TriageAction;
  if (act === 'resolve') return resolveItems(project, featureId, others, note);
  const item = getItem(project.cwd, featureId);
  if (!item) throw new TriageError(404, `${featureId} is not a factory item of this project`);
  if (item.status !== 'triage') throw new TriageError(409, `${featureId} is not waiting in triage (it is ${item.status})`);
  if (act === 'merge') return mergeDuplicates(project, featureId, others);
  if (act === 'separate') {
    if (!getIntake(project.cwd, featureId)?.dupGroup) throw new TriageError(409, `${featureId} is not in a duplicate group`);
    getDatabase().transaction(() => leaveDupGroups(project.cwd, [featureId]))();
    return { featureId, action: act, item };
  }
  if (act === 'accept') {
    const parsed = parseSizeOverride(size);
    if (parsed === null) throw new TriageError(400, 'size must be small, normal or auto');
    const sweep = chain === 'sweep';
    if (sweep && parsed.size === 'small') throw new TriageError(400, 'a sweep is never small: it is shaped first, to find every place');
    const title = sweep ? (allFeatures(readProjectPlan(project).doc).find((f) => f.id === featureId)?.title ?? '') : '';
    // Also how a held item is released: leaving triage clears its hold (store.ts).
    // Off the triage step: the runner starts it at its workflow's first step.
    const accepted = getDatabase().transaction(() => {
      // Before it is open: its run state takes its skipped steps from this row.
      if (sweep) {
        storeAcceptedSize(project.cwd, featureId, 'normal');
        addMergedRequest(project.cwd, featureId, { attachments: [], requirements: [SWEEP_REQUIREMENT], title });
      } else if (parsed.size) storeAcceptedSize(project.cwd, featureId, parsed.size);
      const next = updateItem(project.cwd, featureId, { status: 'open', step: null });
      leaveDupGroups(project.cwd, [featureId]);
      return next;
    })();
    return { featureId, action: act, item: accepted };
  }
  if (act === 'backlog') {
    // Kept as a record, not deleted: a cancelled item whose intake row says
    // `backlog`, listed on the board until it is sent on (backlogAction).
    // Its line stays a plain pending feature, as before.
    // One transaction: a cancelled item without its backlog mark would vanish from the list.
    const kept = getDatabase().transaction(() => {
      // 'intake', as ownReport reads an item without a row: backlogging must not change who it says filed it.
      if (!getIntake(project.cwd, featureId)) insertIntake({ projectCwd: project.cwd, featureId, source: 'intake' });
      const next = updateItem(project.cwd, featureId, { status: 'cancelled', step: null });
      setIntakeStatus(project.cwd, featureId, 'backlog');
      return next;
    })();
    return { featureId, action: act, item: kept };
  }
  const title = readProjectPlan(project).doc.tracks.flatMap(featuresOf).find((f) => f.id === featureId)?.title ?? featureId;
  await removePlanLine(project, featureId, title);
  const dismissed = getDatabase().transaction(() => {
    const next = updateItem(project.cwd, featureId, { status: 'cancelled' });
    leaveDupGroups(project.cwd, [featureId]);
    return next;
  })();
  return { featureId, action: act, item: dismissed };
}

/** The size an accept names, on the item's intake row (made when it has none). */
function storeAcceptedSize(cwd: string, featureId: string, override: SizeOverride): void {
  const row = getIntake(cwd, featureId);
  const size = effectiveSize({ guess: row?.size ?? 'normal', override, mockupFirst: row?.mockupFirst ?? false, enabled: factoryRunSettings().smallItems });
  if (row) setIntakeSize(cwd, featureId, size);
  else insertIntake({ projectCwd: cwd, featureId, source: 'intake', size });
}

/**
 * Take `ids` out of their duplicate groups (as they leave triage for good: accepted,
 * dismissed, resolved; or as "not a duplicate"), and drop the mark from what waits alone in a group:
 * a group of one is no group. A backlogged item keeps its group, since it
 * stays in the pool new filings are compared with.
 */
function leaveDupGroups(cwd: string, ids: string[]): void {
  setDupGroup(cwd, ids, null);
  const waiting = listItems({ projectCwd: cwd, status: ['triage'] }).map((i) => i.featureId);
  const groups = new Map<string, string[]>();
  for (const [id, row] of listIntake(cwd, waiting)) {
    if (row.dupGroup) groups.set(row.dupGroup, [...(groups.get(row.dupGroup) ?? []), id]);
  }
  for (const members of groups.values()) if (members.length <= 1) setDupGroup(cwd, members, null);
}

/**
 * The DB side of resolving items, in one transaction: each becomes `done` (its claim
 * and lease cleared, as a merged item's are) with `note` as its resolution, and leaves
 * its duplicate group. Shared by triage's Resolve and shaping's "no change needed"
 * (runner.ts), so the two closes can't drift. An item with no intake row gets an
 * `intake` one, as ownReport reads it. The caller ticks the plan first (a busy project
 * writes nothing).
 *
 * Nothing is written and false is returned unless `still` holds for every item, checked
 * in the same transaction (triage: still waiting in triage; a run: still claimed by it):
 * the tick is awaited, and a dismiss, cancel or Take over that landed meanwhile must not
 * be overwritten with `done`.
 */
export function closeResolved(
  cwd: string,
  ids: string[],
  note: string,
  still: (item: FactoryItem) => boolean,
  now = Date.now()
): boolean {
  return getDatabase().transaction(() => {
    const holds = (id: string) => {
      const item = getItem(cwd, id);
      return item !== null && still(item);
    };
    if (!ids.every(holds)) return false;
    for (const id of ids) {
      if (!getIntake(cwd, id)) insertIntake({ projectCwd: cwd, featureId: id, source: 'intake' }, now);
      updateItem(cwd, id, { status: 'done', step: null }, now);
      setResolution(cwd, id, note, now);
    }
    leaveDupGroups(cwd, ids);
    return true;
  })();
}

/**
 * Resolve triage items whose work was already done outside the factory (a
 * session's own commit, earlier work): each becomes `done` (its claim and
 * lease cleared, as a merged item is), its PROJECT.md line is kept and ticked
 * wherever the plan holds it (a missing line is no error), and the note says
 * how. All or none: every refusal for every id comes before any write, the
 * plan tick before the DB writes (a busy project, 409, writes nothing), and
 * the DB writes in one transaction. An item that left triage during the tick
 * refuses the whole close (409), and the ticks are taken back.
 */
async function resolveItems(project: RegistryProject, featureId: string, others: unknown, rawNote: unknown): Promise<TriageResult> {
  const cwd = project.cwd;
  if (typeof rawNote !== 'string' || !rawNote.trim()) throw new TriageError(400, 'a note is required: say how it was resolved (e.g. "fixed in 61d487e")');
  const note = rawNote.trim();
  if (/[\r\n]/.test(note)) throw new TriageError(400, 'the note must be one line');
  if (note.length > MAX_RESOLUTION_NOTE) throw new TriageError(400, `the note is too long (at most ${MAX_RESOLUTION_NOTE} characters)`);
  if (others !== undefined && others !== null) {
    if (!Array.isArray(others) || !others.every((x) => typeof x === 'string' && /^f-[a-z0-9]+$/.test(x))) {
      throw new TriageError(400, 'others must be feature ids');
    }
  }
  const ids = [...new Set([featureId, ...((others as string[] | null | undefined) ?? [])])];
  for (const id of ids) {
    const item = getItem(cwd, id);
    if (!item) throw new TriageError(404, `${id} is not a factory item of this project`);
    if (item.status !== 'triage') throw new TriageError(409, `${id} is not waiting in triage (it is ${item.status})`);
  }
  const what = ids.length === 1 ? ids[0] : `${ids.length} triage items`;
  const ticked = await tickPlanLines(project, ids, `plan: resolve ${what} (${note.length > 72 ? `${note.slice(0, 71)}…` : note})`);
  if (!closeResolved(cwd, ids, note, (item) => item.status === 'triage')) {
    // Read before the untick's await, so the message names what refused the close.
    const moved = ids.map((id) => ({ id, status: getItem(cwd, id)?.status })).filter((i) => i.status !== 'triage');
    // An item closed as done by someone else meanwhile keeps its tick.
    const reopen = ticked.filter((t) => getItem(cwd, t.id)?.status !== 'done');
    if (reopen.length > 0) {
      try {
        await untickPlanLines(project, reopen, `plan: reopen ${what} (no longer in triage when its resolution closed)`);
      } catch (error) {
        logger.warn({ cwd, ticked: reopen, error: (error as Error).message }, 'factory: could not untick the plan lines of a refused resolution');
      }
    }
    const why = moved.map((i) => (i.status ? `${i.id} is ${i.status}` : `${i.id} is gone`)).join(', ');
    throw new TriageError(409, `no longer waiting in triage (${why}); nothing was resolved`);
  }
  logger.info({ cwd, resolved: ids, note }, 'factory: resolved triage items');
  return { featureId, action: 'resolve', item: getItem(cwd, featureId), resolved: ids };
}

/**
 * Merge duplicates into `survivorId` (which stays in triage): each other item
 * is dismissed (cancelled, its line removed), and its report, the reports
 * already merged into it and its `discovered-from` edges move to the
 * survivor, so who reported the problem is not lost; its attachments and
 * requirements join the survivor's. `others` names them;
 * omitted, every other triage item of the survivor's duplicate group.
 */
async function mergeDuplicates(project: RegistryProject, survivorId: string, others: unknown): Promise<TriageResult> {
  const cwd = project.cwd;
  const own = listIntake(cwd, [survivorId]).get(survivorId);
  const group = own?.dupGroup ?? null;
  const groupOf = (ids: string[]) => {
    const rows = listIntake(cwd, ids);
    return ids.filter((id) => group !== null && rows.get(id)?.dupGroup === group);
  };
  // Not one you put on hold: Merge would dismiss it unasked. Named in `others`, it goes.
  const waiting = () => listItems({ projectCwd: cwd, status: ['triage'] }).filter((i) => !i.held).map((i) => i.featureId);
  let ids: string[];
  if (others === undefined || others === null) {
    ids = groupOf(waiting()).filter((id) => id !== survivorId);
    if (ids.length === 0) throw new TriageError(409, `${survivorId} has no duplicates waiting in triage`);
  } else {
    if (!Array.isArray(others) || others.length === 0 || !others.every((x) => typeof x === 'string' && /^f-[a-z0-9]+$/.test(x))) {
      throw new TriageError(400, 'others must be feature ids');
    }
    ids = [...new Set(others as string[])].filter((id) => id !== survivorId);
    if (ids.length === 0) throw new TriageError(400, 'name at least one other item to merge');
  }
  // Every refusal before any write.
  for (const id of ids) {
    const item = getItem(cwd, id);
    if (!item) throw new TriageError(404, `${id} is not a factory item of this project`);
    if (item.status !== 'triage') throw new TriageError(409, `${id} is not waiting in triage (it is ${item.status})`);
  }
  const rows = listIntake(cwd, ids);
  const titles = new Map(allFeatures(readProjectPlan(project).doc).map((f) => [f.id, f.title]));
  // The reports and findings are kept on the survivor's row, so it needs one. 'intake', as
  // ownReport reads an item without a row: a merge must not change who it says filed it.
  if (!own) insertIntake({ projectCwd: cwd, featureId: survivorId, source: 'intake' });
  for (const id of ids) {
    const row = rows.get(id);
    // Which images this merge brings, by report, so the drawer can label them. Only paths
    // the survivor does not have yet: one it already has stays under whoever brought it.
    const had = new Set(getIntake(cwd, survivorId)?.attachments ?? []);
    const added = (row?.attachments ?? []).filter((p) => !had.has(p));
    const nested = (row?.mergedSources ?? []).map((r) =>
      r.finding?.attachments ? { ...r, finding: { ...r.finding, attachments: r.finding.attachments.filter((p) => added.includes(p)) } } : r
    );
    const theirs = new Set(nested.flatMap((r) => r.finding?.attachments ?? []));
    const broughtImages = added.filter((p) => !theirs.has(p));
    if (row) addMergedRequest(cwd, survivorId, { attachments: row.attachments, requirements: row.requirements, title: titles.get(survivorId) ?? '' });
    const report = reporterOf(cwd, id, row);
    const finding = {
      title: titles.get(id) ?? '',
      file: row?.file ?? null,
      line: row?.line ?? null,
      detail: row?.detail ?? null,
      ...(broughtImages.length > 0 ? { attachments: broughtImages } : {}),
    };
    addMergedSources(cwd, survivorId, [{ ...report, finding }, ...nested]);
    for (const parent of report.fromFeatures) {
      if (parent !== survivorId && getItem(cwd, parent)) {
        addDependency({ projectCwd: cwd, fromFeature: survivorId, toFeature: parent, type: 'discovered-from' });
      }
    }
    await removePlanLine(project, id, titles.get(id) ?? id);
    updateItem(cwd, id, { status: 'cancelled' });
    setDupGroup(cwd, [id], null);
  }
  // A group of one is no group.
  const left = groupOf(waiting());
  if (left.length <= 1) setDupGroup(cwd, left, null);
  logger.info({ cwd, survivor: survivorId, merged: ids }, 'factory: merged duplicates in triage');
  return { featureId: survivorId, action: 'merge', item: getItem(cwd, survivorId), merged: ids };
}

/**
 * Put a cancelled loose item back in triage, under the same feature id, with its history:
 * its runs, check results, build reports, parks and intake row are keyed by that id and
 * were never deleted. Its run state starts over, since its worktree went with the cancel.
 * Refused (409) when there is nothing to take up again: not cancelled, backlogged (that has
 * its own way back), a track's feature (send the track again), or its PROJECT.md line
 * ticked or gone (dismiss and merge delete it); and while the cancel still holds its worktree.
 * `isRunning` is the dispatcher's (passed in: it imports this module).
 */
export function reopenItem(
  project: RegistryProject,
  featureId: string,
  isRunning: (unitKey: string) => boolean
): { featureId: string; item: FactoryItem | null } {
  const cwd = project.cwd;
  const item = getItem(cwd, featureId);
  if (!item) throw new TriageError(404, `${featureId} is not a factory item of this project`);
  if (item.status !== 'cancelled') throw new TriageError(409, `${featureId} is not cancelled (it is ${item.status})`);
  if (getIntake(cwd, featureId)?.status === 'backlog') throw new TriageError(409, `${featureId} is in the backlog; send it back to triage from there`);
  if (isTrackWorkflow(item.workflow)) {
    throw new TriageError(409, `${featureId} was sent with its track; send "${item.trackName}" to the factory again instead`);
  }
  const line = allFeatures(readProjectPlan(project).doc).find((f) => f.id === featureId);
  if (!line || line.status === 'done') throw new TriageError(409, `${featureId} has no pending line in PROJECT.md any more; nothing to reopen`);
  if (isRunning(unitKey(cwd, featureId))) throw new TriageError(409, `${featureId} is still being cancelled; try again in a moment`);
  const left = getRunState(cwd, featureId)?.worktreePath;
  if (left && existsSync(left)) {
    throw new TriageError(409, `${featureId} still has the worktree of its cancelled run at ${left}; remove that folder first`);
  }
  const next = getDatabase().transaction(() => {
    deleteRunState(cwd, featureId);
    return updateItem(cwd, featureId, { status: 'triage', step: TRIAGE_STEP });
  })();
  logger.info({ cwd, featureId }, 'factory: reopened a cancelled item into triage');
  return { featureId, item: next };
}

export type BacklogAction = 'send' | 'triage';
export const BACKLOG_ACTIONS: readonly BacklogAction[] = ['send', 'triage'];

export interface BacklogResult {
  featureId: string;
  action: BacklogAction;
  item: FactoryItem | null;
}

/**
 * Take a backlogged item out of the backlog: `send` queues it in the factory
 * (shaping first, as an accepted triage item), `triage` puts it back in
 * triage to decide again. Refused (409) when it is not backlogged, or when
 * its PROJECT.md line is gone or ticked: there is nothing left to build.
 */
export async function backlogAction(project: RegistryProject, featureId: string, action: unknown): Promise<BacklogResult> {
  if (!(BACKLOG_ACTIONS as readonly unknown[]).includes(action)) {
    throw new TriageError(400, `action must be one of ${BACKLOG_ACTIONS.join(', ')}`);
  }
  const item = getItem(project.cwd, featureId);
  if (!item) throw new TriageError(404, `${featureId} is not a factory item of this project`);
  if (item.status !== 'cancelled' || getIntake(project.cwd, featureId)?.status !== 'backlog') {
    throw new TriageError(409, `${featureId} is not in the backlog (it is ${item.status})`);
  }
  const line = allFeatures(readProjectPlan(project).doc).find((f) => f.id === featureId);
  if (!line || line.status === 'done') {
    throw new TriageError(409, `${featureId} has no pending line in PROJECT.md any more; nothing to ${action === 'send' ? 'send' : 'triage'}`);
  }
  const act = action as BacklogAction;
  const next = getDatabase().transaction(() => {
    const patch = act === 'send' ? { status: 'open' as const, step: null } : { status: 'triage' as const, step: TRIAGE_STEP };
    const item = updateItem(project.cwd, featureId, patch);
    setIntakeStatus(project.cwd, featureId, null);
    return item;
  })();
  return { featureId, action: act, item: next };
}
