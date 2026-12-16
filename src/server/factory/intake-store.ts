import { getDatabase } from '../db/schema.js';
import { pathKey } from '../utils/paths.js';
import { CLOSED_STATUSES } from './types.js';

/**
 * What intake and shaping know about a loose item (`factory_intake`,
 * migration 027). The item store holds its execution state; PROJECT.md its
 * line. This holds the rest: the requirements intake split off the ask, the
 * "mockup first" flag, the spec shaping wrote and the files it expects to
 * touch (shown to later items' shaping), its assumptions, and a blocking question with
 * the session that asked it, which the answer resumes.
 */

/**
 * Where an item came from: intake of free-form text, work an agent or session
 * discovered, a follow-up filed from a review (`POST …/factory/followups`), or a bug
 * reported from the page (`POST /api/factory/report`).
 */
export type IntakeSource = 'intake' | 'discovered' | 'review' | 'bug';

/**
 * How much process an item gets (small-item.ts): `small` skips shape, self-review
 * and summary. Stored as the effective size, after the sender's override.
 */
export type ItemSize = 'small' | 'normal';

const SOURCES: readonly IntakeSource[] = ['intake', 'discovered', 'review', 'bug'];

/** A review finding's weight, as the check findings use it (critical blocks an approve). */
export type FindingSeverity = 'critical' | 'important' | 'nice';

export const FINDING_SEVERITIES: readonly FindingSeverity[] = ['critical', 'important', 'nice'];

/**
 * Who filed an item, so triage can show it and a reader can find the run
 * (project/review-follow-ups.md). Every field may be null: an old row, or a
 * filing path that has no such thing (a session has no step).
 */
export interface IntakeOrigin {
  /** The Claude session id of the run that reported it (agent_runs.session_id). */
  runId: string | null;
  /** The factory unit it was found on (`f-…`, `track:<name>`, `lane:<track>:<n>`). */
  unitId: string | null;
  /** The step that found it (implement, review, …). */
  stage: string | null;
  /** The claude-remote terminal session that filed it (`cr factory …`). */
  sessionId: string | null;
}

/** A filed item's own state beside its factory item's: kept in the backlog. */
export type IntakeStatus = 'backlog';

export const NO_ORIGIN: IntakeOrigin = { runId: null, unitId: null, stage: null, sessionId: null };

/** One report of an item: who filed it, from where, and when (kept on the survivor of a merge). */
export interface IntakeReporter {
  /** The item that report was filed as (the survivor's own id for its own report). */
  featureId: string;
  source: IntakeSource;
  origin: IntakeOrigin;
  /** The features it was found on (its `discovered-from` edges when it was filed). */
  fromFeatures: string[];
  at: string;
  /** What a merged duplicate said, for the survivor's briefs (report.ts `withMergedFindings`); absent on an own report and on older rows. */
  finding?: MergedFinding;
}

export interface MergedFinding {
  title: string;
  file: string | null;
  line: number | null;
  detail: string | null;
  /** The images its merge added to the survivor's attachments; absent when none, and on older rows. */
  attachments?: string[];
}

/** A question shaping cannot proceed without: options to pick from and the one it would take. */
export interface ShapeQuestion {
  question: string;
  options: string[];
  default: string;
}

export interface IntakeRecord {
  projectCwd: string;
  featureId: string;
  source: IntakeSource;
  requirements: string[];
  mockupFirst: boolean;
  /** Its effective size; `normal` for an old row (NULL) or anything unknown. */
  size: ItemSize;
  /** Free text that came with discovered work (what was seen, where), or a whole bug report (report.ts). */
  detail: string | null;
  /** Absolute paths of the images Add work attached (factory/attachments.ts). */
  attachments: string[];
  /** The shaped spec's file; null until shaping wrote one. */
  specPath: string | null;
  /** Files shaping expects the item to touch; null until shaped. */
  files: string[] | null;
  assumptions: string[];
  question: ShapeQuestion | null;
  answer: string | null;
  shapeSessionId: string | null;
  origin: IntakeOrigin;
  /** The features it was filed as found on, whether or not they are factory items. */
  fromFeatures: string[];
  severity: FindingSeverity | null;
  /** The file (and line) a finding names, repo-relative. */
  file: string | null;
  line: number | null;
  /** Its likely-duplicate group (factory/duplicates.ts): the group's first item's id; null alone. */
  dupGroup: string | null;
  /** Reports of the duplicates merged into it. */
  mergedSources: IntakeReporter[];
  /** `backlog`: taken out of triage to keep for later (its item is cancelled); null otherwise. */
  status: IntakeStatus | null;
  /** When it got that status. */
  statusAt: string | null;
  /** Resolved from triage as already done outside the factory: how (required); null otherwise. */
  resolutionNote: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  project_key: string;
  feature_id: string;
  source: string;
  requirements: string;
  mockup_first: number;
  detail: string | null;
  attachments: string | null;
  spec_path: string | null;
  files: string | null;
  assumptions: string;
  question: string | null;
  answer: string | null;
  shape_session_id: string | null;
  source_run_id: string | null;
  source_unit_id: string | null;
  source_stage: string | null;
  source_session_id: string | null;
  source_from: string | null;
  severity: string | null;
  file: string | null;
  line: number | null;
  dup_group: string | null;
  merged_sources: string | null;
  status: string | null;
  status_at: string | null;
  resolution_note?: string | null;
  resolved_at?: string | null;
  size?: string | null;
  created_at: string;
  updated_at: string;
}

