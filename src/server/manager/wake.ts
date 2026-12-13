import { createLogger } from '../utils/logger.js';
import { activityReports, managerActivity, lastKeystroke, setManagerActivity, type ManagerActivityState } from './activity.js';
import type { ManagerEvent } from './events.js';

const logger = createLogger('manager-wake');

/**
 * The wake-up (project/factory-manager.md, feature 3): one line typed into the manager's
 * terminal when events are waiting, batched, and only when
 *   - it is on, running and not paused;
 *   - its Claude is idle (activity.ts), and has been for IDLE_SETTLE_MS, so the line never
 *     lands between a `SessionStart` and the prompt that follows it;
 *   - nobody typed into it for KEYSTROKE_QUIET_MS, so it never types over the user;
 *   - there is an event it was not already woken for. One it read and left (waiting on
 *     something) never wakes it again, or it would loop; after a (re)launch every unhandled
 *     event counts as new once, so work queued while it was off is never left waiting.
 * A wait for the user's typing re-checks when the quiet period ends; a busy manager is
 * re-checked when it goes idle (the activity listener pokes).
 */

export const KEYSTROKE_QUIET_MS = 30_000;
export const IDLE_SETTLE_MS = 2_000;
/** Between the text and its Enter: one write is a paste to Claude's input, not a submit. */
export const ENTER_DELAY_MS = 200;
/**
 * A line typed in that no hook answers within this (it landed in a dialog, or never submitted)
 * gives up its forced busy, back to idle, so the next new event can try again. Never a retry
 * of the same events: they stay counted as woken, or a line that can't submit would loop.
 */
export const SUBMIT_TIMEOUT_MS = 30_000;

export interface WakeDeps {
  /** The manager's session id when it is on, running, not paused and its Claude live; else null. */
  awakeManager(): string | null;
  unhandled(): ManagerEvent[];
  write(sessionId: string, data: string): void;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

/** The line typed in: a count and the command that lists them. */
export function wakeLine(count: number): string {
  return `${count} factory event${count === 1 ? '' : 's'}: node "$CLAUDE_REMOTE_CLI" factory events`;
}

export class ManagerWaker {
  /** The newest event it was woken for. */
  private wokenUpTo = 0;
  private timer: unknown = null;

  constructor(private readonly deps: WakeDeps) {}

  /**
   * Its Claude was (re)launched: the events waiting, queued while it was off or the server
   * was down, wake it once when it first goes idle. One line for all of them, then only new
   * events again.
   */
  relaunched(): void {
    this.wokenUpTo = 0;
  }

  /**
   * Its activity changed (activity.ts' listener). Unknown → idle is a Claude starting in its
   * terminal (SessionStart after an exit or a launch): what queued meanwhile wakes it once.
   */
  activityChanged(state: ManagerActivityState, previous: ManagerActivityState): void {
    if (previous === 'unknown' && state === 'idle') this.relaunched();
    this.poke();
  }

  /** Something changed (an event, its activity, its settings): check now. */
  poke(): void {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
    try {
      this.attempt();
    } catch (error) {
      logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'manager wake-up: check failed');
    }
  }

  private later(ms: number): void {
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      this.poke();
    }, ms);
  }

  private attempt(): void {
    const id = this.deps.awakeManager();
    if (!id) return;
    const events = this.deps.unhandled();
    if (!events.some((e) => e.id > this.wokenUpTo)) return;
    const activity = managerActivity();
    if (activity.state !== 'idle') return;
    const now = this.deps.now();
    const typed = lastKeystroke(id);
    const wait = Math.max(activity.since + IDLE_SETTLE_MS - now, typed === null ? 0 : typed + KEYSTROKE_QUIET_MS - now);
    if (wait > 0) {
      this.later(wait);
      return;
    }
    this.wokenUpTo = Math.max(...events.map((e) => e.id));
    // Busy from here: the hook's UserPromptSubmit says so too, a moment later.
    setManagerActivity('busy', now);
    const reported = activityReports();
    this.deps.write(id, wakeLine(events.length));
    this.deps.setTimer(() => this.deps.write(id, '\r'), ENTER_DELAY_MS);
    this.deps.setTimer(() => {
      // No hook since the line (no UserPromptSubmit) and still the very busy this set: drop it.
      const current = managerActivity();
      if (activityReports() !== reported || current.state !== 'busy' || current.since !== now) return;
      logger.warn({ id }, 'manager wake-up: the line was not submitted; back to idle for the next event');
      setManagerActivity('idle', this.deps.now());
    }, SUBMIT_TIMEOUT_MS);
    logger.info({ id, events: events.length }, 'manager wake-up: typed the events line');
  }
}

/**
 * The manager's id while it is on, running, not paused and its Claude live (idle or busy, never
 * unknown: exited, or not started yet): the only time it is woken, and it handles what stops.
 */
export function awakeId(
  row: { id: string } | null,
  settings: { enabled: boolean; paused: boolean },
  isRunning: (id: string) => boolean,
  activity: ManagerActivityState
): string | null {
  return row && settings.enabled && !settings.paused && activity !== 'unknown' && isRunning(row.id) ? row.id : null;
}
