import { FactoryEngineError, getDispatcher, releaseParked } from './dispatcher.js';
import { tearDownWhenMerged } from './factory-boot.js';
import { requeueMerge } from './merge-queue.js';
import { discardMerge, getMerge, latestMergeFor } from './merge-queue-store.js';
import { MOCKUP_REVISIONS_MAX, readMockupState, writeMockupState } from './mockup-files.js';
import type { ParkEndedBy } from './parks.js';
import { getRunState, saveRunState, unitIdFor } from './run-state.js';
import { ASKED_CHANGES_NOTE, ASKED_CHANGES_PREFIX, MERGE_VERIFY_NOTE, recordReviewRequest } from './review-step.js';
import { RELEASE_NOTE } from './runner.js';
import { getItem } from './store.js';
import { CLOSED_STATUSES } from './types.js';
import { isTrackWorkflow, recordOutcome, templateFor } from './templates.js';
import {
  actionRefusal,
  canSendBack,
  SEND_BACK_CHOICES,
  takesOutcome,
  unitActions,
  unitStop,
  type UnitAction,
  type UnitStop,
} from './unit-actions.js';
import { pathKey } from '../utils/paths.js';
import { MAX_REASON } from '../manager/caller.js';
import { recordDecision } from '../manager/decisions.js';
import { unitFeatureIds } from '../manager/events.js';

/**
 * What a person does about a stopped unit, for both doors (project/factory-agent-commands.md):
 * the board's routes (board-routes.ts release and merge retry, mockup-routes.ts comment) and
 * the session commands `cr factory release | approve | changes | retry` (factory-routes.ts).
 * One implementation, so the two never drift apart. Every refusal is thrown before any
 * write: a refused "changes" must leave no note behind for the step.
 *
 * Who did it, and what they wrote, goes on the park row it ends (parks.ts `closePark`).
 */

export class UnitCommandError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'UnitCommandError';
  }
}

/** A note past this is refused rather than cut mid-thought (release, changes). */
export const MAX_NOTE = 8_000;
/** A mockup comment past this is refused. */
export const MAX_COMMENT = 8_000;

export type ReleaseOutcome = 'approved' | 'changes';

/**
 * Whether a release note is kept for a builder run: only when the release starts another
 * round. A report-gate release goes straight to the merge, so it is only recorded on the
 * park. Kept, the runner hands it to the next builder run and drops it at the merge step
 * if none came (runner.ts RELEASE_NOTE).
 */
function noteReachesAgent(stop: UnitStop): boolean {
  return unitActions(stop).includes('release') && stop.step !== 'merge';
}

function handbackLine(stop: UnitStop, note: string): string {
  const what = stop.kind ? `${stop.kind} at ${stop.step ?? 'setup'}` : `parked at ${stop.step ?? 'setup'}`;
  return `This unit was released from its stop (${what}) with a note for you:\n${note.trim()}`;
}

/**
 * Hand a parked unit back to the dispatcher: `approved` records a review (or a mockup)
 * as passed, `changes` sends a review to its fix with the note as findings, no outcome
 * starts another round, the note (if any) waiting for its next agent run. The board's
 * release route's checks, as they were.
 */
