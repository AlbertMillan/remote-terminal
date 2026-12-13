import { randomUUID } from 'crypto';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';
import { blockedOutside, claimItem, getItem, listItems, orderByBlocks, readyItems, reclaimExpiredLeases, releaseClaim, updateItem } from './store.js';
import { CLOSED_STATUSES, type FactoryItem } from './types.js';
import { defaultEngineDeps, unitJobId, type EngineDeps } from './deps.js';
import { factoryLimits, planCapReason, type FactoryLimits } from './limits.js';
import { getRunState, handedOffUnits, saveRunState, unitIdOf, unitKey } from './run-state.js';
import { strongestModel } from './lanes.js';
import { runUnit, seatHolderOf, type RunEnd, type UnitSeat } from './runner.js';
import { factorySeatSettings } from './seats.js';
import { onSeatFreed, seatState, type SeatState } from '../agent/claude-run.js';
import { isTrackReviewWorkflow, isTrackWorkflow, recordOutcome, templateFor } from './templates.js';
import { lanesLeft } from './track-work.js';
import { closePark, type ParkEnd, type ParkEndedBy } from './parks.js';
import { factoryEvents } from './events.js';
import { factoryPausedSince, runningMergeCount, typicalStepMs } from './pause.js';
import { STEP_AT_NOTE } from './live-status.js';
import type { FactoryPauseState } from '../../shared/protocol.js';

const logger = createLogger('factory-dispatch');

/**
 * Claims ready work and starts runs, under Seats (seats.ts) and the limits in
 * limits.ts (Settings → Factory, read again on every pass so a change applies
 * without a restart): a pause while too many units wait for the user (review
 * capacity), and no NEW units once the project's plan usage is past its cap —
 * running units always finish.
 *
 * A unit is a loose item, a whole track whose open items are claimed together
 * under one owner and worked by one agent, or one lane of a track (its items
 * sharing `lane`), claimed the same way. A unit holds a seat only while its
 * agent runs (claude-run.ts `runSeated`): verify, merge and the time between
 * steps hold none. So a new unit is claimed while a seat is free and no claimed
 * unit is waiting for one: what counts is the agents running, the agents waiting
 * and the claimed units that have not asked for a seat yet (still preparing
 * their worktree). Seats is global; there is no per-project share.
 */

export interface DispatchStatus {
  /** Why nothing new starts at all, or null. */
  paused: string | null;
  /** Projects held back by plan usage, with why. */
  capped: Record<string, string>;
  running: number;
  /** Paused from the board (pause.ts): what still runs; null while running. */
  pause?: FactoryPauseState | null;
}

interface Active {
  projectKey: string;
  ac: AbortController;
  done: Promise<RunEnd>;
  seat: UnitSeat;
}

/** Where the dispatcher reads Seats and the seats in use (claude-run.ts); fixed in tests. */
export interface SeatSource {
  total(): number;
  state(): Pick<SeatState, 'holders' | 'waiting'>;
  /** Subscribe to a seat coming free; returns the unsubscribe. */
  onFreed(listener: () => void): () => void;
}

export const defaultSeatSource: SeatSource = {
  total: () => factorySeatSettings().total,
  state: () => seatState(),
  onFreed: onSeatFreed,
};

const TICK_MS = 15_000;
/** How long a unit that stepped aside (busy project lock) waits before it is claimed again. */
export const DEFER_MS = 60_000;

/**
 * This process. Every run claim's owner carries it (`run:<boot>:<uuid>`), so a
 * restarted server can tell its own claims from a dead process's.
 */
const BOOT_ID = randomUUID();
const OWNER_PREFIX = `run:${BOOT_ID}:`;

const groupKey = (item: FactoryItem) => unitKey(item.projectCwd, unitIdOf(item));

export class Dispatcher {
  private readonly active = new Map<string, Active>();
  /** Units that stepped aside, and the time before which they are not claimed again. */
  private readonly notBefore = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private ticking: Promise<string[]> | null = null;
  private last: DispatchStatus = { paused: null, capped: {}, running: 0 };

