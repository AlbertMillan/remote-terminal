import type { FastifyInstance, FastifyReply } from 'fastify';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';
import { replyWithError, type StatusError } from '../utils/http-errors.js';
import { sessionForToken } from '../sessions/session-env.js';
import { getSession as getSessionFromDb } from '../db/queries.js';
import type { SessionMetadata } from '../sessions/types.js';
import type { RegistryProject } from '../projects/registry.js';
import { findWorkspaceProject } from '../projects/workspace.js';
import { readProjectPlan } from '../projects/project-plan.js';
import { allFeatures } from '../projects/project-doc-format.js';
import { trackBranchContaining } from '../projects/track-store.js';
import { isTrackError } from '../projects/routes.js';
import { AgentSessionError, authenticate, projectForCwd } from '../agent/agent-common.js';
import { getDispatcher, releaseParked, FactoryEngineError, type DispatchStatus } from './dispatcher.js';
import { AttachmentError, readItemImage } from './attachments.js';
import { addWork, defaultIntakeDeps, fileReport, IntakeError, type IntakeDeps } from './intake.js';
import { getIntake, listBacklogged, updateIntake, type ShapeQuestion } from './intake-store.js';
import { getMerge, listMerges, type MergeRecord, type MergeStatus } from './merge-queue-store.js';
import { parseUnitId, unitIdFor } from './run-state.js';
import { defaultSendDeps, relaneTrack, sendTrack, SendError, type SendDeps } from './send.js';
import { getItem, listDependencies, listItems } from './store.js';
import { isTrackReviewWorkflow, isTrackWorkflow } from './templates.js';
import { backlogAction, checkFollowups, fileWork, reopenItem, triageItem, TriageError, type FiledWork } from './triage.js';
import { CLOSED_STATUSES, type FactoryItem, type ItemStatus } from './types.js';
import { actionRefusal, unitActions, unitStop, type UnitAction, type UnitStop } from './unit-actions.js';
import { discardParkedMerge, MAX_NOTE, runUnitCommand, UnitCommandError } from './unit-commands.js';
import { BOARD_ACTOR, parkHistory } from './parks.js';
import { ClaimError, resolveTarget } from './takeover.js';
import { listCheckResults } from './check-results.js';
import { listBuildReports, openCriteria as openCriteriaOf } from './build-report.js';
import { unitJobId } from './deps.js';
import { runMetricsForJob } from '../usage/run-metrics.js';
import type { FactoryBuildReport, FactoryParkKind } from '../../shared/protocol.js';
import { OWN_PROJECT_ONLY, actionReason, callerProject, isManager, knownProjects, projectName, type ProjectLookup } from '../manager/caller.js';
import { projectAccount } from '../accounts.js';
import { recordDecision } from '../manager/decisions.js';
import { managerSpendOn } from '../manager/spend.js';
import { refuseOverCap, refuseUserCall } from '../manager/limits.js';
import { unitFeatureIds } from '../manager/events.js';

const logger = createLogger('factory-routes');

/**
 * The factory's write side over HTTP (project/code-factory.md, items 3 and 6):
 * add loose work, send a planned track, answer a shaping question, settle a
 * triage item, file a review's follow-ups into triage, and a compact status
 * for the CLI. The board's richer read model
 * is the Factory overlay's own (board-routes.ts).
 *
 * Two doors to the same operations:
 *  - `/api/factory/*` for the board, behind the access gate like every other
 *    `/api/*` route, naming the project by `cwd`;
 *  - `/api/agent/factory/*` for sessions (`cr factory …`): loopback AND the
 *    caller's session token (`authenticate()`), the project being the one the
 *    session works in. A `cwd` naming another project is refused (403).
 */

export class FactoryRouteError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'FactoryRouteError';
  }
}

// ---------------------------------------------------------------------------
// Status

export interface StatusItem {
  featureId: string;
  title: string;
  track: string;
  status: ItemStatus;
  step: string | null;
  /** In triage because it was added with Hold: accept releases it. */
  held: boolean;
  priority: number;
  model: string | null;
  /** Open items this one waits for. */
  waitsFor: string[];
  discoveredFrom: string[];
}

export interface ParkedUnit {
  unitId: string;
  featureIds: string[];
  step: string | null;
  /** The park's reason; for a merge-queue park, its entry's detail. */
  reason: string | null;
  /** Shaping's question, when that is what it waits on. */
  question: ShapeQuestion | null;
  /** The typed park, from its park row; null for a park from before the park history. */
  kind: FactoryParkKind | null;
  /** A `stuck` park's file, when it names one. */
  file: string | null;
  /** When it parked, ISO; null when no park row says. */
  since: string | null;
  /** The commands that would be accepted now (unit-actions.ts); empty when none would. */
  actions: UnitAction[];
}

export interface StatusMerge {
  id: string;
  kind: string;
  branch: string;
  status: MergeStatus;
  detail: string | null;
  featureIds: string[];
}

