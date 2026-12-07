import { readFileSync } from 'fs';
import { join } from 'path';
import { createLogger } from '../utils/logger.js';
import type { RegistryProject } from '../projects/registry.js';
import { readProjectPlan } from '../projects/project-plan.js';
import { featuresOf } from '../projects/project-doc-format.js';
import { ensureTrackBranch } from '../projects/track-branches.js';
import type { TrackBranch } from '../projects/track-store.js';
import { commitWorktreePlanning, docRelOf, nameFiles } from '../projects/track-plan.js';
import { withProjectLock } from '../projects/project-lock.js';
import { getDispatcher } from './dispatcher.js';
import { INBOX_TRACK } from './plan-lines.js';
import { factoryLaneSettings, factoryReviewSettings } from './review-settings.js';
import { chainEdges, cutLanes, groupLanes, laneLoop, type LaneFeature, type LaneLink } from './lanes.js';
import { factorySeatSettings } from './seats.js';
import { MODEL_TIERS } from './shape-step.js';
import { deleteRunState, ensureRunState, getRunState, laneRunStates, saveRunState, unitIdFor } from './run-state.js';
import { parseSplitNote, SPLIT_NOTE } from './lanes.js';
import { addDependency, createItem, deleteItem, getItem, listDependencies, listItems, removeDependency, updateItem } from './store.js';
import { isTrackWorkflow, TRACK_TEMPLATE } from './templates.js';
import { CLOSED_STATUSES, DEFAULT_PRIORITY, REVIEW_GRANULARITIES, type ReviewGranularity } from './types.js';

const logger = createLogger('factory-send');

/**
 * Sending a planned track to the factory (project/code-factory.md: "A planned
 * track — planned and specced in a session"). No planner, spec or mockup
 * step: the spec is the input. The track's open features become items of the
 * `track` workflow, which one agent works in order in the track's worktree,
 * one commit per feature, reviewed per track or per feature.
 *
 * ▶ on a Workspace track sends with nothing overridden (Settings defaults); a
 * session that planned the track may override the review granularity and the
 * model per feature.
 *
 * Lanes (project/factory-track-lanes.md): unless the send asks for one agent
 * (`oneAgent`, ▾ Send as one agent) or Settings says Never, the open features are
 * split into lanes whenever two or more groups of them have no link (lanes.ts),
 * with no approval step. A planning session may declare the lanes itself
 * (`lanes`, with cross-lane `after` edges), and then the automatic split does not run.
 */

export class SendError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'SendError';
  }
}

export interface SendInput {
  project: RegistryProject;
  track: unknown;
  review?: unknown;
  models?: unknown;
  /** Declared lanes: each a list of open feature ids, worked in that order by one agent. */
  lanes?: unknown;
  /** Cross-lane waits, `[waiting, waitedOn]` pairs: a `blocks` edge each. Only with `lanes`. */
  after?: unknown;
  /** Keep the track one agent for this send. */
  oneAgent?: unknown;
}

export interface SentFeature {
  featureId: string;
  title: string;
  model: string | null;
  /** `queued` now, or already in the factory from an earlier send. */
  state: 'queued' | 'already queued';
  /** The lane it runs in, null when the track runs whole. */
  lane: number | null;
}

/** How the send decided the track's shape. */
export type SplitReason =
  /** Two or more groups of features with no link: one lane each. */
  | 'split'
  /** The planning session declared the lanes (`--lane`). */
  | 'declared'
  /** Every feature is linked to another (or there is only one). */
  | 'linked'
  /** Sent as one agent (`--one-agent`, ▾ Send as one agent). */
  | 'one-agent'
  /** Split by hand in the board's drawer while it was still in Ready. */
  | 'by-hand'
  /** Settings → Factory: Split into lanes: Never. */
  | 'never';

export interface SentLane {
  lane: number;
  featureIds: string[];
}

export interface SendPlan {
  track: string;
  branch: string;
  worktreePath: string;
  /** The granularity in force: the override, else Settings → Factory's. */
  review: ReviewGranularity;
  reviewOverridden: boolean;
  features: SentFeature[];
  /** The lanes, in order; empty when the track runs whole. */
  lanes: SentLane[];
  split: SplitReason;
  /** The links found between open features (an automatic split only). */
  links: LaneLink[];
  /** Lanes that may run at once: Settings → Factory's seats one project may use. */
  atOnce: number;
}

