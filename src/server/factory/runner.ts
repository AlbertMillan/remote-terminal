import { RunAbortedError, RunTimedOutError, type ClaudeRunResult } from '../agent/claude-run.js';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';
import { ProjectBusyError } from '../projects/project-lock.js';
import { getItem, heartbeat, releaseClaim, updateItem } from './store.js';
import { LEASE_RENEW_MS, type Claimant } from './types.js';
import { unitJobId, type EngineDeps, type UnitRef, type UnitWorktree } from './deps.js';
import { DEFAULT_FACTORY_LIMITS, type FactoryLimits } from './limits.js';
import { getRunState, saveRunState, unitIdOf, type RunStatePatch } from './run-state.js';
import type { TickedLine } from './plan-lines.js';
import { checkSmallDiff, isSmallRun, SMALL_ITEM_MODEL, startRunState } from './small-item.js';
import { optionalFeature, stepHandler, unitFeatureOf, type AgentRequest, type StepContext } from './steps.js';
import { closeResolved, parseDiscovered, type DiscoveredWork } from './triage.js';
import { contextControls } from './context-cap.js';
import { formatFinding, markCheckStuck, recordCheckResult, stuckFile, stuckOn, type FactoryCheckFinding, type FactoryCheckResult } from './check-results.js';
import { factoryRunSettings } from './run-settings.js';
// Registers the reviewer's step handlers (review, review-fix, per-feature track steps).
import { changedFilesSince } from './review-step.js';
// Registers the shaping pass (shape).
import { RESOLVED_NOTE } from './shape-step.js';
import { recordManagerEvent } from '../manager/events.js';
// Registers the mockup-first step (mockup).
import './mockup-step.js';
import { nextStep, recordOutcome, templateFor, type Progress, type WorkflowTemplate } from './templates.js';
import { classifyRunFailure, closePark, lastRunIdOf, openPark, parkKindOf } from './parks.js';
import { FactoryPausedError, isFactoryPaused } from './pause.js';
import { STEP_AT_NOTE } from './live-status.js';
import type { FactoryParkKind } from '../../shared/protocol.js';

const logger = createLogger('factory-runner');

/**
 * Runs one claimed unit of work through its workflow template.
 *
 * - Holds the claim by heartbeat every LEASE_RENEW_MS; a heartbeat the store
 *   refuses means the unit was reclaimed, and the run stops without touching it.
 * - Persists progress after every step (and before, as `current`), so a run
 *   that dies is resumed by the next claimer from its last commit and its
 *   Claude session (`--resume`), skipping every step already recorded.
 * - The runaway guard parks a unit whose runs pass `runawayTokens` in the
 *   usage ledger, checked between steps and on every heartbeat.
 */

export interface ClaimedUnit {
  ref: UnitRef;
  workflow: string;
  /** The claim owner every item of the unit is held under. */
  owner: string;
  modelTier: string | null;
}

export type RunEnd =
  | { kind: 'handed-off' }
  | { kind: 'parked'; reason: string }
  /** Reclaimed under us: someone else has it now. */
  | { kind: 'lost' }
  /** Stopped by the dispatcher (shutdown); the claim was given back. */
  | { kind: 'stopped' }
  /** Stepped aside (the project lock was busy); claim given back, retry after a cool-down. */
  | { kind: 'deferred'; reason: string }
  /** The factory was paused (pause.ts): the step it was in finished, claim given back. */
  | { kind: 'paused' }
  /** Shaping found nothing to change: the items are closed as done with the reason (no merge). */
  | { kind: 'resolved'; reason: string }
  | { kind: 'finished' };

/**
 * The unit's seat (project/factory-seats.md): who holds it while one of its agents
 * runs, and whether it has asked for one yet. The dispatcher reads `requested`:
 * a claimed unit that has not asked still counts against Seats when it decides
 * whether to claim another, or one pass would claim a unit per tick while the
 * first still installs its worktree.
 */
export interface UnitSeat {
  holder: string;
  requested: boolean;
}

/** The seat holder of a unit: the board's unit key. */
export const seatHolderOf = (projectCwd: string, unitId: string) => `${pathKey(projectCwd)}|${unitId}`;

/**
 * Handlers that continue the unit's working conversation; its session is theirs.
 * Not `summary`: it runs fresh on its own model (steps.ts), and a session of its
 * would be taken for the working one by the next resume or a Take over.
 */
const WORK_HANDLERS = new Set(['implement', 'track-features', 'track-features-reviewed', 'fix', 'review-fix']);

/**
 * Builder steps outside WORK_HANDLERS that a release note reaches too: shaping and the
 * mockup work on the item and call runClaude themselves. Checks (self-review, review,
 * summary) never get it.
 */
const BRIEFED_HANDLERS = new Set(['shape', 'mockup']);

/** Handlers that fix what a check found: each finished one bumps `progress.fixRounds`. */
const FIX_HANDLERS = new Set(['fix', 'review-fix']);