export interface FactoryStatus {
  items: StatusItem[];
  parked: ParkedUnit[];
  merges: StatusMerge[];
  /** Closed items, counted; backlogged ones are listed in `backlog`, not counted as cancelled. */
  closed: { done: number; cancelled: number };
  /** Triage items kept for later (project/review-follow-ups.md), oldest first. */
  backlog: { featureId: string; title: string; track: string }[];
  dispatch: DispatchStatus | null;
}

/** Feature titles from the plan; empty (ids stand in) when it can't be read. */
function planTitles(project: RegistryProject): Map<string, string> {
  try {
    return new Map(allFeatures(readProjectPlan(project).doc).map((f) => [f.id, f.title]));
  } catch (error) {
    logger.warn({ cwd: project.cwd, error: (error as Error).message }, 'factory status: plan not read');
    return new Map();
  }
}

/** The list's rows for `rows`; `all` (every item of the project) says which blockers still hold. */
function statusItems(project: RegistryProject, all: FactoryItem[], rows: FactoryItem[], titles: Map<string, string>): StatusItem[] {
  const byId = new Map(all.map((i) => [i.featureId, i]));
  const deps = listDependencies(project.cwd);
  return rows.map((i) => ({
    featureId: i.featureId,
    title: titles.get(i.featureId) ?? i.featureId,
    track: i.trackName,
    status: i.status,
    step: i.step,
    held: i.held,
    priority: i.priority,
    model: i.modelTier,
    waitsFor: deps
      .filter((d) => d.fromFeature === i.featureId && d.type === 'blocks')
      .map((d) => d.toFeature)
      .filter((id) => {
        const blocker = byId.get(id);
        if (blocker === undefined || CLOSED_STATUSES.includes(blocker.status)) return false;
        // Merged into this track (a lane's item in the track review): it holds nothing (store.ts).
        return !(isTrackReviewWorkflow(blocker.workflow) && blocker.trackName === i.trackName);
      }),
    discoveredFrom: deps.filter((d) => d.fromFeature === i.featureId && d.type === 'discovered-from').map((d) => d.toFeature),
  }));
}

/** Merge entries `factory status` lists: not merged, failed or dropped yet. */
const UNFINISHED_MERGE: MergeStatus[] = ['queued', 'holding', 'running', 'parked'];

function statusMerge(m: MergeRecord): StatusMerge {
  return { id: m.id, kind: m.kind, branch: m.branch, status: m.status, detail: m.detail, featureIds: m.featureIds };
}

export function factoryStatus(project: RegistryProject): FactoryStatus {
  const cwd = project.cwd;
  const all = listItems({ projectCwd: cwd });
  const open = all.filter((i) => !CLOSED_STATUSES.includes(i.status));
  const titles = planTitles(project);
  const items = statusItems(project, all, open, titles);

  const parkedUnits = new Map<string, ParkedUnit>();
  for (const i of open.filter((x) => x.status === 'parked')) {
    const unitId = unitIdFor(i, isTrackWorkflow(i.workflow));
    const unit = parkedUnits.get(unitId);
    if (unit) {
      unit.featureIds.push(i.featureId);
      continue;
    }
    parkedUnits.set(unitId, parkedUnitOf(cwd, i.featureId, unitId, i.step));
  }

  const merges = listMerges(cwd, UNFINISHED_MERGE).map(statusMerge);

  const backlogged = listBacklogged(cwd).map((b) => b.featureId);
  const inBacklog = new Set(backlogged);
  const byId = new Map(all.map((i) => [i.featureId, i]));
  return {
    items,
    parked: [...parkedUnits.values()],
    merges,
    closed: {
      done: all.filter((i) => i.status === 'done').length,
      cancelled: all.filter((i) => i.status === 'cancelled' && !inBacklog.has(i.featureId)).length,
    },
    backlog: backlogged.map((id) => ({ featureId: id, title: titles.get(id) ?? id, track: byId.get(id)?.trackName ?? '' })),
    dispatch: getDispatcher()?.status() ?? null,
  };
}

export interface ProjectStatus {
  name: string;
  cwd: string;
  /** The Claude account its sessions and runs use: the manager takes and starts only on its own. */
  account: string;
  status: FactoryStatus;
}

/**
 * `factory status --all`: each project with open factory work (items not done or cancelled),
 * as `factory status` lists it, by name. A project the board no longer knows is still listed,
 * by its folder, so no stopped work goes unseen.
 */
