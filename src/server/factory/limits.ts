import { getConfig } from '../config.js';
import type { PlanUsageSnapshot, WindowReading } from '../usage/plan-limits.js';

/**
 * The factory's dispatch limits (project/code-factory.md, the defaults table).
 * Parallelism is capped by Seats (seats.ts), review capacity and plan usage, not CPU. Every one
 * is a global setting (Settings → Factory, config `factory.limits`), with no
 * per-project values; the constants below are the defaults. The dispatcher
 * reads them on every pass, so a change applies without a restart, and
 * lowering one never stops a unit already running.
 */
export interface FactoryLimits {
  // How many agents run at once is Seats (factory/seats.ts, config `factory.seats`),
  // held only while an agent runs; the old `seats`/`seatsPerProject` keys migrate there.
  /** Stop dispatching while this many units wait for the user. */
  pauseWhenParked: number;
  /** No new units once the 5-hour window reaches this percentage. */
  fiveHourCapPct: number;
  /** No new units once the weekly window reaches this percentage. */
  weeklyCapPct: number;
  /**
   * Park a unit once its runs have processed this many tokens (input, output,
   * cache writes and cache reads together, from the usage ledger).
   */
  runawayTokens: number;
  /**
   * Kill one step's `claude -p` run (and the merge resolver's) after this many
   * minutes; 0 means no time limit, leaving `runawayTokens` as the brake.
   * Deliberately NOT projectLog.timeoutMs (180 s, the session-log budget):
   * borrowed, it killed steps with finished work in hand. Read when each run
   * starts, so a change applies to the next run, never one already running.
   */
  stepTimeoutMinutes: number;
  /**
   * Kill each declared verify command the merge queue runs before a merge
   * (QA.md's and PROJECT.md's `verify:`) after this many minutes; 0 means no
   * time limit. A timed-out command fails the merge, so a suite slower than
   * this never merges.
   */
  mergeVerifyTimeoutMinutes: number;
  /**
   * Size each verify command's timeout from its last passing run before a merge,
   * times this (project/factory-verify-retries.md); `mergeVerifyTimeoutMinutes`
   * stays the timeout of a command that has never passed. 0 is Fixed: always
   * `mergeVerifyTimeoutMinutes`.
   */
  mergeVerifyTimeoutMultiplier: number;
  /**
   * 1: when a verify command fails only on test files outside the merge's
   * changed files, re-run just those once, and a pass is a pass (merge-queue.ts).
   * 0: every failure parks.
   */
  mergeVerifyRetryOutsideDiff: number;
  /** Kill the intake run that turns a request into features after this many minutes. */
  intakeTimeoutMinutes: number;
  /**
   * A step that would resume the unit's session starts a fresh one (with its full
   * prompt and handoff) once that session's last run ended this many minutes ago:
   * its prompt cache has expired, so the resume re-reads the whole conversation
   * at full price. 0 never starts fresh for age.
   */
  coldResumeAfterMinutes: number;
}

export const DEFAULT_FACTORY_LIMITS: FactoryLimits = {
  pauseWhenParked: 3,
  fiveHourCapPct: 80,
  weeklyCapPct: 90,
  runawayTokens: 3_000_000,
  stepTimeoutMinutes: 60,
  mergeVerifyTimeoutMinutes: 5,
  mergeVerifyTimeoutMultiplier: 2,
  mergeVerifyRetryOutsideDiff: 1,
  intakeTimeoutMinutes: 2,
  coldResumeAfterMinutes: 55,
};

/** The range each limit may be set to: what Settings → Factory refuses outside of. */
export const LIMIT_RANGES: Record<keyof FactoryLimits, { min: number; max: number }> = {
  pauseWhenParked: { min: 1, max: 50 },
  fiveHourCapPct: { min: 1, max: 100 },
  weeklyCapPct: { min: 1, max: 100 },
  runawayTokens: { min: 100_000, max: 1_000_000_000 },
  stepTimeoutMinutes: { min: 0, max: 1440 },
  mergeVerifyTimeoutMinutes: { min: 0, max: 1440 },
  mergeVerifyTimeoutMultiplier: { min: 0, max: 10 },
  mergeVerifyRetryOutsideDiff: { min: 0, max: 1 },
  // No 0: a run with no limit that never answers holds the request open for good.
  intakeTimeoutMinutes: { min: 1, max: 60 },
  coldResumeAfterMinutes: { min: 0, max: 1440 },
};

