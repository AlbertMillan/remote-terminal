import { readFileSync } from 'fs';
import { isAbsolute, join, relative } from 'path';
import type {
  FactoryBuildReport,
  FactoryCriterionStatus,
  FactoryReportItem,
} from '../../shared/protocol.js';
import { getConfig } from '../config.js';
import { getDatabase } from '../db/schema.js';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';
import { resolveInWorktree } from '../worktrees/resolve.js';
import type { UnitFeature } from './deps.js';
import { extractSection } from './handoff.js';
import { getIntake } from './intake-store.js';

export type { FactoryBuildReport, FactoryCriterionStatus, FactoryReportItem } from '../../shared/protocol.js';

const logger = createLogger('factory-report');

/**
 * Structured brief and parsed report (project/factory-context-controls.md, f-8odgyi).
 *
 * A build run (implement, a track's features) is briefed under fixed headings with
 * numbered criteria C1..Cn read from its spec, and must end its reply with a report
 * under fixed headings. The report is parsed here, never trusted as prose: a
 * criterion it does not place, a missing heading or an Open·blocking line makes it
 * BLOCKING, and the merge step parks on a blocking report (`reportGate()`) instead
 * of letting it pass silently. Stored per run in `factory_build_reports` for the
 * board's Decision drawer; like check results, never deleted.
 */

// ---------------------------------------------------------------------------
// The brief

/** A criterion of the brief: `C1`… in brief order. */
export interface Criterion {
  id: string;
  text: string;
}

const MAX_CRITERIA = 12;
const MAX_SECTION = 2500;
const clip = (text: string, max = MAX_SECTION) => (text.length > max ? `${text.slice(0, max)}\n… (cut)` : text);

/** The bullets of a markdown section body, a wrapped bullet's lines joined. */
export function bullets(body: string | null): string[] {
  if (!body) return [];
  const out: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) out.push(item[1].trim());
    else if (line.trim() && out.length > 0 && /^\s/.test(line)) out[out.length - 1] += ` ${line.trim()}`;
  }
  return out.filter(Boolean);
}

