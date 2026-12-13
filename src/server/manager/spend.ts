import { unitJobId } from '../factory/deps.js';
import { parkHistory } from '../factory/parks.js';
import { getItem } from '../factory/store.js';
import { CLOSED_STATUSES } from '../factory/types.js';
import { runMetricsForJob } from '../usage/run-metrics.js';
import { listDecisions, type Decision } from './decisions.js';

/**
 * What the manager's actions cost (project/factory-manager.md, feature 4): the agent runs that
 * follow one of its actions on a unit, from the action until the unit next stops, read from
 * the usage ledger (never the `claude -p` envelope), summed per day. Recorded and shown only:
 * there is no cap.
 */

export interface ManagerSpend {
  /** The local day, YYYY-MM-DD. */
  day: string;
  runs: number;
  tokens: number;
  /** Estimate at API list price; null when no run of them has a priced call yet. */
  costUsd: number | null;
  /** Why the figure is partial or empty, when it is. */
  note: string | null;
}

/** Actions after which the factory runs agents on the unit. */
const RUNS_AFTER = new Set(['release', 'approve', 'changes', 'retry', 'answer', 'accept', 'reopen', 'backlog-send']);

function localDay(ms: number): { day: string; start: number } {
  const d = new Date(ms);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const pad = (n: number) => String(n).padStart(2, '0');
  return { day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, start };
}

/** From the action to the unit's next stop (a park opened after it), or now. */
function windowOf(d: Decision, now: number): { from: number; to: number } {
  const from = Date.parse(d.at);
  const next = parkHistory(d.projectCwd, d.unitId as string)
    .map((p) => Date.parse(p.startedAt))
    .filter((t) => t > from)
    .sort((a, b) => a - b)[0];
  return { from, to: next ?? now };
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far before a range an action may start the runs counted in it: a unit can run for days. */
const LOOK_BACK_MS = 7 * DAY_MS;
/** The widest range one call reads. */
export const MAX_SPEND_DAYS = 92;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A local day `YYYY-MM-DD` as its start and end; null when it is not a real day. */
export function parseDay(day: string): { start: number; end: number } | null {
  const m = DAY_RE.exec(day);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (localDay(d.getTime()).day !== day) return null;
  return { start: d.getTime(), end: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() };
}

/** The local day `days` before the one holding `now`. */
export function dayBefore(now: number, days: number): string {
  const d = new Date(now);
  return localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - days).getTime()).day;
}

interface DayTotals {
  day: string;
  start: number;
  end: number;
  runs: number;
  tokens: number;
  cost: number;
  priced: number;
  unpriced: number;
  unreadable: boolean;
}

/**
 * One row per local day from `fromDay` to `toDay` (inclusive, `YYYY-MM-DD`): the runs that
 * followed a manager action, read from the decisions and the ledger as they stand, so nothing
 * new is stored. A day it did nothing has 0 runs and costs 0; a day whose ledger could not be
 * read, or whose runs had no priced call, says so with a null cost, never a made-up 0.
 */
export function managerSpendDays(fromDay: string, toDay: string, now = Date.now()): ManagerSpend[] {
  const from = parseDay(fromDay);
  const to = parseDay(toDay);
  if (!from || !to || from.start > to.start) return [];
  const days: DayTotals[] = [];
  for (let t = from.start; t <= to.start; ) {
    const { day } = localDay(t);
    const range = parseDay(day) as { start: number; end: number };
    days.push({ day, ...range, runs: 0, tokens: 0, cost: 0, priced: 0, unpriced: 0, unreadable: false });
    t = range.end;
  }
  const rangeEnd = days[days.length - 1].end;
  const since = new Date(from.start - LOOK_BACK_MS).toISOString();
  const acts = listDecisions({ actor: 'manager', kind: 'decided', since, limit: 1000 }).filter(
    (d) => d.unitId && RUNS_AFTER.has(d.action) && Date.parse(d.at) < rangeEnd
  );
  const byUnit = new Map<string, Decision[]>();
  for (const d of acts) {
    const key = `${d.projectCwd}\u0000${d.unitId}`;
    byUnit.set(key, [...(byUnit.get(key) ?? []), d]);
  }
  const dayOf = (at: number) => days.find((d) => at >= d.start && at < d.end);
  for (const decisions of byUnit.values()) {
    const { projectCwd, unitId } = decisions[0];
    const windows = decisions.map((d) => windowOf(d, now));
    const metrics = runMetricsForJob(unitJobId(projectCwd, unitId as string), now);
    if (!metrics) {
      for (const d of days) if (windows.some((w) => w.from < d.end && w.to >= d.start)) d.unreadable = true;
      continue;
    }
    for (const run of metrics.runs) {
      const at = Date.parse(run.startedAt);
      const day = dayOf(at);
      if (!day || !windows.some((w) => at >= w.from && at <= w.to)) continue;
      day.runs += 1;
      day.tokens += run.tokens.input + run.tokens.output + run.tokens.cacheRead + run.tokens.cacheWrite;
      day.cost += run.costUsd;
      if (run.calls > 0 && !run.unpriced) day.priced += 1;
      else day.unpriced += 1;
    }
  }
  return days.map((d) => {
    const notes: string[] = [];
    if (d.unreadable) notes.push('The usage ledger could not be read for some items');
    if (d.runs > 0 && d.priced === 0) notes.push('No priced model call in the ledger yet');
    else if (d.unpriced > 0) notes.push(`${d.unpriced} run${d.unpriced === 1 ? '' : 's'} with no priced call: the cost is partial`);
    const known = !d.unreadable && (d.runs === 0 || d.priced > 0);
    return {
      day: d.day,
      runs: d.runs,
      tokens: d.tokens,
      costUsd: known ? Math.round(d.cost * 10_000) / 10_000 : null,
      note: notes.length ? notes.join('; ') : null,
    };
  });
}

/** Today's row (the log, Settings, `factory status`). */
export function managerSpendOn(now = Date.now()): ManagerSpend {
  const today = localDay(now).day;
  return managerSpendDays(today, today, now)[0];
}

/**
 * Items it is working on: units whose newest action is the manager's, taken since the unit
 * last stopped, and still open and not parked.
 */
export function managerWorkingOn(now = Date.now()): number {
  const since = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const newest = new Map<string, Decision>();
  for (const d of listDecisions({ since, limit: 1000 })) {
    if (!d.unitId) continue;
    const key = `${d.projectCwd}\u0000${d.unitId}`;
    if (!newest.has(key)) newest.set(key, d);
  }
  let n = 0;
  for (const d of newest.values()) {
    if (d.actor !== 'manager' || d.kind !== 'decided' || !RUNS_AFTER.has(d.action)) continue;
    const item = d.featureIds.map((f) => getItem(d.projectCwd, f)).find((i) => !!i);
    if (!item || CLOSED_STATUSES.includes(item.status) || item.status === 'parked' || item.status === 'triage') continue;
    const stoppedSince = parkHistory(d.projectCwd, d.unitId as string).some((p) => Date.parse(p.startedAt) > Date.parse(d.at));
    if (!stoppedSince) n += 1;
  }
  return n;
}