export interface SendResult {
  queued: string[];
  plan: SendPlan;
}

export interface SendDeps {
  ensureTrackBranch(project: RegistryProject, track: string): Promise<TrackBranch>;
  /** Commit the worktree's planning files; the code paths still uncommitted, or null when clean. */
  commitPlanning(worktreePath: string, docRel: string, message: string): Promise<string[] | null>;
  /** A spec's text by its project-relative path, read in the track's worktree; null when unreadable. */
  readSpec(worktreePath: string, spec: string): string | null;
}

export const defaultSendDeps: SendDeps = {
  ensureTrackBranch,
  commitPlanning: commitWorktreePlanning,
  readSpec: (worktreePath, spec) => {
    // A spec link is a project-relative path from the plan: one that is absolute or
    // climbs out is not read (checked before any filesystem call, as a UNC path would
    // reach out to its host).
    if (spec.split(/[\\/]/).includes('..') || /^([a-zA-Z]:|[\\/])/.test(spec)) return null;
    try {
      return readFileSync(join(worktreePath, spec), 'utf-8');
    } catch {
      return null;
    }
  },
};

const FEATURE_ID = /^f-[a-z0-9]+$/;

/** The declared lanes and waits, checked against the open features; every refusal is a 400. */
function checkDeclared(lanes: unknown, after: unknown, open: string[]): { lanes: string[][]; after: [string, string][] } | null {
  if (lanes === undefined || lanes === null) {
    if (after !== undefined && after !== null) throw new SendError(400, 'after needs lanes: it orders one declared lane after another');
    return null;
  }
  if (!Array.isArray(lanes) || lanes.length === 0) throw new SendError(400, 'lanes must be a list of lanes, each a list of feature ids');
  const openSet = new Set(open);
  const laneOf = new Map<string, number>();
  const out: string[][] = [];
  lanes.forEach((lane, n) => {
    if (!Array.isArray(lane) || lane.length === 0) throw new SendError(400, `lane ${n + 1} must list at least one feature id`);
    for (const id of lane) {
      if (typeof id !== 'string' || !FEATURE_ID.test(id)) throw new SendError(400, `lane ${n + 1}: ${JSON.stringify(id)} is not a feature id`);
      if (!openSet.has(id)) throw new SendError(400, `${id} is not an open feature of this track`);
      if (laneOf.has(id)) throw new SendError(400, `${id} is in more than one lane`);
      laneOf.set(id, n);
    }
    out.push([...(lane as string[])]);
  });
  const missing = open.filter((id) => !laneOf.has(id));
  if (missing.length > 0) {
    throw new SendError(400, `Every open feature goes in a lane; ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} in none`);
  }
  const edges: [string, string][] = [];
  if (after !== undefined && after !== null) {
    const shape = 'after must be a list of [waiting, waited-on] feature id pairs';
    if (!Array.isArray(after)) throw new SendError(400, shape);
    for (const pair of after) {
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((x) => typeof x === 'string')) throw new SendError(400, shape);
      const [from, to] = pair as [string, string];
      for (const id of [from, to]) if (!laneOf.has(id)) throw new SendError(400, `after: ${id} is in no lane of this send`);
      if (laneOf.get(from) === laneOf.get(to)) {
        throw new SendError(400, `after: ${from} and ${to} share a lane, which already works them in order`);
      }
      edges.push([from, to]);
    }
  }
  return { lanes: out, after: edges };
}

/** "lane 2 (f-a, f-b) waits on lane 4 (f-c), which waits on lane 2", numbered as the lanes would run. */
function loopMessage(loop: number[], lanes: string[][]): string {
  const named = (n: number) => `lane ${n} (${lanes[n - 1].join(', ')})`;
  const chain = loop.slice(1).map((n, i) => (i === 0 ? `waits on ${named(n)}` : `which waits on ${i === loop.length - 2 ? `lane ${n}` : named(n)}`));
  return `These lanes wait on each other in a loop and would never start: ${named(loop[0])} ${chain.join(', ')}. Move a feature to another lane, or drop an after edge`;
}