export function releaseUnit(
  projectCwd: string,
  featureId: string,
  opts: {
    outcome?: ReleaseOutcome;
    note?: string;
    by: ParkEndedBy['actor'];
    stop?: UnitStop;
    /** What the decision log calls it, when not what the outcome says (`retry` releases too). */
    action?: string;
    /** The manager's reason (manager/decisions.ts). */
    reason?: string | null;
  }
): void {
  const { outcome, note } = opts;
  const item = getItem(projectCwd, featureId);
  if (!item) throw new UnitCommandError(404, `${featureId} is not a factory item`);
  if (item.status !== 'parked') throw new UnitCommandError(409, `${featureId} is not parked`);
  const unitId = unitIdFor(item, isTrackWorkflow(item.workflow));
  const state = getRunState(projectCwd, unitId);
  // Parked by the merge queue: its items reopened would sit handed off, never claimed again.
  // A verify-failed park alone goes back to its builder, with a note (sendBackMerge).
  if (state?.handedOffAt) {
    const stop = opts.stop ?? unitStop(projectCwd, featureId);
    if (outcome !== 'approved' && stop && canSendBack(stop)) {
      sendBackMerge(projectCwd, featureId, { note, by: opts.by, stop, reason: opts.reason });
      return;
    }
    throw new UnitCommandError(409, 'This unit is in the merge queue; retry its merge instead');
  }
  // releaseParked records the outcome against whichever step parked it: an "approved" on a
  // runaway park at implement would skip the step. Outcomes belong to a parked review, and
  // "approved" to a mockup too (a comment, not "changes", revises one: commentOnMockup).
  const parkedAt = state?.progress.parked;
  if (outcome !== undefined && !takesOutcome(parkedAt, outcome)) {
    const waiting = parkedAt === 'mockup' ? 'Approve the mockup, or comment on it' : `${featureId} is not waiting on a review`;
    throw new UnitCommandError(409, `${waiting}; release it without an outcome`);
  }
  // A mockup approved after a run that wrote no page would hand implement nothing to follow.
  if (parkedAt === 'mockup' && outcome === 'approved' && state && !readMockupState(state.progress).ready) {
    throw new UnitCommandError(409, 'There is no mockup to approve yet; release it to build one');
  }

  // Writes, every refusal above.
  const text = note?.trim() || null;
  if (state && outcome === 'changes') {
    // A person asked for this pass, so it gets both fix steps' loops back: with them spent,
    // review-fix (earlier Send backs count) would park at its cap without running, and so
    // would `fix` if the requested change breaks the verify that follows it.
    state.progress.loops.fix = 0;
    state.progress.loops['review-fix'] = 0;
    if (!text) saveRunState(projectCwd, unitId, { progress: state.progress });
  }
  if (state && outcome === 'changes' && text) {
    // review-fix reads the findings from the `review` note when the reviewer stored none, and
    // the person's own (ASKED_CHANGES_NOTE) always, beside whatever the reviewer found.
    // review-fix clears that `review` text once it used the note (it is not the reviewer's verdict).
    state.progress.notes.review = `${ASKED_CHANGES_PREFIX}${text}`;
    state.progress.notes[ASKED_CHANGES_NOTE] = text;
    // Kept past review-fix, for the whole-track review of a laned track.
    recordReviewRequest(state.progress, text);
    saveRunState(projectCwd, unitId, { progress: state.progress });
  } else if (state && outcome === undefined && text) {
    // The caller's facts when it has them (runUnitCommand read them to check the action).
    const stop = opts.stop ?? unitStop(projectCwd, featureId);
    if (stop && noteReachesAgent(stop)) {
      // For the next builder run only (runner.ts RELEASE_NOTE): a review it re-runs first never reads it,
      // and it goes, kept only on the park row, if no builder run follows. An earlier one still waiting stays.
      const waiting = state.progress.notes[RELEASE_NOTE];
      const line = handbackLine(stop, text);
      state.progress.notes[RELEASE_NOTE] = waiting ? `${waiting.trim()}\n\n${line}` : line;
      saveRunState(projectCwd, unitId, { progress: state.progress });
    }
  }
  try {
    releaseParked(projectCwd, featureId, { ...(outcome ? { outcome } : {}), by: { actor: opts.by, note: text } });
  } catch (error) {
    if (error instanceof FactoryEngineError) throw new UnitCommandError(409, error.message);
    throw error;
  }
  recordDecision({
    projectCwd,
    unitId,
    featureIds: unitFeatureIds(projectCwd, unitId),
    action: opts.action ?? (outcome === 'approved' ? 'approve' : outcome === 'changes' ? 'changes' : 'release'),
    reason: opts.reason,
    note: text,
    by: opts.by,
  });
  // Fill the seat now rather than at the next tick.
  void getDispatcher()?.tick();
}

/**
 * Send a waiting mockup back to its own session with a comment; it revises and parks
 * again. The board's mockup comment route's checks, as they were.
 */