  /** The limits of the pass in flight (or the last one): read once per pass, so one pass never mixes two. */
  private limits: FactoryLimits;
  private readonly readLimits: () => FactoryLimits;

  /**
   * `limits`: fixed values (tests), or where to read them; Settings → Factory's by default.
   * Re-read at the start of every pass and every Start now. Lowering one never stops a
   * running unit: it only holds back the next claim.
   */
  constructor(
    private readonly deps: EngineDeps = defaultEngineDeps(),
    limits: FactoryLimits | (() => FactoryLimits) = () => factoryLimits(),
    private readonly seats: SeatSource = defaultSeatSource
  ) {
    this.readLimits = typeof limits === 'function' ? limits : () => limits;
    this.limits = this.readLimits();
  }

  status(): DispatchStatus {
    return { ...this.last, capped: { ...this.last.capped }, running: this.active.size, pause: this.pauseState() };
  }

  /**
   * The board's pause bar: what still runs (units finishing their step here, merge
   * entries running), when they should be done, and whether nothing runs. A unit's
   * estimate is its step's typical run time (pause.ts) less what it has run so far;
   * steps with no history leave `finishBy` unknown rather than guessed.
   */
  pauseState(): FactoryPauseState | null {
    const since = factoryPausedSince();
    if (!since) return null;
    const now = this.deps.now();
    let last: number | null = null;
    const claimed = this.active.size > 0 ? listItems({ status: ['in_progress'] }) : [];
    for (const key of this.active.keys()) {
      const item = claimed.find((i) => groupKey(i) === key);
      const unitId = item ? unitIdOf(item) : null;
      const progress = item && unitId ? getRunState(item.projectCwd, unitId)?.progress : undefined;
      const step = progress?.current;
      const typical = step ? typicalStepMs(step) : null;
      if (!step || typical === null) continue;
      const startedAt = Date.parse(progress?.notes[STEP_AT_NOTE] ?? '');
      const left = Math.max(60_000, typical - (Number.isFinite(startedAt) ? now - startedAt : 0));
      last = Math.max(last ?? 0, now + left);
    }
    const running = this.active.size + runningMergeCount();
    return { since, running, finishBy: running > 0 && last !== null ? new Date(last).toISOString() : null, safe: running === 0 };
  }

  start(intervalMs = TICK_MS): void {
    if (this.timer) return;
    this.recoverOrphans();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    // A seat freed by a unit still claimed (now verifying) is filled at once too.
    this.unsubscribe = this.seats.onFreed(() => {
      if (this.timer) void this.tick();
    });
    void this.tick();
  }

  /**
   * Give back every run claim held by an earlier server process. The server is
   * the only writer, so a claim from another boot belongs to a run that died
   * with it: waiting out its lease would stall the unit's resume for up to
   * LEASE_EXPIRY_MS for nothing (it holds no seat: seats are live runs). Called once, at start.
   * Returns the feature ids released.
   */
  recoverOrphans(): string[] {
    const now = this.deps.now();
    const released: string[] = [];
    for (const item of listItems({ status: ['in_progress'] })) {
      const owner = item.claimOwner;
      if (item.claimKind !== 'run' || !owner || owner.startsWith(OWNER_PREFIX)) continue;
      if (releaseClaim(item.projectCwd, item.featureId, { owner, kind: 'run' }, now)) released.push(item.featureId);
    }
    if (released.length > 0) logger.info({ items: released }, 'factory: released claims left by a previous server');
    return released;
  }

  /** Stop dispatching and stop every run; each gives its claim back, to resume on the next start. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.ticking;
    for (const a of this.active.values()) a.ac.abort();
    await this.idle();
  }

  /**
   * Stop one unit's run (a Take over) and settle once it has unwound. The
   * caller moves the claim first (store.ts claimForSession), so the run's
   * owner-checked release touches nothing and the seat's refill cannot claim
   * the unit back. Its partial work stays in the worktree; nothing is reset.
   * False when no run of this unit is active here.
   */
  async stopUnit(key: string): Promise<boolean> {
    const run = this.active.get(key);
    if (!run) return false;
    run.ac.abort();
    await run.done;
    return true;
  }