function json<T>(text: string | null, fallback: T): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function finding(v: unknown): { finding?: MergedFinding } {
  if (v === null || typeof v !== 'object') return {};
  const f = v as Record<string, unknown>;
  return {
    finding: {
      title: typeof f.title === 'string' ? f.title : '',
      file: typeof f.file === 'string' ? f.file : null,
      line: typeof f.line === 'number' ? f.line : null,
      detail: typeof f.detail === 'string' ? f.detail : null,
      ...(strings(f.attachments).length > 0 ? { attachments: strings(f.attachments) } : {}),
    },
  };
}

function reporters(v: unknown): IntakeReporter[] {
  if (!Array.isArray(v)) return [];
  return v.filter(
    (r): r is IntakeReporter =>
      r !== null && typeof r === 'object' && typeof (r as IntakeReporter).featureId === 'string' && typeof (r as IntakeReporter).at === 'string'
  ).map((r) => ({
    featureId: r.featureId,
    source: (SOURCES as readonly unknown[]).includes(r.source) ? r.source : 'intake',
    origin: { ...NO_ORIGIN, ...(r.origin && typeof r.origin === 'object' ? r.origin : {}) },
    fromFeatures: strings(r.fromFeatures),
    at: r.at,
    ...finding(r.finding),
  }));
}