export const LIMIT_KEYS = Object.keys(DEFAULT_FACTORY_LIMITS) as (keyof FactoryLimits)[];

const inRange = (key: keyof FactoryLimits, v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= LIMIT_RANGES[key].min && v <= LIMIT_RANGES[key].max;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The limits in force: config.json's `factory.limits`, each missing or unusable
 * value (a hand-edited typo) replaced by its default rather than failing dispatch.
 */
export function factoryLimits(raw: unknown = getConfig().factory?.limits): FactoryLimits {
  const r = isObject(raw) ? raw : {};
  const out = { ...DEFAULT_FACTORY_LIMITS };
  for (const key of LIMIT_KEYS) if (inRange(key, r[key])) out[key] = r[key];
  return out;
}

/** The step timeout in force, in ms for `runClaude`'s `timeoutMs`; 0 means no time limit. */
export function factoryStepTimeoutMs(limits: FactoryLimits = factoryLimits()): number {
  return limits.stepTimeoutMinutes * 60_000;
}

/** The merge queue's verify-command timeout in force, in ms; 0 means no time limit. */
export function factoryMergeVerifyTimeoutMs(limits: FactoryLimits = factoryLimits()): number {
  return limits.mergeVerifyTimeoutMinutes * 60_000;
}

/**
 * The cold-resume threshold in force, in ms; 0 means a resume is never refused for
 * age. Read on every resume (runner.ts), so a Settings change reaches a unit that is
 * already running, as the step timeout does.
 */
export function factoryColdResumeMs(limits: FactoryLimits = factoryLimits()): number {
  return limits.coldResumeAfterMinutes * 60_000;
}

/** The intake run's timeout in force, in ms (never 0). */
export function factoryIntakeTimeoutMs(limits: FactoryLimits = factoryLimits()): number {
  return limits.intakeTimeoutMinutes * 60_000;
}

/** A checked partial patch of the limits, or why it is refused. Every key is checked before any is kept. */
export function checkLimitsPatch(body: unknown): { patch: Partial<FactoryLimits> } | { error: string } {
  if (!isObject(body)) return { error: 'limits must be an object' };
  const patch: Partial<FactoryLimits> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!(LIMIT_KEYS as string[]).includes(key)) return { error: `Unknown limit ${key}` };
    const k = key as keyof FactoryLimits;
    if (!inRange(k, value)) {
      const { min, max } = LIMIT_RANGES[k];
      return { error: `${key} must be a whole number from ${min} to ${max}` };
    }
    patch[k] = value;
  }
  return { patch };
}

/** A window's reading that still applies: one whose reset has passed says nothing about now. */
function live(w: WindowReading | null, now: number): WindowReading | null {
  return w && w.resetsAt * 1000 > now ? w : null;
}

/**
 * Why the plan's usage stops new work, or null when it does not. No reading at
 * all (no status line set up yet) does not block: the cap is a brake on known
 * spend, and refusing everything until the chip is configured would make the
 * factory unusable on a fresh install.
 */
export function planCapReason(snapshot: PlanUsageSnapshot | null, limits: FactoryLimits, now = Date.now()): string | null {
  const five = live(snapshot?.fiveHour ?? null, now);
  if (five && five.usedPercentage >= limits.fiveHourCapPct) {
    return `5-hour usage at ${Math.round(five.usedPercentage)}% (cap ${limits.fiveHourCapPct}%)`;
  }
  const week = live(snapshot?.sevenDay ?? null, now);
  if (week && week.usedPercentage >= limits.weeklyCapPct) {
    return `weekly usage at ${Math.round(week.usedPercentage)}% (cap ${limits.weeklyCapPct}%)`;
  }
  return null;
}
