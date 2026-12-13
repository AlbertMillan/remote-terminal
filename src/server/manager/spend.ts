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

export function managerSpendOn(now = Date.now()): ManagerSpend {
  const { day, start } = localDay(now);
  // Runs today may follow an action from yesterday: look back a day further.
  const since = new Date(start - 24 * 60 * 60 * 1000).toISOString();
  const acts = listDecisions({ actor: 'manager', kind: 'decided', since, limit: 1000 }).filter((d) => d.unitId && RUNS_AFTER.has(d.action));
  const byUnit = new Map<string, Decision[]>();
  for (const d of acts) {
    const key = `${d.projectCwd}\u0000${d.unitId}`;
    byUnit.set(key, [...(byUnit.get(key) ?? []), d]);
  }
  let runs = 0;
  let tokens = 0;
  let cost = 0;
  let priced = false;
  let unreadable = false;
  for (const decisions of byUnit.values()) {
    const { projectCwd, unitId } = decisions[0];
    const metrics = runMetricsForJob(unitJobId(projectCwd, unitId as string), now);
    if (!metrics) {
      unreadable = true;
      continue;
    }
    const windows = decisions.map((d) => windowOf(d, now));
    for (const run of metrics.runs) {
      const at = Date.parse(run.startedAt);
      if (at < start || !windows.some((w) => at >= w.from && at <= w.to)) continue;
      runs += 1;
      tokens += run.tokens.input + run.tokens.output + run.tokens.cacheRead + run.tokens.cacheWrite;
      cost += run.costUsd;
      if (run.calls > 0 && !run.unpriced) priced = true;
    }
  }
  return {
    day,
    runs,
    tokens,
    costUsd: priced ? Math.round(cost * 10_000) / 10_000 : runs === 0 ? 0 : null,
    note: unreadable ? 'The usage ledger could not be read for some items' : runs > 0 && !priced ? 'No priced model call in the ledger yet' : null,
  };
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