// A model alias or a full model id; claude-run passes nothing else to the shell anyway.
const MODEL = /^claude-[a-z0-9.-]+$/;

function checkModels(models: unknown, featureIds: Set<string>): Record<string, string> {
  if (models === undefined || models === null) return {};
  if (typeof models !== 'object' || Array.isArray(models)) throw new SendError(400, 'models must map feature ids to a model');
  const out: Record<string, string> = {};
  for (const [id, tier] of Object.entries(models as Record<string, unknown>)) {
    if (!featureIds.has(id)) throw new SendError(400, `${id} is not an open feature of this track`);
    if (typeof tier !== 'string' || !((MODEL_TIERS as readonly string[]).includes(tier) || MODEL.test(tier))) {
      throw new SendError(400, `The model for ${id} must be one of ${MODEL_TIERS.join(', ')} or a claude-… model id`);
    }
    out[id] = tier;
  }
  return out;
}

export async function sendTrack(input: SendInput, deps: SendDeps = defaultSendDeps): Promise<SendResult> {
  const { project } = input;
  if (typeof input.track !== 'string' || !input.track.trim()) throw new SendError(400, 'track is required');
  const trackName = input.track.trim();
  if (trackName === INBOX_TRACK) {
    throw new SendError(400, 'The Inbox holds loose work, which runs item by item: file work with "factory add" instead');
  }
  if (input.review !== undefined && input.review !== null && !(REVIEW_GRANULARITIES as readonly unknown[]).includes(input.review)) {
    throw new SendError(400, `review must be one of ${REVIEW_GRANULARITIES.join(', ')}`);
  }
  const review = (input.review ?? null) as ReviewGranularity | null;

  const track = readProjectPlan(project).doc.tracks.find((t) => t.name === trackName);
  if (!track) throw new SendError(404, `No track "${trackName}" in this project's plan`);
  const open = featuresOf(track).filter((f) => f.status !== 'done' && f.id);
  if (open.length === 0) throw new SendError(400, `"${trackName}" has no open features to send`);
  const models = checkModels(input.models, new Set(open.map((f) => f.id)));
  if (input.oneAgent !== undefined && input.oneAgent !== null && typeof input.oneAgent !== 'boolean') {
    throw new SendError(400, 'oneAgent must be true or false');
  }
  const oneAgent = input.oneAgent === true;
  const declared = checkDeclared(input.lanes, input.after, open.map((f) => f.id));
  if (oneAgent && declared) throw new SendError(400, 'Send either lanes or one agent, not both');
  // A lane starts only once all its features may: cut it where a later feature waits
  // on another lane (lanes.ts), then refuse lanes left waiting on each other, before
  // anything is written.
  const declaredLanes = declared ? cutLanes(declared.lanes, declared.after) : null;
  if (declared && declaredLanes) {
    const loop = laneLoop(declaredLanes, [...declared.after, ...chainEdges(declared.lanes)]);
    if (loop) throw new SendError(400, loopMessage(loop, declaredLanes));
    // One lane is a whole track: one agent works it in PROJECT.md's order, with no order
    // edges. Refused rather than reordered, so the plan keeps showing what runs first.
    const planOrder = open.map((f) => f.id);
    if (declaredLanes.length === 1 && declaredLanes[0].join() !== planOrder.join()) {
      throw new SendError(
        400,
        `One lane runs in PROJECT.md's order (${planOrder.join(', ')}), not the order sent (${declaredLanes[0].join(', ')}): reorder the track's lines in PROJECT.md, or drop --lane`
      );
    }
  }

  // One unit per track at a time. Features sent beside a unit still in the
  // factory would be outside its claimed set and its progress (featuresDone);
  // they wait for it to finish.
  const running = listItems({ projectCwd: project.cwd }).filter(
    (i) => i.trackName === trackName && isTrackWorkflow(i.workflow) && !CLOSED_STATUSES.includes(i.status)
  );
  if (running.length > 0) {
    throw new SendError(
      409,
      `"${trackName}" is already in the factory (${running.map((i) => i.featureId).join(', ')}); send the rest once it has finished`
    );
  }

  const fresh = open.filter((f) => {
    const item = getItem(project.cwd, f.id);
    return !item || CLOSED_STATUSES.includes(item.status);
  });
  if (fresh.length === 0) throw new SendError(409, `Every open feature of "${trackName}" is already in the factory`);

  // The factory works the track in its worktree: create it now (moving the
  // plan there) so the run finds it, and so the user sees the branch at once.
  const branch = await deps.ensureTrackBranch(project, trackName);
  // A fresh unit refuses a dirty worktree. Planning files (a session's spec and
  // plan edits) are committed for it; code someone is still editing is not.
  const left = await withProjectLock(project.cwd, `sending "${trackName}" to the factory`, () =>
    deps.commitPlanning(branch.worktreePath, docRelOf(project), `plan: "${trackName}" as sent to the factory`)
  );
  if (left && left.length > 0) {
    throw new SendError(409, `The track's worktree has uncommitted changes (${nameFiles(left)}); commit or stash them first`);
  }

  // Every earlier unit of this track is closed: start its progress over. Kept,
  // a merged unit stays handed off (dispatch never claims it again) and any
  // other resumes a finished walk, releasing its claims without doing the work.
  deleteRunState(project.cwd, unitIdFor({ featureId: '', trackName }, true));
  for (const s of laneRunStates(project.cwd, trackName)) deleteRunState(project.cwd, s.unitId);

  // The shape: declared lanes, one agent, or the automatic split over the features
  // this send queues (spec text read in the worktree, where the track's plan lives).
  const freshIds = fresh.map((f) => f.id);
  let groups: string[][];
  let split: SplitReason;
  let links: LaneLink[] = [];
  if (declaredLanes) {
    groups = declaredLanes.map((l) => l.filter((id) => freshIds.includes(id))).filter((l) => l.length > 0);
    split = 'declared';
  } else if (oneAgent) {
    groups = [freshIds];
    split = 'one-agent';
  } else if (factoryLaneSettings().split === 'never') {
    groups = [freshIds];
    split = 'never';
  } else {
    const laneFeatures: LaneFeature[] = fresh.map((f) => ({
      id: f.id,
      title: f.title,
      spec: f.spec,
      specText: f.spec ? deps.readSpec(branch.worktreePath, f.spec) : null,
    }));
    const found = groupLanes(laneFeatures);
    groups = found.groups;
    links = found.links;
    split = groups.length > 1 ? 'split' : 'linked';
  }
  // One group is one agent: the track runs whole, as before lanes.
  const laneOf = new Map<string, number | null>();
  groups.forEach((g, n) => g.forEach((id) => laneOf.set(id, groups.length > 1 ? n + 1 : null)));

  const queued: string[] = [];
  for (const f of fresh) {
    // A feature reopened after the factory closed it (cancelled, or ticked
    // back) runs again as a new item.
    if (getItem(project.cwd, f.id)) deleteItem(project.cwd, f.id);
    createItem({
      projectCwd: project.cwd,
      featureId: f.id,
      trackName,
      workflow: TRACK_TEMPLATE.name,
      priority: f.priority && f.priority >= 1 ? f.priority : DEFAULT_PRIORITY,
      modelTier: models[f.id] ?? null,
      reviewGranularity: review,
      lane: laneOf.get(f.id) ?? null,
    });
    queued.push(f.id);
  }
  // A declared wait across lanes: the waiting lane is claimed once the other's feature is done.
  for (const [from, to] of declared?.after ?? []) {
    if (queued.includes(from) && queued.includes(to)) addDependency({ projectCwd: project.cwd, fromFeature: from, toFeature: to, type: 'blocks' });
  }
  // Each lane's order, as edges (lanes.ts chainEdges): declared lanes as declared, so
  // the first feature of a cut-off lane still waits on the one before it. A whole track
  // has none: one agent claims all of it and works it in plan order.
  if (groups.length > 1) {
    for (const [from, to] of chainEdges(declared ? declared.lanes : groups)) {
      if (queued.includes(from) && queued.includes(to)) {
        addDependency({ projectCwd: project.cwd, fromFeature: from, toFeature: to, type: 'blocks', inferred: true });
      }
    }
  }
  const lanes: SentLane[] = groups.length > 1 ? groups.map((featureIds, n) => ({ lane: n + 1, featureIds })) : [];
  // Why it runs as it does, for the board's cards and drawer: kept on the track unit's state.
  const trackUnit = unitIdFor({ featureId: '', trackName }, true);
  const state = ensureRunState(project.cwd, trackUnit);
  state.progress.notes[SPLIT_NOTE] = JSON.stringify({ reason: split, lanes: lanes.length, links });
  saveRunState(project.cwd, trackUnit, { progress: state.progress });
  logger.info({ cwd: project.cwd, track: trackName, queued, review, split, lanes: lanes.length }, 'factory: track sent');
  void getDispatcher()?.tick();

  return {
    queued,
    plan: {
      track: trackName,
      branch: branch.branch,
      worktreePath: branch.worktreePath,
      review: review ?? factoryReviewSettings().granularity,
      reviewOverridden: review !== null,
      features: open.map((f) => ({
        featureId: f.id,
        title: f.title,
        model: queued.includes(f.id) ? (models[f.id] ?? null) : (getItem(project.cwd, f.id)?.modelTier ?? null),
        state: queued.includes(f.id) ? 'queued' : 'already queued',
        lane: queued.includes(f.id) ? (laneOf.get(f.id) ?? null) : (getItem(project.cwd, f.id)?.lane ?? null),
      })),
      lanes,
      split,
      links,
      atOnce: Math.min(lanes.length || 1, factorySeatSettings().total),
    },
  };
}