  /** A run of this unit is still going, or unwinding after a stop. */
  isRunning(key: string): boolean {
    return this.active.has(key);
  }

  /** Settles once every run started so far has ended. */
  async idle(): Promise<void> {
    await Promise.all([...this.active.values()].map((a) => a.done));
  }

  /** One dispatch pass. Overlapping calls share the pass in flight. Returns the unit keys started. */
  tick(): Promise<string[]> {
    if (!this.ticking) {
      this.ticking = Promise.resolve()
        .then(() => this.dispatch())
        .catch((error) => {
          logger.warn({ error }, 'factory: dispatch failed');
          return [];
        })
        .finally(() => {
          this.ticking = null;
        });
    }
    return this.ticking;
  }

  private dispatch(): string[] {
    this.limits = this.readLimits();
    const now = this.deps.now();
    const reclaimed = reclaimExpiredLeases(now);
    if (reclaimed.length > 0) {
      logger.info({ items: reclaimed.map((i) => i.featureId) }, 'factory: reclaimed expired leases');
    }

    const capped: Record<string, string> = {};
    // Paused from the board (pause.ts): nothing new starts; running units finish their step.
    if (factoryPausedSince()) {
      this.last = { paused: 'paused from the board', capped, running: this.active.size };
      return [];
    }
    const parked = new Set(listItems({ status: ['parked'] }).map(groupKey));
    if (parked.size >= this.limits.pauseWhenParked) {
      this.last = { paused: `${parked.size} waiting for you`, capped, running: this.active.size };
      return [];
    }

    // A unit a terminal session holds is never started: not even an open sibling of
    // its track, which would put a second agent in the session's worktree.
    const sessionHeld = new Set<string>();
    for (const item of listItems({ status: ['in_progress'] })) {
      if (item.claimKind === 'session') sessionHeld.add(groupKey(item));
    }
    const seatsTotal = this.seats.total();
    let wanting = this.seatsWanted();

    const handedOff = handedOffUnits();
    const started: string[] = [];
    const capOf = new Map<string, string | null>();

    const waitsForLanes = new Map<string, boolean>();
    for (const item of readyItems()) {
      if (wanting >= seatsTotal) break;
      const key = groupKey(item);
      if (handedOff.has(key) || this.active.has(key) || sessionHeld.has(key)) continue;
      // A laned track's review starts once its last lane has merged into the track.
      if (isTrackReviewWorkflow(item.workflow)) {
        if (!waitsForLanes.has(key)) waitsForLanes.set(key, lanesLeft(item.projectCwd, item.trackName).length > 0);
        if (waitsForLanes.get(key)) continue;
      }
      if ((this.notBefore.get(key) ?? 0) > now) continue;
      const pk = pathKey(item.projectCwd);
      if (!capOf.has(pk)) capOf.set(pk, planCapReason(this.deps.planUsage(item.projectCwd), this.limits, now));
      const cap = capOf.get(pk);
      if (cap) {
        capped[item.projectCwd] = cap;
        continue;
      }

      const claimed = this.claimUnit(item, `${OWNER_PREFIX}${randomUUID()}`, now);
      if (!claimed) continue;
      this.launch(key, item, claimed.owner, claimed.ids);
      started.push(key);
      wanting++;
    }

    this.last = { paused: null, capped, running: this.active.size };
    return started;
  }

  /**
   * Seats in demand: agents running, agents waiting, and units claimed here that
   * have not asked for a seat yet (they will, once their worktree is ready).
   * A unit between steps (verify, a commit, the hand-off) is in none of them.
   */
  private seatsWanted(): number {
    const { holders, waiting } = this.seats.state();
    const wanting = new Set([...holders, ...waiting]);
    for (const a of this.active.values()) if (!a.seat.requested) wanting.add(a.seat.holder);
    return wanting.size;
  }