export function allProjectsStatus(known: () => RegistryProject[] = knownProjects): ProjectStatus[] {
  const open = new Map<string, string>();
  for (const i of listItems()) if (!CLOSED_STATUSES.includes(i.status)) open.set(pathKey(i.projectCwd), i.projectCwd);
  if (open.size === 0) return [];
  const byKey = new Map(known().map((p) => [pathKey(p.cwd), p]));
  return [...open]
    .map(([key, cwd]) => byKey.get(key) ?? { cwd })
    .map((project) => ({ name: projectName(project), cwd: project.cwd, account: projectAccount(project.cwd), status: factoryStatus(project) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** One parked unit as the list shows it: its reason, kind, file, age and the actions it takes. */
function parkedUnitOf(cwd: string, featureId: string, unitId: string, step: string | null, read?: UnitStop | null): ParkedUnit {
  const stop = read === undefined ? unitStop(cwd, featureId) : read;
  const park = stop?.park ?? null;
  // Handed off, the run state's reason is cleared: the merge entry says why it parked.
  const reason = stop?.handedOff ? (stop.merge?.detail ?? null) : (stop?.state?.parkReason ?? null);
  return {
    unitId,
    featureIds: [featureId],
    step,
    reason,
    // unitStop read the lead item's intake already; a track has no shaping question.
    question: stop?.question ?? null,
    kind: park?.kind ?? null,
    file: park?.kind === 'stuck' ? park.detail : null,
    since: park?.startedAt ?? null,
    actions: stop ? unitActions(stop) : [],
  };
}

// ---------------------------------------------------------------------------
// One unit in detail (`factory status <feature-id>|<track>`)

export interface StatusCheck {
  step: string;
  featureId: string | null;
  /** Fix passes finished when it ran. */
  round: number;
  verdict: string;
  stuck: boolean;
  at: string;
  findings: { severity: string; title: string; file: string | null; line: number | null }[];
}

export interface StatusCost {
  runs: number | null;
  /** Input, output and cache tokens of its runs, from the ledger; null when it could not be read. */
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
  /** Estimate at list price; null when the ledger can't price it or could not be read, never a made-up 0. */
  costUsd: number | null;
  /** Why costUsd is null or partial. */
  note: string | null;
}

export interface StatusPastPark {
  kind: FactoryParkKind;
  step: string | null;
  start: string;
  end: string | null;
  /** How it ended (released, resumed, cancelled, taken, replaced); null while open. */
  endedBy: string | null;
  /** Who ended it: a session id, `board`, or `unknown` when nothing recorded it (parks ended before this was kept, or by the factory itself); null while open. */
  by: string | null;
  /** What they wrote: a release note, the changes asked for, an answer. */
  note: string | null;
}

export interface FactoryUnitStatusDetail {
  unitId: string;
  track: string;
  featureIds: string[];
  /** The unit's live items as the list shows them. */
  items: StatusItem[];
  /** As the list shows it, the reason in full; null when it is not parked. */
  parked: ParkedUnit | null;
  /** Its merge entry, while it is handed to the merge queue. */
  merge: StatusMerge | null;
  /** Every check of this run state, oldest first. */
  checks: StatusCheck[];
  /** Criteria the newest build report of each feature leaves open (this run state). */
  openCriteria: { featureId: string | null; id: string; text: string }[];
  cost: StatusCost;
  /** Every park of the unit, oldest first. */
  pastParks: StatusPastPark[];
  worktreePath: string | null;
  branch: string | null;
  lastCommit: string | null;
}

const UNREADABLE = 'The usage ledger could not be read';

/** Cost from the ledger, read as the drawer reads it; it says why rather than print $0. */
function unitCost(jobId: string): StatusCost {
  const metrics = runMetricsForJob(jobId);
  if (!metrics) return { runs: null, tokens: null, costUsd: null, note: UNREADABLE };
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let calls = 0;
  for (const r of metrics.runs) {
    calls += r.calls;
    tokens.input += r.tokens.input;
    tokens.output += r.tokens.output;
    tokens.cacheRead += r.tokens.cacheRead;
    tokens.cacheWrite += r.tokens.cacheWrite;
  }
  const runs = metrics.totals.runs;
  if (runs === 0) return { runs, tokens, costUsd: null, note: 'no agent run yet' };
  if (calls === 0) return { runs, tokens, costUsd: null, note: 'no model call of its runs is in the ledger yet' };
  const priced = metrics.runs.some((r) => r.calls > 0 && !r.unpriced) || metrics.totals.costUsd > 0;
  if (!priced) return { runs, tokens, costUsd: null, note: 'the ledger has no price for the models it used' };
  return {
    runs,
    tokens,
    costUsd: Math.round(metrics.totals.costUsd * 10_000) / 10_000,
    note: metrics.totals.unpriced ? 'leaves out calls on a model with no known price' : null,
  };
}

/** One unit in detail, read through the functions the board's drawer uses; no agent run. */
export function factoryStatusDetail(project: RegistryProject, featureId: string): FactoryUnitStatusDetail {
  const cwd = project.cwd;
  const stop = unitStop(cwd, featureId);
  if (!stop) throw new FactoryRouteError(404, `${featureId} is not a factory item of this project`);
  const { unit, state } = stop;
  const since = state?.createdAt;
  // Only this unit's entries, built by the functions the list uses, so the two never disagree.
  const ids = unit.items.length > 0 ? unit.items.map((i) => i.featureId) : [featureId];
  const open = unit.items.filter((i) => !CLOSED_STATUSES.includes(i.status));
  const items = open.length > 0 ? statusItems(project, listItems({ projectCwd: cwd }), open, planTitles(project)) : [];
  const parkedItems = open.filter((i) => i.status === 'parked');
  const listed = parkedItems.length > 0 ? parkedUnitOf(cwd, parkedItems[0].featureId, unit.unitId, parkedItems[0].step, stop) : null;
  if (listed) listed.featureIds = parkedItems.map((i) => i.featureId);
  const merge = stop.merge && UNFINISHED_MERGE.includes(stop.merge.status) ? statusMerge(stop.merge) : null;

  const checks = listCheckResults(cwd, unit.unitId, since).map((c) => ({
    step: c.step,
    featureId: c.featureId,
    round: c.round,
    verdict: c.verdict,
    stuck: c.stuck,
    at: c.createdAt,
    findings: c.findings.map((f) => ({ severity: f.severity, title: f.title, file: f.file, line: f.line })),
  }));
  const newest = new Map<string | null, FactoryBuildReport>();
  for (const r of listBuildReports(cwd, unit.unitId, since)) newest.set(r.featureId, r);
  const openCriteria = [...newest.values()].flatMap((r) => openCriteriaOf(r).map((c) => ({ featureId: r.featureId, id: c.id, text: c.text })));

  return {
    unitId: unit.unitId,
    track: unit.lead.trackName,
    featureIds: ids,
    items,
    parked: listed,
    merge,
    checks,
    openCriteria,
    cost: unitCost(unitJobId(cwd, unit.unitId)),
    pastParks: parkHistory(cwd, unit.unitId).map((p) => ({
      kind: p.kind,
      step: p.step,
      start: p.startedAt,
      end: p.endedAt,
      endedBy: p.endedBy,
      // Never read a missing actor as the board: rows from before it was recorded have none.
      by: p.endedAt === null ? null : (p.actor ?? 'unknown'),
      note: p.note,
    })),
    worktreePath: state?.worktreePath ?? null,
    branch: state?.branch ?? null,
    lastCommit: state?.lastCommit ?? null,
  };
}

// ---------------------------------------------------------------------------
// Answering shaping

export const MAX_ANSWER = 4000;

/**
 * Answer the question a loose item's shaping parked on: the item goes back in
 * the queue and its shaping resumes the session that asked, with the answer.
 */
export function answerItem(
  project: RegistryProject,
  featureId: string,
  answer: unknown,
  by: string = BOARD_ACTOR,
  reason?: string | null
): { featureId: string; queued: true } {
  if (typeof answer !== 'string' || !answer.trim()) throw new FactoryRouteError(400, 'answer is required');
  if (answer.length > MAX_ANSWER) throw new FactoryRouteError(400, `answer is too long (at most ${MAX_ANSWER} characters)`);
  const item = getItem(project.cwd, featureId);
  if (!item) throw new FactoryRouteError(404, `${featureId} is not a factory item of this project`);
  const intake = getIntake(project.cwd, featureId);
  if (item.status !== 'parked' || !intake?.question) {
    throw new FactoryRouteError(409, `${featureId} is not waiting on a question`);
  }
  updateIntake(project.cwd, featureId, { answer: answer.trim() });
  releaseParked(project.cwd, featureId, { by: { actor: by, note: answer.trim() } });
  const unitId = unitIdFor(item, isTrackWorkflow(item.workflow));
  recordDecision({ projectCwd: project.cwd, unitId, featureIds: unitFeatureIds(project.cwd, unitId), action: 'answer', reason, note: answer, by });
  void getDispatcher()?.tick();
  return { featureId, queued: true };
}

// ---------------------------------------------------------------------------
// Follow-ups (project/review-follow-ups.md)

const FEATURE_ID = /^f-[a-z0-9]+$/;
const STAGE = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * File a review's follow-ups into triage, deterministically: no intake model,
 * no split or merge, at most MAX_DISCOVERED_PER_STEP per request. `from`
 * names the features the review was of (each must be a plan feature or a
 * factory item of this project, 404 otherwise); `unitId` and `stage`, when
 * given, record which unit and step it reviewed. Always triage, never `open`:
 * the user accepts each one.
 */
export async function fileFollowups(project: RegistryProject, body: Body, sessionId: string | null): Promise<FiledWork[]> {
  const raw = typeof body.from === 'string' ? [body.from] : body.from;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((x) => typeof x === 'string' && FEATURE_ID.test(x))) {
    throw new FactoryRouteError(400, 'from must be one or more feature ids');
  }
  const from = [...new Set(raw as string[])];
  if (body.unitId !== undefined && (typeof body.unitId !== 'string' || body.unitId.length > 300 || parseUnitId(body.unitId) === null)) {
    throw new FactoryRouteError(400, 'unitId must be a factory unit id (f-…, track:<name> or lane:<track>:<n>)');
  }
  if (body.stage !== undefined && (typeof body.stage !== 'string' || !STAGE.test(body.stage))) {
    throw new FactoryRouteError(400, 'stage must be a step name');
  }
  const items = checkFollowups(body.items);
  const planned = new Set(allFeatures(readProjectPlan(project).doc).map((f) => f.id));
  const unknown = from.filter((id) => !planned.has(id) && !getItem(project.cwd, id));
  if (unknown.length > 0) throw new FactoryRouteError(404, `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not a feature of this project`);
  return fileWork(project, from, items, {
    source: 'review',
    origin: {
      sessionId,
      unitId: (body.unitId as string | undefined) ?? null,
      stage: (body.stage as string | undefined) ?? null,
    },
  });
}

// ---------------------------------------------------------------------------
// Routes

export interface FactoryRouteDeps {
  intake: IntakeDeps;
  send: SendDeps;
  /** The board project for a `cwd` sent by the board; null when it is none. */
  findProject(cwd: string): RegistryProject | null;
  /**
   * claude-remote's own folder, where bug reports are filed (app.ts's `projectRoot`).
   * Never mapped from a worktree to its main checkout: a server booted from a worktree
   * to test it would then write test reports into the user's real PROJECT.md.
   */
  reportFolder?: string;
  /** The project a session's folder belongs to (main checkout or a track worktree). */
  projectForCwd(cwd: string): RegistryProject | null;
  sessionForToken(token: string): string | null;
  getSession(id: string): SessionMetadata | null;
  /** The track whose worktree holds this folder, if any. */
  trackOfFolder(cwd: string): string | null;
  /** A project by name or path, for the manager's `--project` (manager/caller.ts projectNamed by default). */
  projectNamed?: ProjectLookup['projectNamed'];
  /** Every project the board knows, for `status --all` (manager/caller.ts knownProjects by default). */
  knownProjects?(): RegistryProject[];
}

export const defaultFactoryRouteDeps: FactoryRouteDeps = {
  intake: defaultIntakeDeps,
  send: defaultSendDeps,
  findProject: (cwd) => findWorkspaceProject(cwd),
  projectForCwd,
  sessionForToken,
  getSession: getSessionFromDb,
  trackOfFolder: (cwd) => {
    const b = trackBranchContaining(cwd);
    return b && b.landedAt === null ? b.trackName : null;
  },
};

const KNOWN = [FactoryRouteError, AttachmentError, IntakeError, SendError, TriageError, AgentSessionError, ClaimError, UnitCommandError];

function isKnownError(error: unknown): error is StatusError {
  if (error instanceof FactoryEngineError) return false;
  return KNOWN.some((k) => error instanceof k) || isTrackError(error);
}

function sendError(reply: FastifyReply, error: unknown): unknown {
  if (error instanceof FactoryEngineError) return reply.status(409).send({ error: error.message });
  return replyWithError(reply, error, { known: isKnownError, logger, message: 'factory: request failed' });
}

/** A cancelled unit whose run has not unwound yet. */
const unitRunning = (key: string) => getDispatcher()?.isRunning(key) ?? false;

type Body = Record<string, unknown>;
const bodyOf = (b: unknown): Body => (b !== null && typeof b === 'object' && !Array.isArray(b) ? (b as Body) : {});

function boardProject(deps: FactoryRouteDeps, cwd: unknown): RegistryProject {
  if (typeof cwd !== 'string' || !cwd.trim()) throw new FactoryRouteError(400, 'cwd is required');
  const project = deps.findProject(cwd);
  if (!project) throw new FactoryRouteError(404, `${cwd} is not a project on the board`);
  return project;
}

interface Caller {
  id: string;
  session: SessionMetadata;
  project: RegistryProject;
}

/**
 * A started session (`spawnedBy`: a builder, a read-only peer) never acts on a stopped
 * unit: as for cancel, take and triage, its parent or the board decides.
 */
function refuseStarted(caller: Caller, action: string): void {
  if (caller.session.spawnedBy) {
    throw new AgentSessionError(403, `A started session cannot ${action === 'changes' ? 'send changes to' : action} factory work; ask the session that started it`);
  }
}

/**
 * The calling session and its project; a `cwd` or `project` naming any other project is
 * refused, except for the factory manager, which names the one it acts on (manager/caller.ts).
 */
function agentCaller(deps: FactoryRouteDeps, request: Parameters<typeof authenticate>[0], from: { cwd?: unknown; project?: unknown }): Caller {
  const id = authenticate(request, deps);
  const session = deps.getSession(id);
  if (!session) throw new AgentSessionError(401, 'The calling session is gone');
  const project = callerProject(session, from, deps);
  return { id, session, project };
}

/** A caller that acts (not a read): the manager's reason required, every caller's kept for the log. */
function actingCaller(deps: FactoryRouteDeps, request: Parameters<typeof authenticate>[0], body: Body): Caller & { reason: string | null } {
  const caller = agentCaller(deps, request, body);
  return { ...caller, reason: actionReason(caller.session, body) };
}

export function registerFactoryRoutes(app: FastifyInstance, deps: FactoryRouteDeps = defaultFactoryRouteDeps): void {
  // --- The board --------------------------------------------------------------

  app.post<{ Body?: unknown }>('/api/factory/add', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const project = boardProject(deps, body.cwd);
      return await addWork(
        { project, text: body.text, track: body.track, mockupFirst: body.mockupFirst, attachments: body.attachments, size: body.size, hold: body.hold },
        deps.intake
      );
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // A bug in claude-remote, reported from the page (report.ts): always filed to claude-remote
  // itself, so a `cwd` in the body means nothing here.
  app.post<{ Body?: unknown }>('/api/factory/report', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const project = deps.reportFolder ? deps.findProject(deps.reportFolder) : null;
      if (!project) {
        throw new FactoryRouteError(409, "Bug reports go to claude-remote's own project, and the folder this server runs from is not a registered project");
      }
      return await fileReport(
        { project, description: body.description, context: body.context, attachments: body.attachments, startNow: body.startNow },
        deps.intake
      );
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // One image of an item, named as the board's drawer detail names it (`filedImages`).
  app.get<{ Params: { featureId: string; image: string }; Querystring: { cwd?: string } }>(
    '/api/factory/items/:featureId/images/:image',
    async (request, reply) => {
      try {
        const project = boardProject(deps, request.query.cwd);
        const { data, type } = await readItemImage(getIntake(project.cwd, request.params.featureId)?.attachments ?? [], request.params.image);
        return reply
          .header('Content-Type', type)
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Security-Policy', "default-src 'none'; sandbox")
          .header('Cache-Control', 'private, max-age=3600')
          .send(data);
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  app.post<{ Body?: unknown }>('/api/factory/send', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const project = boardProject(deps, body.cwd);
      return await sendTrack({ project, track: body.track, review: body.review, models: body.models, lanes: body.lanes, after: body.after, oneAgent: body.oneAgent }, deps.send);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Split a track by hand while it is still in Ready (the board's drawer).
  app.post<{ Body?: unknown }>('/api/factory/tracks/lanes', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      return relaneTrack({ project: boardProject(deps, body.cwd), track: body.track, assignment: body.assignment });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Querystring: { cwd?: string } }>('/api/factory/status', async (request, reply) => {
    try {
      return factoryStatus(boardProject(deps, request.query.cwd));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { featureId: string }; Body?: unknown }>('/api/factory/items/:featureId/answer', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      return answerItem(boardProject(deps, body.cwd), request.params.featureId, body.answer);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { featureId: string }; Body?: unknown }>('/api/factory/triage/:featureId', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const result = await triageItem(boardProject(deps, body.cwd), request.params.featureId, body.action, body.others, body.note);
      if (result.action === 'accept') void getDispatcher()?.tick();
      return result;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // A backlogged item sent on: into the factory, or back to triage.
  app.post<{ Params: { featureId: string }; Body?: unknown }>('/api/factory/backlog/:featureId', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const project = boardProject(deps, body.cwd);
      const result = await backlogAction(project, request.params.featureId, body.action);
      recordDecision({ projectCwd: project.cwd, unitId: request.params.featureId, featureIds: [request.params.featureId], action: `backlog-${result.action}`, by: BOARD_ACTOR });
      if (result.action === 'send') void getDispatcher()?.tick();
      return result;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // A cancelled item back into triage, its history kept.
  app.post<{ Params: { featureId: string }; Body?: unknown }>('/api/factory/items/:featureId/reopen', async (request, reply) => {
    try {
      const project = boardProject(deps, bodyOf(request.body).cwd);
      const result = reopenItem(project, request.params.featureId, unitRunning);
      recordDecision({ projectCwd: project.cwd, unitId: request.params.featureId, featureIds: [request.params.featureId], action: 'reopen', by: BOARD_ACTOR });
      return result;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // A review's follow-ups from the board's "File follow-up" buttons: into triage.
  app.post<{ Body?: unknown }>('/api/factory/followups', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      return await fileFollowups(boardProject(deps, body.cwd), body, null);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // --- Sessions (cr factory …) ------------------------------------------------

  app.post<{ Params: { featureId: string }; Body?: unknown }>('/api/agent/factory/backlog/:featureId', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const caller = actingCaller(deps, request, body);
      refuseOverCap(caller.session, caller.project.cwd, request.params.featureId);
      const result = await backlogAction(caller.project, request.params.featureId, body.action);
      recordDecision({ projectCwd: caller.project.cwd, unitId: request.params.featureId, featureIds: [request.params.featureId], action: `backlog-${result.action}`, reason: caller.reason, by: caller.id });
      if (result.action === 'send') void getDispatcher()?.tick();
      return result;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { featureId: string }; Body?: unknown }>('/api/agent/factory/items/:featureId/reopen', async (request, reply) => {
    try {
      const caller = actingCaller(deps, request, bodyOf(request.body));
      // As settling triage: a started session never brings work back that was cancelled.
      if (caller.session.spawnedBy) throw new AgentSessionError(403, 'A started session cannot reopen work; ask the session that started it');
      refuseOverCap(caller.session, caller.project.cwd, request.params.featureId);
      const result = reopenItem(caller.project, request.params.featureId, unitRunning);
      recordDecision({ projectCwd: caller.project.cwd, unitId: request.params.featureId, featureIds: [request.params.featureId], action: 'reopen', reason: caller.reason, by: caller.id });
      return result;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Body?: unknown }>('/api/agent/factory/followups', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const { project, id, reason } = actingCaller(deps, request, body);
      const filed = await fileFollowups(project, body, id);
      recordDecision({ projectCwd: project.cwd, featureIds: filed.map((f) => f.featureId), action: 'followup', reason, by: id });
      return filed;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Body?: unknown }>('/api/agent/factory/add', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const { project, id, reason } = actingCaller(deps, request, body);
      let from: string[] | undefined;
      if (body.discoveredFrom !== undefined) {
        const raw = body.discoveredFrom;
        const list = typeof raw === 'string' ? [raw] : raw;
        if (!Array.isArray(list) || list.length === 0 || !list.every((x) => typeof x === 'string' && /^f-[a-z0-9]+$/.test(x))) {
          throw new FactoryRouteError(400, 'discoveredFrom must be feature ids');
        }
        from = [...new Set(list as string[])];
      }
      const added = await addWork(
        { project, text: body.text, track: body.track, discoveredFrom: from, mockupFirst: body.mockupFirst, size: body.size, hold: body.hold, sourceSessionId: id },
        deps.intake
      );
      recordDecision({ projectCwd: project.cwd, featureIds: added.features.map((f) => f.featureId), action: 'add', reason, by: id });
      return added;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Body?: unknown }>('/api/agent/factory/send', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const { project, session, reason } = actingCaller(deps, request, body);
      // No track named: the one whose worktree this session is in.
      const track = body.track ?? deps.trackOfFolder(session.cwd);
      if (track === null) throw new FactoryRouteError(400, 'Name the track: this session is not in a track worktree');
      const sent = await sendTrack({ project, track, review: body.review, models: body.models, lanes: body.lanes, after: body.after, oneAgent: body.oneAgent }, deps.send);
      recordDecision({ projectCwd: project.cwd, unitId: typeof track === 'string' ? `track:${track}` : null, action: 'send', reason, note: typeof track === 'string' ? track : null, by: session.id });
      return sent;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Querystring: { cwd?: string; project?: string } }>('/api/agent/factory/status', async (request, reply) => {
    try {
      const caller = agentCaller(deps, request, request.query);
      const status = factoryStatus(caller.project);
      // The manager's own runs' spend today (manager/spend.ts), shown, never capped.
      return isManager(caller.session) ? { ...status, spendToday: managerSpendOn() } : status;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // One unit in detail (project/factory-status-detail.md): open to every session of the project, as the list is.
  // The target travels in the query, never the path: Fastify 404s a path segment over 100
  // characters as a missing route, which the CLI reads as an old server. A path of its own
  // (not `?target=` on the list's route) so an old server answers 404, not the whole list.
  app.get<{ Querystring: { cwd?: string; project?: string; target?: string } }>('/api/agent/factory/status/unit', async (request, reply) => {
    try {
      const { project } = agentCaller(deps, request, request.query);
      const target = typeof request.query.target === 'string' ? request.query.target.trim() : '';
      if (!target) throw new FactoryRouteError(400, 'Name a feature id or a track');
      return factoryStatusDetail(project, resolveTarget(project, target));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // `cr factory status --all` (project/factory-manager.md): every project with open work, its
  // account beside it, for the manager only; every other session sees its own project's.
  app.get('/api/agent/factory/status/all', async (request, reply) => {
    try {
      const id = authenticate(request, deps);
      const session = deps.getSession(id);
      if (!session) throw new AgentSessionError(401, 'The calling session is gone');
      if (!isManager(session)) throw new AgentSessionError(403, `${OWN_PROJECT_ONLY}: factory status shows it`);
      return { projects: allProjectsStatus(deps.knownProjects ?? knownProjects), spendToday: managerSpendOn() };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  /** `cr factory answer <id> "<text>"`: the id a feature id or a track name, as for cancel. */
  const answerFromSession = (request: Parameters<typeof authenticate>[0], body: Body, rawTarget: unknown) => {
    const caller = actingCaller(deps, request, body);
    refuseStarted(caller, 'answer');
    if (typeof rawTarget !== 'string' || !rawTarget.trim()) throw new FactoryRouteError(400, 'Name the feature id or track to answer');
    if (typeof body.answer !== 'string' || !body.answer.trim()) throw new FactoryRouteError(400, 'answer is required');
    const featureId = resolveTarget(caller.project, rawTarget.trim());
    refuseOverCap(caller.session, caller.project.cwd, featureId);
    refuseUserCall(caller.session, caller.project.cwd, featureId, 'answer');
    const stop = unitStop(caller.project.cwd, featureId);
    if (!stop) throw new FactoryRouteError(404, `${featureId} is not a factory item of this project`);
    if (!unitActions(stop).includes('answer')) throw new FactoryRouteError(409, actionRefusal(stop, featureId));
    return answerItem(caller.project, featureId, body.answer, caller.id, caller.reason);
  };
  // The target in the body, as release and the rest take it (a long track name in a path is a 404).
  app.post<{ Body?: unknown }>('/api/agent/factory/answer', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      return answerFromSession(request, body, body.target);
    } catch (error) {
      return sendError(reply, error);
    }
  });
  // The route from before, kept for what already calls it; the same checks.
  app.post<{ Params: { featureId: string }; Body?: unknown }>('/api/agent/factory/items/:featureId/answer', async (request, reply) => {
    try {
      return answerFromSession(request, bodyOf(request.body), request.params.featureId);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // `cr factory release|approve|changes|retry <id>` (project/factory-agent-commands.md): what the
  // board's buttons do, through the same functions (unit-commands.ts), refused unless the
  // unit's status lists the action.
  for (const action of ['release', 'approve', 'changes', 'retry'] as const) {
    app.post<{ Body?: unknown }>(`/api/agent/factory/${action}`, async (request, reply) => {
      try {
        const body = bodyOf(request.body);
        const caller = actingCaller(deps, request, body);
        refuseStarted(caller, action);
        const raw = body.target;
        if (typeof raw !== 'string' || !raw.trim()) throw new FactoryRouteError(400, `Name the feature id or track to ${action === 'changes' ? 'send changes to' : action}`);
        const note = body.note;
        if (note !== undefined && (typeof note !== 'string' || note.length > MAX_NOTE)) {
          throw new FactoryRouteError(400, `note must be text of at most ${MAX_NOTE} characters`);
        }
        if (action === 'changes' && (typeof note !== 'string' || !note.trim())) throw new FactoryRouteError(400, 'Say what to change (note)');
        if ((action === 'approve' || action === 'retry') && note !== undefined) throw new FactoryRouteError(400, `${action} takes no note`);
        const featureId = resolveTarget(caller.project, raw.trim());
        refuseOverCap(caller.session, caller.project.cwd, featureId);
        refuseUserCall(caller.session, caller.project.cwd, featureId, action);
        const result = runUnitCommand(caller.project.cwd, featureId, action, {
          ...(typeof note === 'string' && note.trim() ? { note } : {}),
          by: caller.id,
          reason: caller.reason,
        });
        logger.info({ cwd: caller.project.cwd, session: caller.id, action, unit: result.unitId }, 'factory: a session acted on a stopped unit');
        return result;
      } catch (error) {
        return sendError(reply, error);
      }
    });
  }

  // `cr factory drop-merge <mq-id> --reason "<why>"`: discard a parked merge entry of the caller's project.
  app.post<{ Body?: unknown }>('/api/agent/factory/drop-merge', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const caller = actingCaller(deps, request, body);
      refuseStarted(caller, 'drop merge entries of');
      const raw = body.target;
      if (typeof raw !== 'string' || !/^mq-[0-9a-f-]+$/.test(raw.trim())) throw new FactoryRouteError(400, 'Name the merge entry id (mq-…) to discard');
      const id = raw.trim();
      if (typeof body.reason !== 'string' || !body.reason.trim()) throw new FactoryRouteError(400, 'Say why the merge entry is discarded: --reason "<why>"');
      const entry = getMerge(id);
      if (!entry || pathKey(entry.projectCwd) !== pathKey(caller.project.cwd)) throw new FactoryRouteError(404, 'No such merge entry in this project');
      // Over its cap, a manager escalates; a merge with no factory item has no unit to count against.
      const featureId = entry.featureIds.find((f) => getItem(entry.projectCwd, f));
      if (featureId) refuseOverCap(caller.session, caller.project.cwd, featureId);
      discardParkedMerge(id, caller.id, body.reason, caller.project.cwd);
      logger.info({ cwd: caller.project.cwd, session: caller.id, merge: id }, 'factory: a session discarded a parked merge entry');
      return { ok: true, id };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { featureId: string }; Body?: unknown }>('/api/agent/factory/triage/:featureId', async (request, reply) => {
    try {
      const body = bodyOf(request.body);
      const caller = actingCaller(deps, request, body);
      // Agents must not close another agent's work (as `factory cancel`).
      if (caller.session.spawnedBy) throw new AgentSessionError(403, 'A started session cannot settle triage; ask the session that started it');
      refuseOverCap(caller.session, caller.project.cwd, request.params.featureId);
      const result = await triageItem(caller.project, request.params.featureId, body.action, body.others, body.note, caller.id, caller.reason);
      if (result.action === 'accept') void getDispatcher()?.tick();
      return result;
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