// ---------------------------------------------------------------------------
// Splitting by hand (the board's drawer, project/factory-track-lanes.md).

export interface RelaneInput {
  project: RegistryProject;
  track: unknown;
  /** Every live feature of the track: a lane number, or `hold` to take it out of this send. */
  assignment: unknown;
}

export interface RelaneResult {
  lanes: SentLane[];
  held: string[];
}

/**
 * Re-split a track that is still in Ready: none of its units has started (no claim,
 * no worktree, no step recorded). Lanes are renumbered in plan order; one lane left
 * means one agent. A held feature leaves the factory and stays unticked in PROJECT.md.
 * Edges between features now in one lane are dropped, and each lane's order is made
 * again as edges (lanes.ts chainEdges); a cross-lane link where one feature's spec
 * uses the other's work becomes a `blocks` edge, so that lane only waits for it. As
 * on a send, a lane is cut where a later feature waits on another lane, and lanes
 * that would wait on each other in a loop are refused (400).
 */
export function relaneTrack(input: RelaneInput): RelaneResult {
  const { project } = input;
  if (typeof input.track !== 'string' || !input.track.trim()) throw new SendError(400, 'track is required');
  const trackName = input.track.trim();
  const items = listItems({ projectCwd: project.cwd }).filter(
    (i) => i.trackName === trackName && isTrackWorkflow(i.workflow) && !CLOSED_STATUSES.includes(i.status)
  );
  if (items.length === 0) throw new SendError(404, `"${trackName}" has no factory work to split`);
  const started = (unitId: string) => {
    const s = getRunState(project.cwd, unitId);
    return !!s && (!!s.worktreePath || Object.keys(s.progress.outcomes).length > 0 || s.progress.current !== null || !!s.handedOffAt);
  };
  const unitIds = new Set(items.map((i) => unitIdFor(i, true)));
  if (items.some((i) => i.status !== 'open' || i.claimOwner || i.workflow !== TRACK_TEMPLATE.name) || [...unitIds].some(started)) {
    throw new SendError(409, `"${trackName}" has started; it can be split by hand only while it is still in Ready`);
  }
  const raw = input.assignment;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SendError(400, 'assignment must map each feature id to a lane number or "hold"');
  const assignment = raw as Record<string, unknown>;
  const ids = items.map((i) => i.featureId);
  for (const key of Object.keys(assignment)) if (!ids.includes(key)) throw new SendError(400, `${key} is not live factory work of "${trackName}"`);
  const laneOf = new Map<string, number>();
  const held: string[] = [];
  for (const id of ids) {
    const v = assignment[id];
    if (v === 'hold') held.push(id);
    else if (typeof v === 'number' && Number.isInteger(v) && v >= 1) laneOf.set(id, v);
    else throw new SendError(400, `${id} needs a lane number or "hold"`);
  }
  if (laneOf.size === 0) throw new SendError(400, 'Hold some features, not all of them: cancel the track to take it all out');

  // Renumbered in plan order (the items' order), so lane 1 holds the first feature.
  const plan = readProjectPlan(project).doc.tracks.find((t) => t.name === trackName);
  const order = plan ? featuresOf(plan).map((f) => f.id) : [];
  const rank = (id: string) => (order.indexOf(id) === -1 ? Number.MAX_SAFE_INTEGER : order.indexOf(id));
  const sent = [...laneOf.keys()].sort((a, b) => rank(a) - rank(b));
  const renumber = new Map<number, number>();
  for (const id of sent) {
    const given = laneOf.get(id) as number;
    if (!renumber.has(given)) renumber.set(given, renumber.size + 1);
  }
  const byHand = [...renumber.values()].map((lane) => sent.filter((id) => renumber.get(laneOf.get(id) as number) === lane));
  const whole = byHand.length === 1;
  const handLane = (id: string) => byHand.findIndex((l) => l.includes(id));

  // The waits between the new lanes: earlier edges between them (declared, or from an
  // earlier split) that are not a lane's order, and links where one feature uses the
  // other's work. Then the same cut and loop check as a send, before anything is written.
  const trackUnit = unitIdFor({ featureId: '', trackName }, true);
  const state = ensureRunState(project.cwd, trackUnit);
  const links = parseSplitNote(state.progress.notes[SPLIT_NOTE])?.links ?? [];
  const existing = listDependencies(project.cwd).filter((d) => d.type === 'blocks' && laneOf.has(d.fromFeature) && laneOf.has(d.toFeature));
  const waits: [string, string][] = [
    ...existing.filter((d) => !d.inferred).map((d): [string, string] => [d.fromFeature, d.toFeature]),
    ...links.filter((l) => l.kind === 'names' || l.kind === 'after').map((l): [string, string] => [l.from, l.to]),
  ].filter(([from, to]) => laneOf.has(from) && laneOf.has(to) && handLane(from) !== handLane(to));
  const final = whole ? byHand : cutLanes(byHand, waits);
  if (!whole) {
    const loop = laneLoop(final, [...waits, ...chainEdges(byHand)]);
    if (loop) throw new SendError(400, loopMessage(loop, final));
  }
  const lanes: SentLane[] = final.map((featureIds, n) => ({ lane: n + 1, featureIds }));
  const finalLane = (id: string): number | null => (final.length === 1 ? null : final.findIndex((l) => l.includes(id)) + 1);

  for (const id of held) deleteItem(project.cwd, id);
  for (const id of sent) updateItem(project.cwd, id, { lane: finalLane(id) });
  // Out go edges now inside one lane (its order is re-made below) and every earlier
  // lane order (inferred), which would otherwise order features of different lanes.
  for (const d of existing) {
    if (d.inferred || finalLane(d.fromFeature) === finalLane(d.toFeature)) removeDependency(project.cwd, d.fromFeature, d.toFeature, 'blocks');
  }
  for (const [from, to] of waits) {
    try {
      addDependency({ projectCwd: project.cwd, fromFeature: from, toFeature: to, type: 'blocks' });
    } catch {
      // A cycle: the other direction already orders them.
    }
  }
  if (final.length > 1) {
    for (const [from, to] of chainEdges(byHand)) {
      try {
        addDependency({ projectCwd: project.cwd, fromFeature: from, toFeature: to, type: 'blocks', inferred: true });
      } catch {
        // A cycle: a wait between them already orders them the other way.
      }
    }
  }
  state.progress.notes[SPLIT_NOTE] = JSON.stringify({ reason: 'by-hand', lanes: final.length === 1 ? 0 : lanes.length, links });
  saveRunState(project.cwd, trackUnit, { progress: state.progress });
  // The old lanes' (empty) states go: the new numbering starts them fresh.
  for (const s of laneRunStates(project.cwd, trackName)) deleteRunState(project.cwd, s.unitId);
  logger.info({ cwd: project.cwd, track: trackName, lanes: lanes.length, held }, 'factory: track split by hand');
  void getDispatcher()?.tick();
  return { lanes: whole ? [] : lanes, held };
}