function toRecord(projectCwd: string, row: Row): IntakeRecord {
  const files = row.files === null ? null : strings(json<unknown>(row.files, []));
  return {
    projectCwd,
    featureId: row.feature_id,
    source: (SOURCES as readonly string[]).includes(row.source) ? (row.source as IntakeSource) : 'intake',
    requirements: strings(json<unknown>(row.requirements, [])),
    mockupFirst: row.mockup_first === 1,
    size: row.size === 'small' ? 'small' : 'normal',
    detail: row.detail,
    attachments: strings(json<unknown>(row.attachments, [])),
    specPath: row.spec_path,
    files,
    assumptions: strings(json<unknown>(row.assumptions, [])),
    question: json<ShapeQuestion | null>(row.question, null),
    answer: row.answer,
    shapeSessionId: row.shape_session_id,
    origin: {
      runId: row.source_run_id,
      unitId: row.source_unit_id,
      stage: row.source_stage,
      sessionId: row.source_session_id,
    },
    fromFeatures: strings(json<unknown>(row.source_from ?? null, [])),
    severity: (FINDING_SEVERITIES as readonly (string | null)[]).includes(row.severity) ? (row.severity as FindingSeverity) : null,
    file: row.file,
    line: row.line,
    dupGroup: row.dup_group ?? null,
    mergedSources: reporters(json<unknown>(row.merged_sources ?? null, [])),
    status: row.status === 'backlog' ? 'backlog' : null,
    statusAt: row.status_at ?? null,
    resolutionNote: row.resolution_note ?? null,
    resolvedAt: row.resolved_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface NewIntake {
  projectCwd: string;
  featureId: string;
  source: IntakeSource;
  requirements?: string[];
  mockupFirst?: boolean;
  /** Omitted: normal. */
  size?: ItemSize;
  detail?: string | null;
  attachments?: string[];
  origin?: Partial<IntakeOrigin>;
  fromFeatures?: string[];
  severity?: FindingSeverity | null;
  file?: string | null;
  line?: number | null;
}

/** Record intake's view of an item. The item must exist (foreign key). */
export function insertIntake(input: NewIntake, now = Date.now()): IntakeRecord {
  const at = new Date(now).toISOString();
  const origin = { ...NO_ORIGIN, ...input.origin };
  getDatabase()
    .prepare(
      `INSERT INTO factory_intake (project_key, feature_id, source, requirements, mockup_first, detail, attachments,
         source_run_id, source_unit_id, source_stage, source_session_id, source_from, severity, file, line, size, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pathKey(input.projectCwd),
      input.featureId,
      input.source,
      JSON.stringify(input.requirements ?? []),
      input.mockupFirst ? 1 : 0,
      input.detail ?? null,
      JSON.stringify(input.attachments ?? []),
      origin.runId ?? null,
      origin.unitId ?? null,
      origin.stage ?? null,
      origin.sessionId ?? null,
      JSON.stringify(input.fromFeatures ?? []),
      input.severity ?? null,
      input.file ?? null,
      input.line ?? null,
      input.size === 'small' ? 'small' : 'normal',
      at,
      at
    );
  return getIntake(input.projectCwd, input.featureId) as IntakeRecord;
}

export function getIntake(projectCwd: string, featureId: string): IntakeRecord | null {
  const row = getDatabase()
    .prepare('SELECT * FROM factory_intake WHERE project_key = ? AND feature_id = ?')
    .get(pathKey(projectCwd), featureId) as Row | undefined;
  return row ? toRecord(projectCwd, row) : null;
}

/** The intake rows of these items (all of the project's when omitted), by feature id. */
export function listIntake(projectCwd: string, featureIds?: string[]): Map<string, IntakeRecord> {
  if (featureIds && featureIds.length === 0) return new Map();
  const where = featureIds ? ` AND feature_id IN (${featureIds.map(() => '?').join(', ')})` : '';
  const rows = getDatabase()
    .prepare(`SELECT * FROM factory_intake WHERE project_key = ?${where}`)
    .all(pathKey(projectCwd), ...(featureIds ?? [])) as Row[];
  return new Map(rows.map((r) => [r.feature_id, toRecord(projectCwd, r)]));
}

/**
 * An item's own report: its row's source and origin, and the features it was
 * found on, as filed and as its `discovered-from` edges have them (`edges`).
 */
export function ownReport(featureId: string, row: IntakeRecord | null | undefined, edges: string[]): IntakeReporter {
  return {
    featureId,
    source: row?.source ?? 'intake',
    origin: row?.origin ?? NO_ORIGIN,
    fromFeatures: [...new Set([...(row?.fromFeatures ?? []), ...edges])],
    at: row?.createdAt ?? '',
  };
}

/** Put these items in a likely-duplicate group (null takes them out). */
export function setDupGroup(projectCwd: string, featureIds: string[], group: string | null, now = Date.now()): void {
  if (featureIds.length === 0) return;
  getDatabase()
    .prepare(
      `UPDATE factory_intake SET dup_group = ?, updated_at = ? WHERE project_key = ? AND feature_id IN (${featureIds.map(() => '?').join(', ')})`
    )
    .run(group, new Date(now).toISOString(), pathKey(projectCwd), ...featureIds);
}

/** Set an item's effective size (a triage accept that names one). */
export function setIntakeSize(projectCwd: string, featureId: string, size: ItemSize, now = Date.now()): void {
  getDatabase()
    .prepare('UPDATE factory_intake SET size = ?, updated_at = ? WHERE project_key = ? AND feature_id = ?')
    .run(size, new Date(now).toISOString(), pathKey(projectCwd), featureId);
}

/** Mark an item backlogged, or (null) not. */
export function setIntakeStatus(projectCwd: string, featureId: string, status: IntakeStatus | null, now = Date.now()): void {
  const at = new Date(now).toISOString();
  getDatabase()
    .prepare('UPDATE factory_intake SET status = ?, status_at = ?, updated_at = ? WHERE project_key = ? AND feature_id = ?')
    .run(status, status === null ? null : at, at, pathKey(projectCwd), featureId);
}

/** Record how a triage item was resolved (triage.ts): its note and when. */
export function setResolution(projectCwd: string, featureId: string, note: string, now = Date.now()): void {
  const at = new Date(now).toISOString();
  getDatabase()
    .prepare('UPDATE factory_intake SET resolution_note = ?, resolved_at = ?, updated_at = ? WHERE project_key = ? AND feature_id = ?')
    .run(note, at, at, pathKey(projectCwd), featureId);
}

/**
 * Backlogged items (their factory item cancelled, the intake row `backlog`),
 * of one project or all, oldest first.
 */
export function listBacklogged(projectCwd?: string): { projectCwd: string; featureId: string; at: string }[] {
  const rows = getDatabase()
    .prepare(
      `SELECT f.project_cwd, i.feature_id, i.status_at FROM factory_intake i
       JOIN factory_items f ON f.project_key = i.project_key AND f.feature_id = i.feature_id
       WHERE i.status = 'backlog' AND f.status = 'cancelled'${projectCwd !== undefined ? ' AND i.project_key = ?' : ''}
       ORDER BY i.status_at, i.rowid`
    )
    .all(...(projectCwd !== undefined ? [pathKey(projectCwd)] : [])) as { project_cwd: string; feature_id: string; status_at: string | null }[];
  return rows.map((r) => ({ projectCwd: r.project_cwd, featureId: r.feature_id, at: r.status_at ?? '' }));
}

/** Add reports of merged duplicates to an item's own. */
export function addMergedSources(projectCwd: string, featureId: string, added: IntakeReporter[], now = Date.now()): void {
  const current = getIntake(projectCwd, featureId);
  if (!current) return;
  const known = new Set(current.mergedSources.map((r) => r.featureId));
  const next = [...current.mergedSources, ...added.filter((r) => r.featureId !== featureId && !known.has(r.featureId))];
  getDatabase()
    .prepare('UPDATE factory_intake SET merged_sources = ?, updated_at = ? WHERE project_key = ? AND feature_id = ?')
    .run(JSON.stringify(next), new Date(now).toISOString(), pathKey(projectCwd), featureId);
}

/**
 * Add a merged duplicate's attachments and requirements to the item's own, so its briefs
 * have them and the sweep keeps the images while it is open. `title` becomes the first
 * requirement of an item that had none: requirements are an unshaped item's criteria
 * (build-report.ts `criteriaFor`), and the duplicate's alone would leave out its own ask.
 */
export function addMergedRequest(
  projectCwd: string,
  featureId: string,
  added: { attachments: string[]; requirements: string[]; title: string },
  now = Date.now()
): void {
  if (added.attachments.length === 0 && added.requirements.length === 0) return;
  const current = getIntake(projectCwd, featureId);
  if (!current) return;
  const own = current.requirements.length === 0 && added.requirements.length > 0 && added.title ? [added.title] : current.requirements;
  getDatabase()
    .prepare('UPDATE factory_intake SET attachments = ?, requirements = ?, updated_at = ? WHERE project_key = ? AND feature_id = ?')
    .run(
      JSON.stringify([...new Set([...current.attachments, ...added.attachments])]),
      JSON.stringify([...new Set([...own, ...added.requirements])]),
      new Date(now).toISOString(),
      pathKey(projectCwd),
      featureId
    );
}

/** How long a finished (done or cancelled) item keeps its attachments: its spec still names them. */
export const CLOSED_ATTACHMENT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The attachment paths the boot sweep keeps (factory/attachments.ts): every
 * open item's, and a finished one's until `CLOSED_ATTACHMENT_KEEP_MS` after it
 * closed. Items are almost never deleted, so keeping every row's would keep
 * every screenshot ever attached.
 */
export function referencedAttachments(now = Date.now()): string[] {
  const closedSince = new Date(now - CLOSED_ATTACHMENT_KEEP_MS).toISOString();
  const rows = getDatabase()
    .prepare(
      `SELECT i.attachments FROM factory_intake i
       JOIN factory_items f ON f.project_key = i.project_key AND f.feature_id = i.feature_id
       WHERE i.attachments != '[]' AND (f.status NOT IN (${CLOSED_STATUSES.map(() => '?').join(', ')}) OR f.updated_at >= ?)`
    )
    .all(...CLOSED_STATUSES, closedSince) as { attachments: string }[];
  return rows.flatMap((r) => strings(json<unknown>(r.attachments, [])));
}

export interface IntakePatch {
  specPath?: string | null;
  files?: string[] | null;
  assumptions?: string[];
  question?: ShapeQuestion | null;
  answer?: string | null;
  shapeSessionId?: string | null;
}

export function updateIntake(projectCwd: string, featureId: string, patch: IntakePatch, now = Date.now()): void {
  const sets: string[] = [];
  const values: (string | null)[] = [];
  const set = (column: string, value: string | null) => {
    sets.push(`${column} = ?`);
    values.push(value);
  };
  if (patch.specPath !== undefined) set('spec_path', patch.specPath);
  if (patch.files !== undefined) set('files', patch.files === null ? null : JSON.stringify(patch.files));
  if (patch.assumptions !== undefined) set('assumptions', JSON.stringify(patch.assumptions));
  if (patch.question !== undefined) set('question', patch.question === null ? null : JSON.stringify(patch.question));
  if (patch.answer !== undefined) set('answer', patch.answer);
  if (patch.shapeSessionId !== undefined) set('shape_session_id', patch.shapeSessionId);
  set('updated_at', new Date(now).toISOString());
  getDatabase()
    .prepare(`UPDATE factory_intake SET ${sets.join(', ')} WHERE project_key = ? AND feature_id = ?`)
    .run(...values, pathKey(projectCwd), featureId);
}