/** A spec file's text, read inside the worktree only; null when it cannot be. */
export function readSpec(worktreePath: string, spec: string | null): string | null {
  if (!spec) return null;
  const path = resolveInWorktree(worktreePath, spec);
  if (!path) return null;
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * A feature's spec text: a planned spec from inside the worktree, or the item's own
 * shaped spec, which shaping keeps under `<dataDir>/factory/` (shape-step.ts). That
 * one path, as the intake records it, is the only absolute path read; null otherwise.
 */
export function readFeatureSpec(projectCwd: string, worktreePath: string, feature: UnitFeature): string | null {
  const spec = feature.spec;
  if (!spec || !isAbsolute(spec)) return readSpec(worktreePath, spec);
  try {
    const own = getIntake(projectCwd, feature.id)?.specPath;
    if (!own || pathKey(own) !== pathKey(spec)) return null;
    const root = join(getConfig().persistence.dataDir, 'factory');
    return readSpec(root, relative(root, spec));
  } catch (error) {
    logger.warn({ error, projectCwd, featureId: feature.id }, 'factory: could not read a shaped spec');
    return null;
  }
}

/** A bullet naming only other features: in a spec shared by a track, it is theirs. */
function onlyOthers(bullet: string, featureId: string): boolean {
  const ids: string[] = bullet.match(/\bf-[a-z0-9]{6}\b/g) ?? [];
  return ids.length > 0 && !ids.includes(featureId);
}

const DECISION_SECTIONS = ['Assumptions (made while shaping)', 'Decided', 'Design decisions'];

/**
 * A spec's design decisions for one feature, which bind its build and its review:
 * what shaping assumed, what the user decided when it asked, and a planned spec's
 * own "Design decisions" bullets.
 */
export function designDecisions(specText: string | null, featureId: string): string[] {
  if (!specText) return [];
  return DECISION_SECTIONS.flatMap((heading) => bullets(extractSection(specText, heading))).filter(
    (b) => !/^\(none\)\.?$/i.test(b) && !onlyOthers(b, featureId)
  );
}

const textKey = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The feature's criteria: its own "Planned changes" line (the one naming its id),
 * the spec's "Verification" (or "Criteria") bullets, then a shaped spec's requirements.
 * A feature with no spec, or a spec with none of those, gets its request's requirements
 * (an unshaped small item, small-item.ts), or else one criterion: its title.
 *
 * Two caps of MAX_CRITERIA each: one for everything above except the spec's requirements,
 * and one for those requirements, or acceptance criteria that restate them in other words
 * would push later requirements out of the brief and the merge gate. A requirement that
 * repeats a kept criterion, another requirement or a decision takes no slot. The spec's
 * design decisions come last and are outside both caps: no cap drops one, or a build
 * could depart from it with a report that passes the merge gate.
 */
export function criteriaFor(feature: UnitFeature, specText: string | null, requirements: string[] = []): Criterion[] {
  const texts: string[] = [];
  let asked: string[] = [];
  if (specText) {
    const planned = bullets(extractSection(specText, 'Planned changes')).filter((b) => b.includes(feature.id));
    texts.push(...planned);
    const verification =
      extractSection(specText, 'Verification') ?? extractSection(specText, 'Criteria') ?? extractSection(specText, 'Acceptance criteria');
    texts.push(...bullets(verification).filter((b) => !onlyOthers(b, feature.id)));
    asked = bullets(extractSection(specText, 'Requirements (from the request)')).filter((b) => !onlyOthers(b, feature.id));
  }
  if (texts.length === 0 && asked.length === 0) texts.push(...requirements);
  if (texts.length === 0 && asked.length === 0) texts.push(`${feature.title}: works as the title says, with tests`);
  const decisions = designDecisions(specText, feature.id);
  // A text that is also a decision is listed once, as the decision.
  const seen = new Set(decisions.map(textKey));
  const unique = (xs: string[]) => [...new Map(xs.map((x) => [textKey(x), x])).values()];
  const capped = (xs: string[]) => unique(xs).filter((t) => !seen.has(textKey(t))).slice(0, MAX_CRITERIA);
  // A criterion a requirement repeats keeps its place and takes the requirement's text.
  const askedAs = new Map(asked.map((t) => [textKey(t), t]));
  const plain = capped(texts).map((t) => askedAs.get(textKey(t)) ?? t);
  // Only the kept criteria: a requirement equal to one the cap dropped still needs its place.
  for (const t of plain) seen.add(textKey(t));
  const all = [...plain, ...capped(asked), ...unique(decisions).map((d) => `Design decision: ${d}`)];
  return all.map((text, i) => ({ id: `C${i + 1}`, text }));
}

export interface BriefInput {
  feature: UnitFeature;
  /** The spec's text (readSpec), or null. */
  specText: string | null;
  /** The project's declared check commands (QA.md, PROJECT.md `verify:`). */
  verifyCommands: string[];
  /** More context the step already has: a mockup reference, a track's handoff. */
  context?: string;
  /**
   * The request's requirements (intake), the brief of an item with no spec: a small
   * item skips shaping (small-item.ts). Criteria only when the spec gives none.
   */
  requirements?: string[];
}

/** The six fixed headings a build report ends with, in order. */
export const REPORT_HEADINGS = ['Summary', 'Closed', 'Open·blocking', 'Unverified', 'Open·note', 'To review'] as const;

/** The brief a build run starts from, under fixed headings, its criteria numbered. */
export function buildBrief(b: BriefInput): { text: string; criteria: Criterion[] } {
  const { feature, specText } = b;
  const requirements = b.requirements ?? [];
  const criteria = criteriaFor(feature, specText, requirements);
  const noSpec = requirements.length > 0 ? 'No spec: the title and the criteria below (the request\'s requirements) are the brief.' : 'No spec: the title is the brief.';
  const goal = specText ? (extractSection(specText, 'Goal') ?? extractSection(specText, 'What and why')) : null;
  const outOfScope = specText ? extractSection(specText, 'Out of scope') : null;
  const commands = b.verifyCommands.length ? b.verifyCommands.map((c) => `- \`${c}\``).join('\n') : '- (the project declares no check commands: run its own test command)';
  const text = `## What and why
${feature.id}: ${feature.title}${goal ? `\n${clip(goal.trim())}` : ''}

## Context
${feature.spec ? `Spec: ${feature.spec} (read it first; it is approved).` : noSpec}${b.context ? `\n${b.context.trim()}` : ''}

## Criteria
${criteria.map((c) => `- ${c.id}: ${c.text}`).join('\n')}

## Out of scope
${outOfScope ? clip(outOfScope.trim()) : 'Anything the criteria do not ask for: no unrelated refactors.'}

## How to test
Write the tests the criteria call for, then run:
${commands}

## Constraints
- Match the surrounding code's conventions; add no dependency.
- Do not commit; the factory commits your work.
- Where the spec leaves a decision open, make the sensible choice and list it under "## Assumptions".`;
  return { text, criteria };
}

/** What the run is told to end its reply with. */
export function reportInstruction(criteria: Criterion[]): string {
  return `Your final message must include this report, every heading present, in this order
("None." under one with nothing in it). Place EVERY criterion (${criteria.map((c) => c.id).join(', ')}) in
exactly one of Closed, Open·blocking, Unverified or Open·note, starting its line with the id:
one entry per criterion, except that one Closed entry may close several with their ids listed
before the colon ("- C1 / C2: …").

## Summary
<two or three sentences: what you changed>
## Closed
- C1: <met; the file and the test that shows it>
## Open·blocking
- C2: <not met, and what stops it>
## Unverified
- C3: <done, but not checked: why>
## Open·note
- C4: <left on purpose or partly; why it need not block>
## To review
- <what a reviewer should look at closely: a risky change, a judgment call>

A criterion you leave out counts as Open·blocking and stops the merge.`;
}

// ---------------------------------------------------------------------------
// The parser

type SectionKey = 'closed' | 'openBlocking' | 'unverified' | 'openNote' | 'toReview';

/** Heading text reduced to its letters, so `Open·blocking`, `Open - blocking` and `OPEN BLOCKING:` match. */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');

const SECTIONS: { heading: (typeof REPORT_HEADINGS)[number]; key: SectionKey | 'summary'; status?: FactoryCriterionStatus }[] = [
  { heading: 'Summary', key: 'summary' },
  { heading: 'Closed', key: 'closed', status: 'closed' },
  { heading: 'Open·blocking', key: 'openBlocking', status: 'open-blocking' },
  { heading: 'Unverified', key: 'unverified', status: 'unverified' },
  { heading: 'Open·note', key: 'openNote', status: 'open-note' },
  { heading: 'To review', key: 'toReview' },
];

/** Worst first: a criterion placed twice takes the worse. */
const SEVERITY: FactoryCriterionStatus[] = ['unanswered', 'open-blocking', 'unverified', 'open-note', 'closed'];

/** The last body of each report heading in `text`, keyed by its normalised name. */
function reportSections(text: string): Map<string, string> {
  const wanted = new Set(REPORT_HEADINGS.map(norm));
  const lines = text.split(/\r?\n/);
  const found = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(lines[i]);
    if (!m) continue;
    const key = norm(m[2]);
    if (!wanted.has(key)) continue;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (/^#{1,6}\s/.test(lines[j])) break;
      body.push(lines[j]);
    }
    // The last one wins: a reply that quotes the template before its own report.
    found.set(key, body.join('\n').trim());
  }
  return found;
}