export function commentOnMockup(
  projectCwd: string,
  featureId: string,
  text: string,
  by: ParkEndedBy['actor'],
  reason?: string | null
): { revision: number; maxRevisions: number } {
  const item = getItem(projectCwd, featureId);
  if (!item) throw new UnitCommandError(404, `${featureId} is not a factory item`);
  const unitId = unitIdFor(item, isTrackWorkflow(item.workflow));
  const state = getRunState(projectCwd, unitId);
  if (item.status !== 'parked' || state?.progress.parked !== 'mockup') {
    throw new UnitCommandError(409, `${featureId} is not waiting on a mockup`);
  }
  const mockup = readMockupState(state.progress);
  if (mockup.revisions >= MOCKUP_REVISIONS_MAX) {
    throw new UnitCommandError(409, `The mockup was revised ${MOCKUP_REVISIONS_MAX} times already; approve it, or cancel the item and file it again`);
  }
  writeMockupState(state.progress, { ...mockup, comment: text.trim() });
  saveRunState(projectCwd, unitId, { progress: state.progress });
  try {
    releaseParked(projectCwd, featureId, { by: { actor: by, note: text.trim() } });
  } catch (error) {
    if (error instanceof FactoryEngineError) throw new UnitCommandError(409, error.message);
    throw error;
  }
  recordDecision({ projectCwd, unitId, featureIds: unitFeatureIds(projectCwd, unitId), action: 'changes', reason, note: text, by });
  void getDispatcher()?.tick();
  return { revision: mockup.revisions + 1, maxRevisions: MOCKUP_REVISIONS_MAX };
}

/** Run a parked merge entry again (merge-queue.ts requeueMerge); its worktree goes once it merges. */
export function retryMerge(id: string, by: ParkEndedBy['actor'], reason?: string | null): { position: number } {
  const ticket = requeueMerge(id, { actor: by });
  if (!ticket) throw new UnitCommandError(409, 'That merge entry is not parked');
  const entry = getMerge(id);
  if (entry) {
    const item = entry.featureIds.map((f) => getItem(entry.projectCwd, f)).find((i) => !!i);
    recordDecision({
      projectCwd: entry.projectCwd,
      unitId: item ? unitIdFor(item, isTrackWorkflow(item.workflow)) : null,
      featureIds: entry.featureIds,
      action: 'retry',
      reason,
      by,
    });
  }
  // Merged at last: an item's or a lane's worktree goes, as after a first-time merge.
  const record = getMerge(id);
  if (record) tearDownWhenMerged(record, ticket);
  // Its outcome arrives through the feed (`done` never rejects); nobody waits on it here.
  return { position: ticket.position };
}

/**
 * Send a unit whose merge entry parked on a failed verify back to its builder, with a note
 * (f-63wo4y): `cr factory release|changes --note`, the board's release route and its
 * "Send back to the builder" button all come here. The parked entry is discarded (kept as a
 * row, with who and the note), the unit leaves the merge queue, and the review is recorded
 * as `changes`: review-fix runs next with the note and the entry's failing output, then
 * verify and review again as the template says, and the merge step queues a new entry.
 *
 * Every refusal comes before the first write, which is the discard itself: conditional on
 * the entry still being parked, so a concurrent Retry leaves the unit as it was.
 */
