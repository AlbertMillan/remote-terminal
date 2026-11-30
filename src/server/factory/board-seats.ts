import { pathKey } from '../utils/paths.js';
import { projectAccount } from '../accounts.js';
import { getSnapshot, type PlanUsageSnapshot } from '../usage/plan-limits.js';
import { seatState, type SeatState } from '../agent/claude-run.js';
import type { FactoryLimitInfo, FactoryRunState, FactorySeats, FactoryUnitSummary } from '../../shared/protocol.js';
import type { DispatchStatus } from './dispatcher.js';
import type { FactoryLimits } from './limits.js';
import { listItems, readyItems } from './store.js';
import { handedOffUnits, unitIdOf, unitKey } from './run-state.js';
import { isTrackReviewWorkflow } from './templates.js';
import { lanesLeft } from './track-work.js';
import { SEATS_SETTING_PATH } from './seats.js';

/**
 * The board's view of Seats (project/factory-seats.md): who holds a seat, who
 * waits for one, each unit's run state and place in line, and the limits that
 * hold work back now. Unit ids here are the board's unit `key`
 * (`<pathKey>|<unitId>`), which is also the seat holder runner.ts names.
 */

export const boardKey = (projectCwd: string, unitId: string) => `${pathKey(projectCwd)}|${unitId}`;

/**
 * The units dispatch would claim next, in its order (dispatcher.ts): ready items
 * by priority and age, one entry per unit, leaving out a unit handed to the
 * merge queue, one a terminal session holds, and a track review whose lanes
 * have not all merged.
 */
export function dispatchQueue(): string[] {
  const handedOff = handedOffUnits();
  const sessionHeld = new Set(
    listItems({ status: ['in_progress'] })
      .filter((i) => i.claimKind === 'session')
      .map((i) => unitKey(i.projectCwd, unitIdOf(i)))
  );
  const seen = new Set<string>();
  const out: string[] = [];
  const lanesWait = new Map<string, boolean>();
  for (const item of readyItems()) {
    const unitId = unitIdOf(item);
    const key = unitKey(item.projectCwd, unitId);
    if (seen.has(key)) continue;
    seen.add(key);
    if (handedOff.has(key) || sessionHeld.has(key)) continue;
    if (isTrackReviewWorkflow(item.workflow)) {
      if (!lanesWait.has(key)) lanesWait.set(key, lanesLeft(item.projectCwd, item.trackName).length > 0);
      if (lanesWait.get(key)) continue;
    }
    out.push(boardKey(item.projectCwd, unitId));
  }
  return out;
}

export interface SeatBoard {
  seats: FactorySeats;
  /** Unit key → its 1-based place in line: seat waiters first, then the dispatch queue. */
  queuePos: Map<string, number>;
  holders: Set<string>;
  /** Unclaimed ready units, in dispatch order. */
  ready: string[];
}

export function seatBoard(state: SeatState = seatState(), ready: string[] = dispatchQueue()): SeatBoard {
  const queuePos = new Map<string, number>();
  for (const key of [...state.waiting, ...ready]) if (!queuePos.has(key)) queuePos.set(key, queuePos.size + 1);
  return {
    seats: { used: state.used, total: state.total, waiting: [...state.waiting], holders: [...state.holders] },
    queuePos,
    holders: new Set(state.holders),
    ready,
  };
}

/** A unit's run state; see FactoryRunState. */
export function runStateOf(unit: Pick<FactoryUnitSummary, 'key' | 'status' | 'needsYou'>, board: SeatBoard): { runState: FactoryRunState | null; queuePos: number | null } {
  if (unit.status === 'done') return { runState: null, queuePos: null };
  if (unit.needsYou) return { runState: 'yourCall', queuePos: null };
  if (board.holders.has(unit.key)) return { runState: 'working', queuePos: null };
  const pos = board.queuePos.get(unit.key);
  if (pos !== undefined) return { runState: 'queued', queuePos: pos };
  return { runState: 'between', queuePos: null };
}

export interface LimitInputs {
  board: SeatBoard;
  limits: FactoryLimits;
  dispatch: DispatchStatus | null;
  /** Units parked now (pauseWhenParked counts units, not items). */
  parkedUnits: number;
  /** The projects whose plan usage to read (those with live units). */
  projects: string[];
  planUsage?: (projectCwd: string) => PlanUsageSnapshot | null;
}

const defaultPlanUsage = (projectCwd: string) => getSnapshot(projectAccount(projectCwd));

/** The highest live reading of one window across these projects, or null when none is known. */
function highest(projects: string[], read: (cwd: string) => PlanUsageSnapshot | null, window: 'fiveHour' | 'sevenDay', now: number): number | null {
  let top: number | null = null;
  for (const cwd of projects) {
    const w = read(cwd)?.[window];
    if (!w || w.resetsAt * 1000 <= now) continue;
    top = Math.max(top ?? 0, Math.round(w.usedPercentage));
  }
  return top;
}

/** The limits that can hold factory work back, with who each holds back now. */
export function limitInfos(input: LimitInputs, now = Date.now()): FactoryLimitInfo[] {
  const { board, limits, dispatch } = input;
  const read = input.planUsage ?? defaultPlanUsage;
  const { seats } = board;
  const full = seats.used + seats.waiting.length >= seats.total;
  const seatWaiters = [...seats.waiting, ...(full ? board.ready : [])];
  const paused = !!dispatch?.paused;
  const capped = Object.entries(dispatch?.capped ?? {});
  const cappedBy = (prefix: string) => {
    const projects = new Set(capped.filter(([, why]) => why.startsWith(prefix)).map(([cwd]) => pathKey(cwd)));
    return board.ready.filter((key) => projects.has(key.slice(0, key.indexOf('|'))));
  };
  const fiveHour = cappedBy('5-hour');
  const weekly = cappedBy('weekly');
  return [
    {
      key: 'seats',
      label: 'Seats',
      value: seats.total,
      used: seats.used,
      settingPath: SEATS_SETTING_PATH,
      limiting: seatWaiters.length > 0,
      waiters: seatWaiters,
    },
    {
      key: 'pauseWhenParked',
      label: 'Pause while this many wait for you',
      value: limits.pauseWhenParked,
      used: input.parkedUnits,
      settingPath: 'factory.limits.pauseWhenParked',
      limiting: paused,
      waiters: paused ? [...board.ready] : [],
    },
    {
      key: 'fiveHourCapPct',
      label: '5-hour usage cap',
      value: limits.fiveHourCapPct,
      used: highest(input.projects, read, 'fiveHour', now),
      settingPath: 'factory.limits.fiveHourCapPct',
      limiting: fiveHour.length > 0,
      waiters: fiveHour,
    },
    {
      key: 'weeklyCapPct',
      label: 'Weekly usage cap',
      value: limits.weeklyCapPct,
      used: highest(input.projects, read, 'sevenDay', now),
      settingPath: 'factory.limits.weeklyCapPct',
      limiting: weekly.length > 0,
      waiters: weekly,
    },
  ];
}