const isNone = (s: string) => /^(none|n\/a|nothing|-|—)\.?$/i.test(s.trim());

/** Whether a section body says only "nothing", plain or bulleted (`- None.`). */
const saysNone = (body: string) =>
  body
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .every((l) => isNone(l) || isNone(l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')));

/** `C2` when an item names a criterion of the brief, else null. */
function criterionOf(text: string, ids: Set<string>): string | null {
  for (const m of text.matchAll(/\bC(\d{1,2})\b/g)) {
    const id = `C${Number(m[1])}`;
    if (ids.has(id)) return id;
  }
  return null;
}

/** A list of criterion ids opening an item, up to its colon: `C8 / C16:`, `**C1, C2 and C3:**`. */
const LEADING_IDS = /^[\s*_`]*(C\d{1,2}(?:[*_`]*\s*(?:,(?:\s*(?:and\b|&))?|\/|&|and\b)\s*[*_`]*C\d{1,2})*)[*_`]*\s*:/;

/** Every criterion of the brief that the list opening `text` names; [] without such a list. */
function leadingCriteria(text: string, ids: Set<string>): string[] {
  const list = LEADING_IDS.exec(text)?.[1] ?? '';
  return [...list.matchAll(/C(\d{1,2})/g)].map((m) => `C${Number(m[1])}`).filter((id) => ids.has(id));
}

export type ParsedReport = Omit<FactoryBuildReport, 'id' | 'step' | 'featureId' | 'runId' | 'createdAt'>;

/** A build run's reply as a report against its brief's criteria. Never throws. */
export function parseReport(reply: string, criteria: Criterion[]): ParsedReport {
  const sections = reportSections(reply ?? '');
  const ids = new Set(criteria.map((c) => c.id));
  const out: ParsedReport = {
    summary: '',
    closed: [],
    openBlocking: [],
    unverified: [],
    openNote: [],
    toReview: [],
    criteria: [],
    missingHeadings: [],
    blocking: false,
  };
  const status = new Map<string, FactoryCriterionStatus>();
  for (const s of SECTIONS) {
    const body = sections.get(norm(s.heading));
    if (body === undefined) {
      out.missingHeadings.push(s.heading);
      continue;
    }
    if (s.key === 'summary') {
      out.summary = isNone(body) ? '' : body;
      continue;
    }
    const items: FactoryReportItem[] = bullets(body)
      .filter((t) => !isNone(t))
      .map((t) => ({ text: t, criterion: criterionOf(t, ids) }));
    // Prose with no bullets is still one item, not nothing.
    if (items.length === 0 && !saysNone(body)) items.push({ text: body, criterion: criterionOf(body, ids) });
    out[s.key] = items;
    if (!s.status) continue;
    for (const item of items) {
      if (!item.criterion) continue;
      // One Closed entry may answer several criteria (`C8 / C16: …`); `criterion` holds the first.
      const named = s.status === 'closed' ? [item.criterion, ...leadingCriteria(item.text, ids)] : [item.criterion];
      for (const id of named) {
        const before = status.get(id);
        if (!before || SEVERITY.indexOf(s.status) < SEVERITY.indexOf(before)) status.set(id, s.status);
      }
    }
  }
  out.criteria = criteria.map((c) => ({ id: c.id, text: c.text, status: status.get(c.id) ?? 'unanswered' }));
  out.blocking =
    out.openBlocking.length > 0 || out.missingHeadings.length > 0 || out.criteria.some((c) => c.status === 'unanswered' || c.status === 'open-blocking');
  return out;
}

/** The marker line a fix run's per-feature report starts with when several features are open. */
export const reportMarker = (featureId: string) => `## Report for ${featureId}`;

type BlockingInput = Pick<FactoryBuildReport, 'featureId' | 'criteria' | 'openBlocking' | 'missingHeadings'>;

/** The criteria a blocking report left open, with their original ids (C3, C5…), not renumbered. */
export function openCriteria(r: Pick<FactoryBuildReport, 'criteria'>): Criterion[] {
  return r.criteria.filter((c) => c.status === 'unanswered' || c.status === 'open-blocking').map((c) => ({ id: c.id, text: c.text }));
}

/**
 * What a fix run is told to end with when earlier build reports block the merge: one
 * report per blocking feature, against only the items that report left open. The
 * answers are merged into the stored report (mergeFixReport), so a fix that closes
 * them supersedes it (blockingReports() reads each feature's newest).
 */
export function fixReportInstruction(blocking: BlockingInput[]): string {
  const single = blocking.length === 1;
  const parts = blocking.map((r) => {
    const open = openCriteria(r);
    const notes: string[] = [];
    if (r.missingHeadings.length) notes.push(`The earlier report was missing these headings: ${r.missingHeadings.join(', ')}.`);
    const loose = r.openBlocking.filter((i) => !i.criterion);
    if (loose.length) notes.push(`Also open: ${loose.map((i) => i.text).join('; ')}`);
    const list = open.length ? `Open criteria of ${r.featureId}:\n${open.map((c) => `- ${c.id}: ${c.text}`).join('\n')}\n\n` : '';
    const instruction = open.length
      ? reportInstruction(open)
      : 'Your final message must include a report with every heading present, in this order: Summary, Closed, Open·blocking, Unverified, Open·note, To review ("None." under one with nothing in it).';
    return `${single ? '' : `Start this report with the line "${reportMarker(r.featureId ?? '')}".\n`}${list}${notes.length ? `${notes.join('\n')}\n\n` : ''}${instruction}`;
  });
  return `Earlier build reports left work open. Re-check only the open items below against the code as it now stands and end with ${
    single ? 'a report' : 'one report per feature'
  }, so the merge gate can see what the fix closed.\n\n${parts.join('\n\n')}`;
}

/**
 * Items with the same text (whitespace and case aside) kept once, first one wins. Each fix
 * round merges into the previous merged report, and agents repeat their review notes, so
 * without this the To review list grows by a copy every round.
 */
function uniqueByText(items: FactoryReportItem[]): FactoryReportItem[] {
  const seen = new Set<string>();
  return items.filter((i) => {
    const key = i.text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The stored blocking report with a fix run's answers merged in: the open criteria take
 * the fix run's status, every other item keeps its stored one. The gate then judges the
 * merged report like any other.
 */
export function mergeFixReport(stored: BlockingInput & ParsedReport, reply: string): ParsedReport {
  const open = openCriteria(stored);
  const ids = new Set(open.map((c) => c.id));
  const fresh = parseReport(reply, open);
  const answered = new Map(fresh.criteria.map((c) => [c.id, c.status]));
  // A reply with no Open·blocking heading has not answered what was open-blocking: those
  // items stay as stored, or the next round is never asked about them.
  const silent = fresh.missingHeadings.includes('Open·blocking');
  const held = new Set(silent ? stored.criteria.filter((c) => c.status === 'open-blocking').map((c) => c.id) : []);
  const answers = (items: FactoryReportItem[]) => items.filter((i) => i.criterion === null || !held.has(i.criterion));
  // Loose items (no criterion) stay, except open-blocking ones, which the fix re-answers.
  const kept = (items: FactoryReportItem[]) => items.filter((i) => i.criterion === null || !ids.has(i.criterion));
  const keptBlocking = (items: FactoryReportItem[]) => items.filter((i) => i.criterion !== null && !ids.has(i.criterion));
  const out: ParsedReport = {
    summary: fresh.summary || stored.summary,
    closed: [...kept(stored.closed), ...answers(fresh.closed)],
    openBlocking: silent ? stored.openBlocking : [...keptBlocking(stored.openBlocking), ...fresh.openBlocking],
    unverified: [...kept(stored.unverified), ...answers(fresh.unverified)],
    openNote: [...kept(stored.openNote), ...answers(fresh.openNote)],
    toReview: uniqueByText([...stored.toReview, ...fresh.toReview]),
    criteria: stored.criteria.map((c) => (ids.has(c.id) && !held.has(c.id) ? { ...c, status: answered.get(c.id) ?? c.status } : c)),
    missingHeadings: fresh.missingHeadings,
    blocking: false,
  };
  out.blocking = out.openBlocking.length > 0 || out.missingHeadings.length > 0 || out.criteria.some((c) => c.status === 'unanswered' || c.status === 'open-blocking');
  return out;
}

/** Whether a reply holds any report heading at all, whoever it is for. */
export function hasReportHeadings(reply: string): boolean {
  return reportSections(reply ?? '').size > 0;
}

/** Whether a chunk holds a report heading twice: a second report may be inside it. */
function repeatsHeading(chunk: string): boolean {
  const wanted = new Set(REPORT_HEADINGS.map(norm));
  const seen = new Set<string>();
  for (const line of chunk.split('\n')) {
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    const key = m ? norm(m[1]) : '';
    if (!wanted.has(key)) continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/**
 * A fix run's reply as one chunk per feature: split at each feature's marker heading (any
 * level, text may follow the id). With one feature the whole reply is its report. A
 * feature with no marker gets an empty chunk (so its report is blocking: nothing
 * answered). Its report may then sit inside another's chunk, where the last heading
 * wins and the ids (C1…) overlap, so a chunk with a repeated heading is emptied too.
 */
export function splitFeatureReports(reply: string, featureIds: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (featureIds.length === 1) {
    out.set(featureIds[0], reply ?? '');
    return out;
  }
  const markers = featureIds.map((id) => ({ id, line: new RegExp(`^\\s*#{1,6}\\s*report\\s+for\\W*${id}(?![a-z0-9])`, 'i') }));
  let current: string | null = null;
  for (const line of (reply ?? '').split(/\r?\n/)) {
    const hit = markers.find((m) => m.line.test(line));
    if (hit) {
      current = hit.id;
      out.set(current, '');
    } else if (current) out.set(current, `${out.get(current)}${line}\n`);
  }
  if (featureIds.some((id) => !out.has(id))) {
    for (const [id, chunk] of out) if (repeatsHeading(chunk)) out.set(id, '');
  }
  for (const id of featureIds) if (!out.has(id)) out.set(id, '');
  return out;
}

/** Why a report blocks, one line each, for a park reason or a fix prompt. */
export function blockingLines(r: Pick<FactoryBuildReport, 'openBlocking' | 'criteria' | 'missingHeadings'>): string[] {
  const lines = r.openBlocking.map((i) => `open: ${i.text}`);
  for (const c of r.criteria) if (c.status === 'unanswered') lines.push(`not answered: ${c.id} ${c.text}`);
  if (r.missingHeadings.length) lines.push(`report headings missing: ${r.missingHeadings.join(', ')}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Storage

interface ReportRow {
  id: number;
  step: string;
  feature_id: string | null;
  run_id: number | null;
  report: string;
  created_at: string;
}

function toReport(row: ReportRow): FactoryBuildReport | null {
  try {
    const parsed = JSON.parse(row.report) as ParsedReport;
    return { id: row.id, step: row.step, featureId: row.feature_id, runId: row.run_id, createdAt: row.created_at, ...parsed };
  } catch {
    return null;
  }
}

export interface ReportToRecord {
  step: string;
  featureId: string | null;
  /** The build run's session: its agent_runs row is looked up by it and the step. */
  sessionId: string | null;
  report: ParsedReport;
}

/** Store one build run's parsed report. Never throws: a build is not failed by its bookkeeping. */
export function recordBuildReport(projectCwd: string, unitId: string, r: ReportToRecord, now = Date.now()): FactoryBuildReport | null {
  try {
    const db = getDatabase();
    const run = r.sessionId
      ? (db
          .prepare('SELECT id FROM agent_runs WHERE session_id = ? AND stage = ? ORDER BY id DESC LIMIT 1')
          .get(r.sessionId, r.step) as { id: number } | undefined)
      : undefined;
    const createdAt = new Date(now).toISOString();
    const info = db
      .prepare(
        `INSERT INTO factory_build_reports (project_key, project_cwd, unit_id, step, feature_id, run_id, report, blocking, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pathKey(projectCwd), projectCwd, unitId, r.step, r.featureId, run?.id ?? null, JSON.stringify(r.report), r.report.blocking ? 1 : 0, createdAt);
    return { id: Number(info.lastInsertRowid), step: r.step, featureId: r.featureId, runId: run?.id ?? null, createdAt, ...r.report };
  } catch (error) {
    logger.warn({ error, projectCwd, unitId, step: r.step }, 'factory: could not record a build report');
    return null;
  }
}

/** A unit's build reports, oldest first; `since` (ISO) limits them to one run state. */
export function listBuildReports(projectCwd: string, unitId: string, since?: string): FactoryBuildReport[] {
  try {
    const rows = getDatabase()
      .prepare(
        `SELECT id, step, feature_id, run_id, report, created_at FROM factory_build_reports
          WHERE project_key = ? AND unit_id = ? AND created_at >= ? ORDER BY id`
      )
      .all(pathKey(projectCwd), unitId, since ?? '') as ReportRow[];
    return rows.map(toReport).filter((r): r is FactoryBuildReport => r !== null);
  } catch (error) {
    logger.warn({ error, projectCwd, unitId }, 'factory: could not read build reports');
    return [];
  }
}

/**
 * The merge gate: each feature's newest report in this run state, the blocking
 * ones. A feature with no report (built before reports, or by a terminal session)
 * is not held: there was no brief to answer.
 */
export function blockingReports(projectCwd: string, unitId: string, featureIds: string[], since?: string): FactoryBuildReport[] {
  const latest = new Map<string, FactoryBuildReport>();
  for (const r of listBuildReports(projectCwd, unitId, since)) if (r.featureId && featureIds.includes(r.featureId)) latest.set(r.featureId, r);
  return [...latest.values()].filter((r) => r.blocking);
}

/**
 * blockingReports() as a yes/no, from the table's `feature_id` and `blocking` columns
 * alone: the board asks it for every unit on every push, so it parses no report JSON.
 * Never throws (false).
 */
export function hasBlockingReport(projectCwd: string, unitId: string, featureIds: string[], since?: string): boolean {
  try {
    const rows = getDatabase()
      .prepare(
        `SELECT feature_id, blocking FROM factory_build_reports
          WHERE project_key = ? AND unit_id = ? AND created_at >= ? ORDER BY id`
      )
      .all(pathKey(projectCwd), unitId, since ?? '') as { feature_id: string | null; blocking: number }[];
    const latest = new Map<string, boolean>();
    for (const r of rows) if (r.feature_id && featureIds.includes(r.feature_id)) latest.set(r.feature_id, r.blocking === 1);
    return [...latest.values()].some(Boolean);
  } catch (error) {
    logger.warn({ error, projectCwd, unitId }, 'factory: could not read build reports');
    return false;
  }
}

/** `progress.notes` key: the blocking reports (ids, comma-joined) the merge last parked on (steps.ts `reportGate()`). */
export const REPORT_GATE_NOTE = 'report-gate';
/** How `reportGate()`'s park reason starts; the board tells that park from any other at merge by it. */
export const REPORT_GATE_REASON = 'build report leaves work open';

/**
 * The report ids a unit's merge is parked on, or [] when it is not parked by the
 * report gate. The note alone is not enough: it stays after a release (so the same
 * reports pass), while the park reason is cleared.
 */
export function reportGateIds(parkReason: string | null | undefined, notes: Record<string, string> | undefined): number[] {
  if (!parkReason?.startsWith(REPORT_GATE_REASON)) return [];
  return (notes?.[REPORT_GATE_NOTE] ?? '')
    .split(',')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
}