export function sendBackMerge(
  projectCwd: string,
  featureId: string,
  opts: { note?: string; by: ParkEndedBy['actor']; stop?: UnitStop; reason?: string | null }
): void {
  const stop = opts.stop ?? unitStop(projectCwd, featureId);
  if (!stop) throw new UnitCommandError(404, `${featureId} is not a factory item of this project`);
  if (!canSendBack(stop) || !stop.merge || !stop.state) throw new UnitCommandError(409, actionRefusal(stop, featureId));
  const text = opts.note?.trim() ?? '';
  if (!text) throw new UnitCommandError(409, `${featureId} is parked in the merge queue with the project's checks failing: ${SEND_BACK_CHOICES}`);
  if (text.length > MAX_NOTE) throw new UnitCommandError(400, `note must be at most ${MAX_NOTE} characters`);
  const lead = getItem(projectCwd, stop.unit.lead.featureId) ?? getItem(projectCwd, featureId);
  const template = lead ? templateFor(lead.workflow) : null;
  const hasFix = !!template?.steps.some((s) => s.id === 'review-fix') && !!template?.steps.some((s) => s.id === 'review');
  if (!template || !hasFix) throw new UnitCommandError(409, `${featureId}'s workflow has no review fix to send it back to: retry its merge`);
  const { unitId } = stop.unit;
  const merge = stop.merge;
  // What failed: what the parked entry already holds (no new capture of verify logs).
  const failed = merge.detail?.trim() || stop.park?.reason?.trim() || "The project's checks failed (the merge queue kept no output).";

  // Writes, every refusal above. The first is the conditional discard.
  if (!discardMerge(merge.id, opts.by, text)) throw new UnitCommandError(409, 'That merge entry is no longer parked');
  const progress = stop.state.progress;
  // The person's note is their requested change, as a review's Send back records it
  // (releaseUnit `changes`); the failing output goes to the fix turn only.
  recordOutcome(template, progress, 'review', 'changes');
  // An approved review had review-fix skipped; it runs now.
  progress.skipped = progress.skipped.filter((s) => s !== 'review-fix');
  delete progress.outcomes['review-fix'];
  delete progress.outcomes.merge;
  progress.loops.fix = 0;
  progress.loops['review-fix'] = 0;
  progress.notes.review = `${ASKED_CHANGES_PREFIX}${text}`;
  progress.notes[ASKED_CHANGES_NOTE] = text;
  progress.notes[MERGE_VERIFY_NOTE] = failed;
  recordReviewRequest(progress, text);
  progress.parked = null;
  saveRunState(projectCwd, unitId, { progress, handedOffAt: null, parkReason: null });
  try {
    // Closes the merge park as released, by whom and with the note, and opens the items.
    releaseParked(projectCwd, stop.unit.lead.featureId, { by: { actor: opts.by, note: text } });
  } catch (error) {
    if (error instanceof FactoryEngineError) throw new UnitCommandError(409, error.message);
    throw error;
  }
  recordDecision({
    projectCwd,
    unitId,
    featureIds: unitFeatureIds(projectCwd, unitId),
    // "you sent it back" (decisions.ts PAST), whichever verb asked for it.
    action: 'changes',
    reason: opts.reason,
    note: text,
    by: opts.by,
  });
  void getDispatcher()?.tick();
}

/** The board's "Send back to the builder" on a parked merge entry: the unit it is the current entry of. */
export function sendBackMergeEntry(id: string, note: unknown, by: ParkEndedBy['actor']): void {
  if (note !== undefined && typeof note !== 'string') throw new UnitCommandError(400, 'note must be text');
  const entry = getMerge(id);
  if (!entry) throw new UnitCommandError(404, 'No such merge entry');
  const live = liveUnitOfMerge(entry);
  if (!live) throw new UnitCommandError(409, 'No factory unit waits on that merge entry');
  sendBackMerge(entry.projectCwd, live.featureId, { note: note as string | undefined, by });
}

/** Longest reason a discard keeps: the agent route's limit, so the board and the CLI agree. */
export const MAX_DISCARD_REASON = MAX_REASON;

/**
 * The live unit whose current merge entry is `entry`, or null: a unit not done or cancelled,
 * handed off, whose branch's newest entry this is. Discarding that entry would leave the unit
 * handed off with no action; Cancel is the way out of it.
 */
export function liveUnitOfMerge(entry: { id: string; projectCwd: string; featureIds: string[] }): { featureId: string } | null {
  for (const featureId of entry.featureIds) {
    const item = getItem(entry.projectCwd, featureId);
    if (!item || CLOSED_STATUSES.includes(item.status)) continue;
    const state = getRunState(entry.projectCwd, unitIdFor(item, isTrackWorkflow(item.workflow)));
    if (state?.handedOffAt && state.branch && latestMergeFor(entry.projectCwd, state.branch)?.id === entry.id) return { featureId };
  }
  return null;
}

/**
 * Discard a parked merge entry: its row stays as `discarded` with who, why and when, and no git
 * state is touched. Every refusal comes before the one conditional write. `projectCwd` (the
 * agent door) refuses an entry of another project.
 */