  /**
   * Claim the item under one owner, and for a track its lane (all or nothing,
   * claimLane) or, for a whole track, every other of its items that is ready now.
   */
  private claimUnit(lead: FactoryItem, owner: string, now: number): { owner: string; ids: string[] } | null {
    // A track's unit is the siblings that share the lead's lane (a lane), or its items
    // with no lane (a whole track): never another lane's, each lane being its own agent and seat.
    const claimant = { owner, kind: 'run' as const };
    if (isTrackWorkflow(lead.workflow) && lead.lane !== null) return this.claimLane(lead, claimant, now);
    if (!claimItem(lead.projectCwd, lead.featureId, claimant, now).ok) return null;
    const ids = [lead.featureId];
    if (isTrackWorkflow(lead.workflow)) {
      const unitId = unitIdOf(lead);
      for (const sib of readyItems(lead.projectCwd)) {
        if (sib.featureId === lead.featureId || unitIdOf(sib) !== unitId) continue;
        if (claimItem(sib.projectCwd, sib.featureId, claimant, now).ok) ids.push(sib.featureId);
      }
    }
    return { owner, ids };
  }

  /**
   * A lane, all of it or nothing, in its order (its `blocks` edges, send.ts). Only once
   * every open feature of it can be claimed, waiting on nothing but each other, and led
   * by its first: a lane claimed in part would merge and hand off with the rest left
   * in it, and dispatch never claims a handed-off unit again, so they'd never run.
   */
  private claimLane(lead: FactoryItem, claimant: { owner: string; kind: 'run' }, now: number): { owner: string; ids: string[] } | null {
    const unitId = unitIdOf(lead);
    const items = listItems({ projectCwd: lead.projectCwd }).filter(
      (i) => isTrackWorkflow(i.workflow) && unitIdOf(i) === unitId && !CLOSED_STATUSES.includes(i.status)
    );
    if (items.some((i) => i.status !== 'open' || i.claimOwner !== null)) return null;
    const ids = orderByBlocks(lead.projectCwd, items.map((i) => i.featureId));
    if (ids[0] !== lead.featureId || blockedOutside(lead.projectCwd, ids).length > 0) return null;
    const claimed: string[] = [];
    for (const id of ids) {
      if (!claimItem(lead.projectCwd, id, claimant, now, ids).ok) {
        // Lost a race for one of them: give the rest back, the next pass tries again.
        for (const c of claimed) releaseClaim(lead.projectCwd, c, claimant, now);
        return null;
      }
      claimed.push(id);
    }
    return { owner: claimant.owner, ids };
  }

  private launch(key: string, lead: FactoryItem, owner: string, featureIds: string[]): void {
    const isTrack = isTrackWorkflow(lead.workflow);
    // A track or lane runs on the strongest model any of its features asked for.
    const modelTier = isTrack
      ? strongestModel(featureIds.map((id) => getItem(lead.projectCwd, id)?.modelTier))
      : lead.modelTier;
    const ac = new AbortController();
    const seat: UnitSeat = { holder: seatHolderOf(lead.projectCwd, unitIdOf(lead)), requested: false };
    const done = runUnit(
      {
        ref: {
          projectCwd: lead.projectCwd,
          unitId: unitIdOf(lead),
          trackName: lead.trackName,
          isTrack,
          lane: lead.lane,
          featureIds,
        },
        workflow: lead.workflow,
        owner,
        modelTier,
      },
      this.deps,
      { signal: ac.signal, limits: this.limits, seat }
    )
      .catch((error): RunEnd => {
        logger.error({ error, unit: key }, 'factory: run crashed');
        return { kind: 'lost' };
      })
      .then((end) => {
        // Without the cool-down the finally below would claim it straight back
        // into the same busy lock, again and again.
        if (end.kind === 'deferred') this.notBefore.set(key, this.deps.now() + DEFER_MS);
        else this.notBefore.delete(key);
        return end;
      })
      .finally(() => {
        this.active.delete(key);
        // Paused: the board's bar counts the units still running, and this one just
        // stopped after its own writes were pushed; push again so it can say "safe".
        if (factoryPausedSince()) factoryEvents.emitChange();
        // A seat came free: fill it now rather than at the next interval.
        if (this.timer) void this.tick();
      });
    this.active.set(key, { projectKey: pathKey(lead.projectCwd), ac, done, seat });
  }
}