const WRITE_TOOLS =['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'Bash'];

/** Sent into a session continued after its run hit the step timeout. */
export function timedOutNote(timeoutMs: number): string {
  const minutes = Math.round(timeoutMs / 60_000);
  return `Your run was stopped at the step's time limit (${minutes} min). Your conversation and your edits
are intact: carry on from where you stopped instead of starting over, and finish in fewer, larger
steps. End with what the task below asks for.

`;
}

const INTERRUPTED = `Your previous attempt at this step was interrupted before it finished (the run was
lost or the server restarted). Your edits since the last commit are still in the working
tree: check what is there and carry on from it rather than starting over.

`;

/** `progress.notes` key: what a terminal session that held the unit left for the next run. */
export const HANDBACK_NOTE = 'handback';

/**
 * `progress.notes` key: what a person wrote when releasing a stopped unit (unit-commands.ts
 * `releaseUnit`), for the next builder run only. Apart from HANDBACK_NOTE, which reaches
 * whichever run comes next (`factory done`'s is for the self-review).
 */
export const RELEASE_NOTE = 'release-note';

/** `progress.notes` key: the current step's agent was killed by a logoff or shutdown this many times running. */
export const SHUTDOWN_NOTE = 'shutdown-kills';

/**
 * A step killed by a logoff or shutdown (0xC0000142, 0x40010004) is requeued, not
 * parked as a failure (review B4); this many times in a row, then it parks, so a
 * machine that keeps failing launches doesn't spin.
 */
export const SHUTDOWN_REQUEUES = 2;

/** Steps whose agent calls continue the unit's working conversation. */
export function workStepIds(template: WorkflowTemplate): string[] {
  return template.steps.filter((s) => WORK_HANDLERS.has(s.handler)).map((s) => s.id);
}

/**
 * Ticks whose untick a refused resolution skipped, because a newer run held the item and
 * will finish the same resolution. That run's own tick finds the line `[x]` and returns
 * nothing for it, so the tick is kept here for it to take back if it ends without closing
 * the item. In memory: the two runs overlap, so they are in one process.
 *
 * Accepted: a restart while the holder runs loses the hand-over, and nothing takes the
 * tick back if that work then ends without closing the item (f-gtb4p2). It needs a lease
 * expiry during the plan tick and then a restart during the holder's run, and the holder
 * carries RESOLVED_NOTE in its saved state, so the next claim resolves again and the `[x]`
 * is right; only a cancel or Take over of that resolution leaves the line ticked. Storing
 * the hand-over on the holder's run state would not survive either: the holder's own
 * progress saves overwrite it.
 */
const handedTicks = new Map<string, { owner: string; line: TickedLine }>();
const tickKey = (cwd: string, id: string) => `${pathKey(cwd)}|${id}`;

/**
 * The progress each runUnit in this process works from, by claim owner (a fresh id per run),
 * from the read of its run state to its end. A run reads its state once, at its start: what
 * is saved afterwards (a refused run's RESOLVED_NOTE) never reaches it.
 */
const liveProgress = new Map<string, Progress>();

/**
 * The owner of the other run that holds the item and will finish a resolution: only while
 * that run's progress carries RESOLVED_NOTE. Without the note (dropped, or another unit's
 * state) that run builds, and the line must not stay ticked for it. A run already going
 * is judged by its own progress, never the saved state: the refused run saves its note just
 * before asking, and a run that read its state earlier never sees it. One not started yet
 * reads the saved state at its start, so the saved note is the one it will act on.
 */
function resolvingRun(cwd: string, id: string, owner: string): string | null {
  const item = getItem(cwd, id);
  if (item?.claimKind !== 'run' || !item.claimOwner || item.claimOwner === owner) return null;
  const notes = (liveProgress.get(item.claimOwner) ?? getRunState(cwd, unitIdOf(item))?.progress)?.notes;
  return notes && RESOLVED_NOTE in notes ? item.claimOwner : null;
}

export async function runUnit(
  unit: ClaimedUnit,
  deps: EngineDeps,
  opts: { signal: AbortSignal; limits?: FactoryLimits; seat?: UnitSeat }
): Promise<RunEnd> {
  const limits = opts.limits ?? DEFAULT_FACTORY_LIMITS;
  const { ref } = unit;
  const cwd = ref.projectCwd;
  const seat: UnitSeat = opts.seat ?? { holder: seatHolderOf(cwd, ref.unitId), requested: false };
  // Every agent call of every step (review, shaping and mockup handlers included)
  // goes through here and takes a seat for as long as it runs, never longer.
  // Back-to-back: once one agent call of this claim has finished, the next asks
  // as `warm` and goes ahead of units that have not started. Local to this
  // runUnit, so the priority lasts one step chain: a park, requeue, hand-off or
  // lost claim ends it, and the next claim starts cold.
  const runClaude = deps.runClaude;
  let chained = false;
  deps = {
    ...deps,
    runClaude: async (folder, prompt, globs, options = {}) => {
      seat.requested = true;
      // A handback still waiting reaches this run: the steps that call runClaude themselves
      // (review, shaping, mockup) never go through agent(), which otherwise takes it first.
      // A release note only reaches a builder run (builderSteps): never a check (self-review,
      // review, summary), or a note released on a stuck review would brief the reviewer.
      // Each is kept until a run that was told it ends: a failed resume's fresh retry is told too.
      const told = handback;
      const released = releaseNote && builderSteps.has(options.tag?.stage ?? currentStep ?? '') ? releaseNote : null;
      const brief = [told, released].filter((s): s is string => !!s).map((s) => `${s.trim()}\n\n`).join('');
      // The agent works in the unit's worktree, and its step writes what it replied (intake,
      // reports, handoff files) in the same turn: checked on both sides of the run.
      stopIfSupplanted();
      try {
        const result = await runClaude(folder, `${brief}${prompt}`, globs, { ...options, seat: { holder: seat.holder, warm: chained } });
        stopIfSupplanted();
        if (told && handback === told) {
          handback = null;
          delete progress.notes[HANDBACK_NOTE];
        }
        if (released && releaseNote === released) {
          releaseNote = null;
          delete progress.notes[RELEASE_NOTE];
        }
        if (told || released) save();
        return result;
      } finally {
        if (!ac.signal.aborted) chained = true;
      }
    },
  };
  const claimant: Claimant = { owner: unit.owner, kind: 'run' };
  const jobId = unitJobId(cwd, ref.unitId);
  // A small loose item starts with shape, self-review and summary skipped (small-item.ts).
  const startsOver = getRunState(cwd, ref.unitId) === null;
  const state = startRunState(cwd, ref, deps.now());
  const progress: Progress = state.progress;

  // One signal for every reason to stop: the dispatcher's, a lost claim, the guard.
  const ac = new AbortController();
  let stopReason: 'stopped' | 'lost' | 'runaway' | null = null;
  const stop = (why: 'stopped' | 'lost' | 'runaway') => {
    if (!stopReason) stopReason = why;
    ac.abort();
  };

  /**
   * Another run holds one of the unit's items (this lease expired): the unit is that run's
   * now, and this one writes nothing more for it (state, items, parks, check results,
   * commits, the merge queue) and ends as lost, as for a refused heartbeat, which may come
   * up to LEASE_RENEW_MS later. A write after an `await` goes through stopIfSupplanted()
   * (saveState() and save() do), or it lands on the newer run's. Not for a session's claim
   * or a cancel: those abort this run and wait for it, and its finished step is kept.
   */
  const supplanted = () =>
    ref.featureIds.some((id) => {
      const item = getItem(cwd, id);
      return item?.claimKind === 'run' && !!item.claimOwner && item.claimOwner !== unit.owner;
    });
  const stopIfSupplanted = () => {
    if (!supplanted()) return;
    stop('lost');
    throw new RunAbortedError();
  };
  const saveState = (patch: RunStatePatch) => {
    stopIfSupplanted();
    saveRunState(cwd, ref.unitId, patch, deps.now());
  };
  const save = () => saveState({ progress });
  /**
   * Give back whatever this run still holds (a track's other features, when one was
   * cancelled or reclaimed), or each keeps a seat until its lease expires. releaseClaim is
   * owner-checked: a new holder is never touched.
   */
  const lost = (): RunEnd => {
    releaseAll(cwd, ref.featureIds, claimant, deps.now());
    logger.warn({ cwd, unit: ref.unitId }, 'factory: lost the claim; stopping without touching the unit');
    return { kind: 'lost' };
  };

  // Claimed again: whatever held it (a wait on another item, a park a Take over
  // resumed) is over. Released parks were closed by their release.
  closePark(cwd, ref.unitId, 'resumed', deps.now());

  const park = (reason: string, step: string | null, kind?: FactoryParkKind, failure?: { detail: string | null; runId: number | null }): RunEnd => {
    // Parking over a newer run would clear its claim (updateItem with a status), so it
    // stops at its next heartbeat, and would report as waiting a unit it is working on.
    // This run ends as lost instead. No await from this check to the writes below.
    // Returned, not thrown: the catch below parks too, where a throw would escape runUnit.
    if (supplanted()) {
      logger.warn({ cwd, unit: ref.unitId, reason }, 'factory: not parked: a newer run holds the unit');
      return lost();
    }
    progress.parked = step;
    progress.current = null;
    saveState({ progress, parkReason: reason });
    // The park history (parks.ts): typed, with its start; its release closes it.
    openPark(cwd, ref.unitId, { kind: kind ?? parkKindOf(reason), step, reason, detail: failure?.detail ?? null, runId: failure?.runId ?? null }, deps.now());
    // The board shows the step it waits at, including one it never started (a loop cap).
    const patch = step ? { status: 'parked' as const, step } : { status: 'parked' as const };
    for (const id of ref.featureIds) updateItem(cwd, id, patch, deps.now());
    deps.notify({ kind: 'parked', projectCwd: cwd, unitId: ref.unitId, reason });
    logger.info({ cwd, unit: ref.unitId, reason }, 'factory: parked');
    return { kind: 'parked', reason };
  };

  const template: WorkflowTemplate | null = templateFor(unit.workflow);
  if (!template) return park(`unknown workflow "${unit.workflow}"`, null);

  if (opts.signal.aborted) stop('stopped');
  else opts.signal.addEventListener('abort', () => stop('stopped'), { once: true });

  const workSteps = workStepIds(template);
  // The steps a release note reaches (the wrapped runClaude above): the ones that work on the code.
  const builderSteps = new Set(template.steps.filter((s) => WORK_HANDLERS.has(s.handler) || BRIEFED_HANDLERS.has(s.handler)).map((s) => s.id));
  /** No builder run follows from here (merge, or the walk is over): a release note still waiting goes, kept only on its park row. */
  const dropReleaseNote = () => {
    if (!releaseNote && !progress.notes[RELEASE_NOTE]) return;
    logger.info({ cwd, unit: ref.unitId }, 'factory: no builder run followed the release; its note stays only in the park history');
    releaseNote = null;
    delete progress.notes[RELEASE_NOTE];
  };
  /**
   * Shaping found nothing to change (shape-step.ts): close the items as done with the
   * reason as their note, the way a triage Resolve does, with no further step and no
   * merge. The reason is on `progress` first (RESOLVED_NOTE), so a busy plan tick
   * (ProjectBusyError: deferred, below) or a lost run finishes this on the next claim
   * without shaping again. The worktree goes last; a failed teardown leaves it done.
   */
  const resolve = async (reason: string, worktree: UnitWorktree): Promise<RunEnd> => {
    // A newer run already holds the items (this lease expired during shaping): saving here
    // would put this run's whole progress over that run's state, and closeResolved would
    // refuse anyway, so the run ends as lost with nothing saved and nothing ticked. Checked
    // with no await before the save, so a run that claims later reads the note it saves.
    if (!ref.featureIds.every((id) => getItem(cwd, id)?.claimOwner === unit.owner)) {
      stop('lost');
      throw new RunAbortedError();
    }
    dropReleaseNote();
    progress.notes[RESOLVED_NOTE] = reason;
    progress.current = null;
    save();
    const what = ref.featureIds.length === 1 ? ref.featureIds[0] : `${ref.featureIds.length} items`;
    const ticked = (await deps.tickPlanLines?.(cwd, ref.featureIds, `plan: resolve ${what} (${reason.length > 72 ? `${reason.slice(0, 71)}…` : reason})`)) ?? [];
    // The same close as a triage Resolve (triage.ts), duplicate groups included, and only
    // while this run still holds the items: a cancel or a Take over may have landed during
    // the tick. Then the run is over as for a lost heartbeat, and its ticks are taken back.
    if (!closeResolved(cwd, ref.featureIds, reason, (item) => item.claimOwner === unit.owner, deps.now())) {
      // Not the lines of an item already closed as done, nor of one a newer run holds (this
      // lease expired during the tick) and will resolve too: its tick finds them `[x]`, so
      // reopening one would leave a done item with an open line. A newer run that builds
      // instead gets the line back open. Read with no await before the untick queues its
      // write, so a run that claims later ticks after it.
      const reopen = ticked.filter((line) => {
        if (getItem(cwd, line.id)?.status === 'done') return false;
        const heir = resolvingRun(cwd, line.id, unit.owner);
        if (heir) handedTicks.set(tickKey(cwd, line.id), { owner: heir, line });
        return !heir;
      });
      if (reopen.length > 0) {
        try {
          await deps.untickPlanLines?.(cwd, reopen, `plan: reopen ${what} (no longer held when its resolution closed)`);
        } catch (error) {
          logger.warn({ cwd, unit: ref.unitId, ticked: reopen, error: (error as Error).message }, 'factory: could not untick the plan lines of a refused resolution');
        }
      }
      stop('lost');
      throw new RunAbortedError();
    }
    releaseAll(cwd, ref.featureIds, claimant, deps.now());
    logger.info({ cwd, unit: ref.unitId, reason }, 'factory: resolved with no change needed');
    // Auto-closed work is an event, as a park is: the manager and the user see it and
    // can act on a wrong "no change needed".
    deps.notify({ kind: 'resolved', projectCwd: cwd, unitId: ref.unitId, reason });
    recordManagerEvent({ projectCwd: cwd, unitId: ref.unitId, featureIds: ref.featureIds, kind: 'resolved', detail: `no change needed: ${reason}` }, deps.now());
    // Only a loose item's own worktree: a track's (or a lane's) is never closed here.
    if (!ref.isTrack && deps.removeWorktree) {
      try {
        const torn = await deps.removeWorktree(cwd, ref.featureIds[0], { path: worktree.path, branch: worktree.branch });
        if (torn.linksLeft.length > 0) logger.warn({ cwd, unit: ref.unitId, linksLeft: torn.linksLeft }, 'factory: resolved item\'s worktree kept: links left in it');
      } catch (error) {
        logger.warn({ cwd, unit: ref.unitId, error: (error as Error).message }, 'factory: could not remove the resolved item\'s worktree');
      }
    }
    return { kind: 'resolved', reason };
  };

  /**
   * As this run ends, however it ends: the ticks an earlier run left to it (handedTicks) go
   * back for every item it did not close, or to the next run that will resolve the item.
   */
  const settleHandedTicks = async (): Promise<void> => {
    const reopen: TickedLine[] = [];
    for (const id of ref.featureIds) {
      const key = tickKey(cwd, id);
      const handed = handedTicks.get(key);
      if (handed?.owner !== unit.owner) continue;
      handedTicks.delete(key);
      if (getItem(cwd, id)?.status === 'done') continue;
      const heir = resolvingRun(cwd, id, unit.owner);
      if (heir) handedTicks.set(key, { owner: heir, line: handed.line });
      else reopen.push(handed.line);
    }
    if (reopen.length === 0) return;
    try {
      await deps.untickPlanLines?.(cwd, reopen, `plan: reopen ${reopen.map((t) => t.id).join(', ')} (its resolution did not close)`);
    } catch (error) {
      logger.warn({ cwd, unit: ref.unitId, ticked: reopen, error: (error as Error).message }, 'factory: could not untick the plan lines of an unfinished resolution');
    }
  };

  // A reopened item (triage.ts reopenItem) or a track sent again: the ledger keeps every
  // token its earlier runs spent, and the runaway guard must not count them again.
  if (startsOver && deps.lastSessionOf(jobId, workSteps) !== null) progress.tokenBase = deps.tokensUsed(jobId);
  const overBudget = () => deps.tokensUsed(jobId) - progress.tokenBase > limits.runawayTokens;
  const beat = setInterval(() => {
    const now = deps.now();
    for (const id of ref.featureIds) {
      if (!heartbeat(cwd, id, unit.owner, now)) return stop('lost');
    }
    if (overBudget()) stop('runaway');
  }, LEASE_RENEW_MS);

  // The step the previous run died inside, if any: its first agent call is told so.
  let interruptedStep: string | null = progress.current;
  // A terminal session held the unit since the last run (session-claims.ts): the
  // first agent call is told what it left, whichever step that call is (`done`'s
  // note is for the self-review).
  let handback: string | null = progress.notes[HANDBACK_NOTE] ?? null;
  // A release left a note (unit-commands.ts): the next builder run is told it, checks never are.
  let releaseNote: string | null = progress.notes[RELEASE_NOTE] ?? null;
  // The newest working session: recorded in agent_runs before each spawn, so it
  // survives a run killed before its envelope (and so before state.sessionId) existed.
  // Only this run state's: a session from before a cancel worked in a worktree that is gone,
  // and resumed it would take its lost commits for done.
  let sessionId: string | null = deps.lastSessionOf(jobId, workSteps, state.createdAt) ?? state.sessionId;
  let currentStep: string | null = null;

  // No await since startRunState read `progress`: no other run's save came in between.
  liveProgress.set(unit.owner, progress);
  try {
    // A lane is worked in its own order (its `blocks` edges, as the dispatcher claimed
    // it), which may differ from the plan's; a whole track and an item in plan order.
    const planned = deps.features(cwd, ref.featureIds);
    const features =
      ref.lane != null ? [...planned].sort((a, b) => ref.featureIds.indexOf(a.id) - ref.featureIds.indexOf(b.id)) : planned;
    const title = ref.isTrack ? ref.trackName : features[0]?.title ?? ref.unitId;
    const worktree: UnitWorktree = await deps.prepareWorktree(ref, title, ac.signal);

    // A track's worktree is usually where the session that planned it works.
    // Its first commit is `git add -A`, so a tree that is already dirty when the
    // factory first takes the track would sweep that session's edits into a
    // feature commit. Refuse until they are committed or stashed. Only a fresh
    // unit: on a resume, the dirt is the factory's own unfinished step.
    const fresh =
      !state.lastCommit &&
      Object.keys(progress.outcomes).length === 0 &&
      progress.featuresDone.length === 0 &&
      progress.featuresBuilt.length === 0 &&
      progress.current === null &&
      !sessionId;
    if (ref.isTrack && fresh) {
      const dirty = await deps.dirtyFiles(worktree.path);
      if (dirty.length > 0) {
        const shown = dirty.slice(0, 5).join(', ') + (dirty.length > 5 ? `, … (${dirty.length} files)` : '');
        return park(`the track worktree has uncommitted changes (${shown}); commit or stash them first`, null);
      }
    }

    saveState({ worktreePath: worktree.path, branch: worktree.branch, baseBranch: worktree.baseBranch, parkReason: null });

    // Work the current step's agent replies listed as discovered (triage.ts).
    let discovered: DiscoveredWork[] = [];
    // The current step's newest agent run: what a step's own `discovered` result is attributed to.
    let lastRunId: string | null = null;

    // A session whose last run ended past the threshold has lost its prompt cache:
    // resuming it re-reads the whole conversation at full price, so the step runs its
    // full prompt (which carries the handoff) in a fresh session instead.
    // Read on every resume, not once per unit: a track runs for hours, and a Settings
    // change must reach it as the step timeout's does.
    const isCold = (session: string, stepId: string): boolean => {
      const coldAfterMs = deps.coldResumeMs?.() ?? limits.coldResumeAfterMinutes * 60_000;
      if (coldAfterMs <= 0 || !deps.lastRunEndedAt) return false;
      const ended = deps.lastRunEndedAt(jobId, session);
      if (ended == null || deps.now() - ended <= coldAfterMs) return false;
      logger.info(
        { cwd, unit: ref.unitId, step: stepId, idleMinutes: Math.round((deps.now() - ended) / 60_000) },
        'factory: session is cold; starting fresh instead of resuming'
      );
      return true;
    };

    const agent = async (stepId: string, req: AgentRequest): Promise<ClaudeRunResult> => {
      // Before contextControls() writes the unit's compaction files.
      stopIfSupplanted();
      let note = stepId === interruptedStep ? INTERRUPTED : '';
      if (note) interruptedStep = null;
      // A release note, on a builder step, after a handback waiting since before it.
      if (releaseNote && builderSteps.has(stepId)) {
        note = `${releaseNote.trim()}\n\n${note}`;
        releaseNote = null;
        delete progress.notes[RELEASE_NOTE];
        save();
      }
      if (handback) {
        note = `${handback.trim()}\n\n${note}`;
        handback = null;
        delete progress.notes[HANDBACK_NOTE];
        save();
      }
      // Read per call: shaping sets a loose item's tier mid-run (a sender's choice stays).
      // A small item has no shaping to pick one: Sonnet unless the sender chose.
      const tier =
        (ref.isTrack ? null : getItem(cwd, ref.featureIds[0])?.modelTier) ?? unit.modelTier ?? (isSmallRun(progress) ? SMALL_ITEM_MODEL : null);
      const model = req.model ?? tier;
      const featureId = req.featureId ?? unitFeatureOf(ref, progress);
      // The context cap and its compaction hooks (context-cap.ts), read per run like the timeout.
      const context = contextControls(deps, { unit: ref, features, step: stepId, featureId, prompt: req.prompt });
      const base = {
        ...context,
        allowedTools: req.access === 'write' ? WRITE_TOOLS : READ_TOOLS,
        timeoutMs: deps.stepTimeoutMs(),
        signal: ac.signal,
        failOnDenial: false,
        tag: {
          projectCwd: cwd,
          kind: 'factory' as const,
          jobId,
          stage: stepId,
          ...optionalFeature(featureId),
        },
        ...(model ? { model } : {}),
      };
      // `read` access reverts every edit; `write` may change the whole worktree.
      const globs = req.access === 'write' ? ['**'] : [];
      const firstPiece = async (): Promise<ClaudeRunResult> => {
        if (req.work && sessionId && !req.fresh && !isCold(sessionId, stepId)) {
          try {
            return await deps.runClaude(worktree.path, note + (req.resumePrompt ?? req.prompt), globs, {
              ...base,
              resumeSessionId: sessionId,
            });
          } catch (error) {
            // A timeout is not a failed resume: the session worked and is continued below.
            if (error instanceof RunAbortedError || error instanceof RunTimedOutError || ac.signal.aborted) throw error;
            // Nor is a logoff or shutdown: a fresh run started now is killed too, and its
            // empty session, being the newest, is the one the next boot would resume.
            if (classifyRunFailure(error).kind === 'shutdown') throw error;
            logger.warn({ cwd, unit: ref.unitId, step: stepId, error: (error as Error).message }, 'factory: resume failed, running fresh');
          }
        }
        return deps.runClaude(worktree.path, note + req.prompt, globs, base);
      };
      // A work run killed at the step timeout is continued at once, in its own session
      // while its prompt cache is warm, up to Settings → Factory's timeoutContinuations
      // pieces, each with the whole timeout. Parked instead, its release came hours
      // later and resumed cold (project/factory-context-controls.md, f-14iwci).
      let result: ClaudeRunResult | null = null;
      for (let piece = 0; result === null; piece++) {
        try {
          result = await firstPiece();
        } catch (error) {
          const allowed = req.work ? (deps.timeoutContinuations?.() ?? 0) : 0;
          if (!(error instanceof RunTimedOutError) || ac.signal.aborted || piece >= allowed) throw error;
          // Recorded in agent_runs before the spawn, so a killed run's session is known.
          const cut = deps.lastSessionOf(jobId, [stepId]);
          if (!cut) throw error;
          // Paused: the piece that ended was the running one; the next claim resumes its
          // session (`current` stays set, so it is told the step was cut short).
          if (isFactoryPaused()) {
            sessionId = cut;
            saveState({ sessionId: cut });
            throw new FactoryPausedError();
          }
          logger.info({ cwd, unit: ref.unitId, step: stepId, piece: piece + 1, session: cut }, 'factory: run hit the step timeout; continuing it');
          note = timedOutNote(error.timeoutMs);
          sessionId = cut;
          saveState({ sessionId: cut });
          // The next piece resumes `cut` (never cold: it just ended) with the step's resume prompt.
          req = { ...req, fresh: false };
        }
      }
      if (req.work && result.sessionId) {
        sessionId = result.sessionId;
        saveState({ sessionId });
      }
      // Each entry keeps the run that listed it (intake-store.ts IntakeOrigin).
      lastRunId = result.sessionId;
      discovered.push(...parseDiscovered(result.result).map((w) => (result.sessionId ? { ...w, runId: result.sessionId } : w)));
      return result;
    };

    const commit = async (message: string, featureId?: string) => {
      const full = featureId ? `${message}\n\nFeature: ${featureId}` : message;
      stopIfSupplanted();
      await deps.commit(worktree.path, full);
      const head = await deps.headCommit(worktree.path);
      if (head) saveState({ lastCommit: head });
    };

    for (;;) {
      if (ac.signal.aborted) throw new RunAbortedError();
      if (overBudget()) stop('runaway');
      if (ac.signal.aborted) throw new RunAbortedError();
      // Covers every write from here to the handler: nothing is awaited in between.
      stopIfSupplanted();

      // Paused from the board (pause.ts): the step it was in has finished; give the
      // claim back with the progress kept, and dispatch resumes it from here.
      if (isFactoryPaused()) {
        progress.current = null;
        save();
        releaseAll(cwd, ref.featureIds, claimant, deps.now());
        logger.info({ cwd, unit: ref.unitId }, 'factory: paused; stopping between steps');
        return { kind: 'paused' };
      }

      const next = nextStep(template, progress);
      if (next.kind === 'finished') {
        dropReleaseNote();
        save();
        releaseAll(cwd, ref.featureIds, claimant, deps.now());
        return { kind: 'finished' };
      }
      if (next.kind === 'park') {
        // A loop cap while the project's own checks still fail is a verify failure.
        return park(next.reason, next.step.id, progress.outcomes.verify === 'fail' ? 'verify-failed' : 'loop-cap');
      }

      const step = next.step;
      const handler = stepHandler(step.handler);
      if (!handler) return park(`no handler "${step.handler}" for step ${step.id}`, step.id);
      currentStep = step.id;
      if (step.handler === 'merge') dropReleaseNote();
      for (const id of ref.featureIds) updateItem(cwd, id, { step: step.id }, deps.now());
      progress.current = step.id;
      progress.notes[STEP_AT_NOTE] = new Date(deps.now()).toISOString();
      save();

      // The check this step recorded (self-review, review), for the loop check below.
      const checked: { last: FactoryCheckResult | null } = { last: null };
      const ctx: StepContext = {
        unit: ref,
        features,
        worktree,
        progress,
        step,
        signal: ac.signal,
        deps,
        agent: (req) => agent(step.id, req),
        commit,
        saveProgress: save,
        recordCheck: (check) => {
          stopIfSupplanted();
          checked.last = recordCheckResult(
            cwd,
            ref.unitId,
            {
              step: step.id,
              featureId: unitFeatureOf(ref, progress),
              round: progress.fixRounds,
              ...check,
            },
            deps.now()
          );
        },
      };
      discovered = [];
      lastRunId = null;
      const result = await handler(ctx);
      // Stopped while the step settled (a cancel, a Take over that moved the claim, or a
      // shutdown): a finished step's outcome is kept, so it is not paid for again, but nothing
      // else is acted on. A park or a hand-off now would clobber the cancel or the session's claim.
      // A supplanted run stops here too, keeping nothing: see supplanted().
      const stopIfAborted = () => {
        if (!ac.signal.aborted) return stopIfSupplanted();
        if ('outcome' in result && !result.requeue) {
          recordOutcome(template, progress, step.id, result.outcome);
          if (FIX_HANDLERS.has(step.handler)) progress.fixRounds++;
          progress.current = null;
          save();
        }
        throw new RunAbortedError();
      };
      stopIfAborted();

      // Filed whatever the step ended in: work seen before a park is still worth triaging.
      const own = 'outcome' in result || 'resolved' in result ? (result.discovered ?? []) : [];
      const found = [...discovered, ...own.map((w) => (lastRunId && !w.runId ? { ...w, runId: lastRunId } : w))];
      if (found.length > 0 && deps.fileDiscovered) {
        const from = ref.featureIds.find((id) => !progress.featuresDone.includes(id)) ?? ref.featureIds[ref.featureIds.length - 1];
        await deps.fileDiscovered(cwd, from, found, { unitId: ref.unitId, stage: step.id });
        // Again: filing awaits the size guess, a model run that this signal does not stop.
        stopIfAborted();
      }
      progress.current = null;

      // The loop check: the unit is stuck when the same finding is back after a fix,
      // however few rounds it took, or when one file had findings in several rounds
      // running (Settings → Factory). The template's FIX_LOOP_MAX stays the outer bound.
      // The file goes in the park's `detail`: the card names it.
      const last = checked.last;
      if (last?.verdict === 'changes') {
        const shown = (found: FactoryCheckFinding[]) => found.slice(0, 3).map((f) => `- ${formatFinding(f)}`).join('\n');
        const repeated = 'outcome' in result ? stuckOn(cwd, ref.unitId, last, state.createdAt) : [];
        if (repeated.length > 0) {
          markCheckStuck(last.id);
          const reason = `${step.id}: stuck: the same finding came back after a fix\n${shown(repeated)}`;
          return park(reason, step.id, 'stuck', { detail: repeated[0].file, runId: null });
        }
        const { stuckByFile, stuckByFileRounds } = factoryRunSettings();
        const inFile = stuckByFile ? stuckFile(cwd, ref.unitId, last, state.createdAt, stuckByFileRounds) : null;
        if (inFile) {
          markCheckStuck(last.id);
          // Given back with the park, as the review step does at its cap: three rounds have
          // usually spent the loops, and a release means "more fix rounds", not the cap's park.
          for (const s of template.steps) if (FIX_HANDLERS.has(s.handler)) progress.loops[s.id] = 0;
          const why = `${inFile.file} had findings in ${inFile.rounds} check rounds running`;
          // The reviewer escalated at its own cap in this same round: its verdict (which
          // the drawer's brief reads) stays, with the file as one more reason.
          const reason =
            'park' in result ? result.park.replace(/\n|$/, (end) => `; ${why}${end}`) : `${step.id}: stuck: ${why}\n${shown(inFile.findings)}`;
          return park(reason, step.id, 'stuck', { detail: inFile.file, runId: null });
        }
      }

      if ('outcome' in result) {
        // A small item's real diff, measured once its build is committed: too big or
        // sensitive, and it gets self-review and summary back before verify runs.
        if (step.handler === 'implement') {
          const reason = await checkSmallDiff(progress, () => changedFilesSince(worktree.path, worktree.baseBranch));
          if (reason) logger.info({ cwd, unit: ref.unitId, reason }, 'factory: small item gets the full checks');
        }
        recordOutcome(template, progress, step.id, result.outcome);
        if (FIX_HANDLERS.has(step.handler)) progress.fixRounds++;
        delete progress.notes[SHUTDOWN_NOTE];
        save();
        if (result.requeue) {
          // It waits on something now (an item it depends on): back to the queue,
          // which claims it again once nothing blocks it. The wait is in the park
          // history, closed when it is claimed again.
          openPark(cwd, ref.unitId, { kind: 'blocker', step: step.id, reason: result.requeue }, deps.now());
          releaseAll(cwd, ref.featureIds, claimant, deps.now());
          logger.info({ cwd, unit: ref.unitId, reason: result.requeue }, 'factory: requeued');
          return { kind: 'deferred', reason: result.requeue };
        }
        continue;
      }
      if ('park' in result) return park(result.park, step.id);
      if ('resolved' in result) return await resolve(result.resolved, worktree);

      // Handed to the merge queue: the unit stays open at step `merge`, unclaimed,
      // and dispatch leaves it alone until the queue closes its items. Enqueued
      // first: a sink that throws parks the unit (below) instead of stranding it.
      deps.mergeSink().enqueue(result.handoff);
      save();
      saveState({ handedOffAt: new Date(deps.now()).toISOString() });
      releaseAll(cwd, ref.featureIds, claimant, deps.now());
      deps.notify({ kind: 'handed-off', projectCwd: cwd, unitId: ref.unitId });
      return { kind: 'handed-off' };
    }
  } catch (error) {
    // Asked here for every error below (a pause, a busy lock, a failure): each of them writes.
    // A stopped run only gives its claims back, so it stays stopped.
    if (stopReason === 'lost' || (stopReason !== 'stopped' && supplanted())) return lost();
    if (stopReason === 'stopped') {
      // `current` stays set, so the next claimer knows the step was cut short.
      releaseAll(cwd, ref.featureIds, claimant, deps.now());
      return { kind: 'stopped' };
    }
    if (stopReason === 'runaway') {
      const tokens = deps.tokensUsed(jobId);
      // Not for a unit a newer run holds: park() below leaves that one alone too.
      if (!supplanted()) deps.notify({ kind: 'runaway', projectCwd: cwd, unitId: ref.unitId, tokens });
      return park(`runaway: ${tokens.toLocaleString('en-US')} tokens (guard ${limits.runawayTokens.toLocaleString('en-US')})`, currentStep);
    }
    if (error instanceof FactoryPausedError) {
      save();
      releaseAll(cwd, ref.featureIds, claimant, deps.now());
      logger.info({ cwd, unit: ref.unitId, step: currentStep }, 'factory: paused; stopping inside the step');
      return { kind: 'paused' };
    }
    if (error instanceof ProjectBusyError) {
      // The project lock is try-only and never waited on. Nothing is half-done:
      // the step records what it finished (a built feature) before taking it.
      progress.current = null;
      save();
      releaseAll(cwd, ref.featureIds, claimant, deps.now());
      logger.info({ cwd, unit: ref.unitId, step: currentStep }, 'factory: project busy; stepping aside');
      return { kind: 'deferred', reason: error.message };
    }
    const message = error instanceof Error ? error.message : String(error);
    const failure = classifyRunFailure(error);
    if (failure.kind === 'shutdown') {
      // Killed by a logoff or shutdown, not by its own fault (review B4): back to the
      // queue, `current` kept so the next run knows the step was cut short.
      const kills = Number(progress.notes[SHUTDOWN_NOTE] ?? 0) + 1;
      if (kills <= SHUTDOWN_REQUEUES) {
        progress.notes[SHUTDOWN_NOTE] = String(kills);
        save();
        releaseAll(cwd, ref.featureIds, claimant, deps.now());
        logger.info({ cwd, unit: ref.unitId, step: currentStep, detail: failure.detail, kills }, 'factory: step killed by a logoff or shutdown; requeued');
        return { kind: 'deferred', reason: `${currentStep ?? 'setup'} ${failure.detail}` };
      }
      delete progress.notes[SHUTDOWN_NOTE];
    }
    logger.warn({ cwd, unit: ref.unitId, step: currentStep, error: message, failure: failure.kind }, 'factory: step failed');
    // A launch that kept dying at logoff never started; any other shutdown kill was a kill.
    const kind: FactoryParkKind =
      failure.kind === 'shutdown' ? ((failure.code ?? 0) >>> 0 === 0xc0000142 ? 'failed-launch' : 'killed') : failure.kind;
    const agentFailed = kind !== 'step-failed';
    return park(`${currentStep ?? 'setup'} failed: ${message}`, currentStep, kind, {
      detail: failure.detail,
      runId: agentFailed ? lastRunIdOf(jobId, currentStep) : null,
    });
  } finally {
    clearInterval(beat);
    liveProgress.delete(unit.owner);
    await settleHandedTicks();
  }
}

function releaseAll(cwd: string, featureIds: string[], claimant: Claimant, now: number): void {
  for (const id of featureIds) releaseClaim(cwd, id, claimant, now);
}