export function discardParkedMerge(id: string, by: ParkEndedBy['actor'], reason: unknown, projectCwd?: string): void {
  if (typeof reason !== 'string' || !reason.trim()) throw new UnitCommandError(400, 'Say why the merge entry is discarded (reason)');
  if (reason.length > MAX_DISCARD_REASON) throw new UnitCommandError(400, `reason must be at most ${MAX_DISCARD_REASON} characters`);
  const entry = getMerge(id);
  if (!entry || (projectCwd !== undefined && pathKey(entry.projectCwd) !== pathKey(projectCwd))) {
    throw new UnitCommandError(404, 'No such merge entry in this project');
  }
  if (entry.status !== 'parked') throw new UnitCommandError(409, `That merge entry is ${entry.status}, not parked: only a parked entry can be discarded`);
  const live = liveUnitOfMerge(entry);
  if (live) throw new UnitCommandError(409, `${live.featureId} is still live and depends on this merge entry: cancel the unit instead (that drops its parked merge)`);
  if (!discardMerge(id, by, reason.trim())) throw new UnitCommandError(409, 'That merge entry is no longer parked');
  const item = entry.featureIds.map((f) => getItem(entry.projectCwd, f)).find((i) => !!i);
  recordDecision({
    projectCwd: entry.projectCwd,
    unitId: item ? unitIdFor(item, isTrackWorkflow(item.workflow)) : null,
    featureIds: entry.featureIds,
    action: 'drop-merge',
    reason: reason.trim(),
    note: id,
    by,
  });
}

export interface UnitCommandResult {
  featureId: string;
  unitId: string;
  featureIds: string[];
  action: UnitAction;
  /** changes on a mockup: the revision it asked for. */
  revision?: number;
  /** retry of a merge: its place in the queue. */
  position?: number;
}

/**
 * A session's `release | approve | changes | retry` on the unit of `featureId`: refused
 * (409, naming the commands that fit) unless unitActions() lists it, then done through
 * the same functions as the board's buttons. `answer` goes through answerItem.
 */
export function runUnitCommand(
  projectCwd: string,
  featureId: string,
  action: Exclude<UnitAction, 'answer'>,
  opts: { note?: string; by: ParkEndedBy['actor']; reason?: string | null }
): UnitCommandResult {
  const stop = unitStop(projectCwd, featureId);
  if (!stop) throw new UnitCommandError(404, `${featureId} is not a factory item of this project`);
  if (!unitActions(stop).includes(action)) throw new UnitCommandError(409, actionRefusal(stop, featureId));
  const done: UnitCommandResult = {
    featureId,
    unitId: stop.unit.unitId,
    featureIds: stop.unit.items.map((i) => i.featureId),
    action,
  };
  // A verify-failed merge park: `release` and `changes` are both the send-back.
  if ((action === 'release' || action === 'changes') && canSendBack(stop)) {
    sendBackMerge(projectCwd, featureId, { note: opts.note, by: opts.by, stop, reason: opts.reason });
    return done;
  }
  switch (action) {
    case 'release':
      releaseUnit(projectCwd, featureId, { note: opts.note, by: opts.by, stop, reason: opts.reason });
      return done;
    case 'approve':
      releaseUnit(projectCwd, featureId, { outcome: 'approved', by: opts.by, stop, reason: opts.reason });
      return done;
    case 'changes':
      if (stop.step === 'mockup') return { ...done, revision: commentOnMockup(projectCwd, featureId, opts.note ?? '', opts.by, opts.reason).revision };
      releaseUnit(projectCwd, featureId, { outcome: 'changes', note: opts.note, by: opts.by, stop, reason: opts.reason });
      return done;
    case 'retry':
      if (stop.handedOff) {
        if (!stop.merge) throw new UnitCommandError(409, actionRefusal(stop, featureId));
        return { ...done, position: retryMerge(stop.merge.id, opts.by, opts.reason).position };
      }
      releaseUnit(projectCwd, featureId, { by: opts.by, stop, action: 'retry', reason: opts.reason });
      return done;
  }
}