// ---------------------------------------------------------------------------
// The user's side of a parked unit.

export class FactoryEngineError extends Error {}

/**
 * Put a parked unit back in the queue. With `outcome`, record it as the
 * parked step's outcome first (the review stub's `approved`); a unit parked
 * at a loop cap gets that loop's runs back; one parked by the runaway guard
 * gets a fresh token allowance from what it has spent so far.
 */
export function releaseParked(
  projectCwd: string,
  featureId: string,
  opts: { outcome?: string; by?: ParkEndedBy } = {},
  deps: Pick<EngineDeps, 'tokensUsed' | 'now'> = defaultEngineDeps()
): void {
  const item = getItem(projectCwd, featureId);
  if (!item || item.status !== 'parked') throw new FactoryEngineError(`${featureId} is not parked`);
  const isTrack = isTrackWorkflow(item.workflow);
  clearParkedProgress(item, opts, deps);
  const unitId = unitIdOf(item);
  const members = isTrack ? listItems({ projectCwd, status: ['parked'] }).filter((i) => unitIdOf(i) === unitId) : [item];
  for (const m of members) updateItem(projectCwd, m.featureId, { status: 'open' }, deps.now());
}

/**
 * A parked unit's progress made runnable again (releaseParked, and a Take over
 * of a parked unit): the outcome recorded against the parked step when given,
 * a loop cap's runs given back, a runaway's token allowance renewed.
 */
export function clearParkedProgress(
  item: FactoryItem,
  opts: { outcome?: string; endedBy?: ParkEnd; by?: ParkEndedBy },
  deps: Pick<EngineDeps, 'tokensUsed' | 'now'>
): void {
  const { projectCwd } = item;
  const unitId = unitIdOf(item);
  // The park history keeps it: ended now, by a release or a Take over, and by whom (parks.ts).
  closePark(projectCwd, unitId, opts.endedBy ?? 'released', deps.now(), opts.by);
  const state = getRunState(projectCwd, unitId);
  const template = templateFor(item.workflow);
  if (!state || !template) return;
  const { progress } = state;
  const step = template.steps.find((s) => s.id === progress.parked);
  if (step && opts.outcome) recordOutcome(template, progress, step.id, opts.outcome);
  else if (step?.loop && (progress.loops[step.id] ?? 0) >= step.loop.max) progress.loops[step.id] = 0;
  if (state.parkReason?.startsWith('runaway')) progress.tokenBase = deps.tokensUsed(unitJobId(projectCwd, unitId));
  progress.parked = null;
  saveRunState(projectCwd, unitId, { progress, parkReason: null }, deps.now());
}

// ---------------------------------------------------------------------------
// The server's one dispatcher, started at boot by factory-boot.ts.

let dispatcher: Dispatcher | null = null;

export function startFactory(deps?: EngineDeps, limits?: FactoryLimits | (() => FactoryLimits), seats?: SeatSource): Dispatcher {
  if (!dispatcher) {
    dispatcher = new Dispatcher(deps, limits, seats);
    dispatcher.start();
  }
  return dispatcher;
}

export async function stopFactory(): Promise<void> {
  const d = dispatcher;
  dispatcher = null;
  await d?.stop();
}

export function getDispatcher(): Dispatcher | null {
  return dispatcher;
}
