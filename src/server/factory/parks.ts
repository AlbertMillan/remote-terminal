import { RunExitError, RunTimedOutError } from '../agent/claude-run.js';
import { getDatabase } from '../db/schema.js';
import { pathKey } from '../utils/paths.js';
import { REPORT_GATE_REASON } from './build-report.js';
import { recordManagerEvent, unitFeatureIds } from '../manager/events.js';
import type { FactoryParkInfo, FactoryParkKind } from '../../shared/protocol.js';

/**
 * Park history (project/factory-park-history.md, `factory_parks`, migration 049).
 *
 * Every park of a unit is a row: its typed kind, the step, the reason, a failure
 * in a few words, and when it began and ended. Never cleared: `factory_runs.park_reason`
 * is the current park's text and is nulled on release, which left the 11 Dec 2026
 * review rebuilding 254 h of parks from the log. A unit has at most one open row;
 * opening a park closes the one before it.
 */

/** Kinds that are failures of the machinery, not questions for the user: Retry, never a decision. */
export const FAILURE_KINDS: ReadonlySet<FactoryParkKind> = new Set(['failed-launch', 'timeout', 'killed', 'step-failed']);

export const isFailureKind = (kind: FactoryParkKind): boolean => FAILURE_KINDS.has(kind);

/** How a park ended. */
export type ParkEnd = 'released' | 'resumed' | 'cancelled' | 'taken' | 'replaced';

export interface ParkRow {
  id: number;
  projectCwd: string;
  unitId: string;
  step: string | null;
  kind: FactoryParkKind;
  reason: string;
  detail: string | null;
  /** agent_runs.id of the run that failed, when one did. */
  runId: number | null;
  startedAt: string;
  endedAt: string | null;
  endedBy: ParkEnd | null;
  /** Who ended it: a session id or BOARD_ACTOR; null when nobody recorded it (rows from before 051, ends by the factory itself). */
  actor: string | null;
  /** What they wrote when they ended it: a release note, the changes asked for, an answer. */
  note: string | null;
}

/** The actor of a park the board ended. A session's actor is its id. */
export const BOARD_ACTOR = 'board';

/** Who ended a park and what they wrote, recorded on its row (project/factory-agent-commands.md). */
export interface ParkEndedBy {
  actor: string;
  note?: string | null;
}

interface Row {
  id: number;
  project_cwd: string;
  unit_id: string;
  step: string | null;
  kind: string;
  reason: string;
  detail: string | null;
  run_id: number | null;
  started_at: string;
  ended_at: string | null;
  ended_by: string | null;
  actor: string | null;
  note: string | null;
}

const toRow = (r: Row): ParkRow => ({
  id: r.id,
  projectCwd: r.project_cwd,
  unitId: r.unit_id,
  step: r.step,
  kind: r.kind as FactoryParkKind,
  reason: r.reason,
  detail: r.detail,
  runId: r.run_id,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  endedBy: r.ended_by as ParkEnd | null,
  actor: r.actor ?? null,
  note: r.note ?? null,
});

/**
 * The kind of a park from its reason text, for parks a step handler returns as
 * text (review-step.ts, shape-step.ts, mockup-step.ts, steps.ts' report gate).
 * The runner passes the kind itself where it knows it (failures, the loop cap).
 */
export function parkKindOf(reason: string): FactoryParkKind {
  if (reason.startsWith('review: escalated')) return 'review-escalated';
  if (reason.startsWith('review:')) return 'review-waiting';
  if (reason.startsWith(REPORT_GATE_REASON)) return 'report-gate';
  if (reason.startsWith('shape:')) return 'question';
  if (reason.startsWith('mockup:')) return 'mockup';
  if (reason.startsWith('runaway')) return 'runaway';
  if (/^[\w-]+: stuck:/.test(reason)) return 'stuck';
  if (/ ran \d+ times without settling it/.test(reason)) return 'loop-cap';
  if (reason.startsWith('the track worktree has uncommitted changes')) return 'dirty-worktree';
  if (reason === 'cancelled') return 'cancelled';
  return 'other';
}

/** Open a park for the unit, closing any still open (as `replaced`). Returns its row. */
export function openPark(
  projectCwd: string,
  unitId: string,
  park: { kind: FactoryParkKind; step: string | null; reason: string; detail?: string | null; runId?: number | null },
  now = Date.now()
): ParkRow {
  const at = new Date(now).toISOString();
  const db = getDatabase();
  const row = db.transaction(() => {
    closePark(projectCwd, unitId, 'replaced', now);
    const info = db
      .prepare(
        `INSERT INTO factory_parks (project_key, project_cwd, unit_id, step, kind, reason, detail, run_id, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pathKey(projectCwd), projectCwd, unitId, park.step, park.kind, park.reason, park.detail ?? null, park.runId ?? null, at);
    return toRow(db.prepare('SELECT * FROM factory_parks WHERE id = ?').get(Number(info.lastInsertRowid)) as Row);
  })();
  // Every stop is an event for the factory manager (manager/events.ts); it never throws.
  recordManagerEvent(
    { projectCwd, unitId, featureIds: unitFeatureIds(projectCwd, unitId), kind: 'parked', detail: `${park.kind} at ${park.step ?? 'setup'}: ${park.reason}` },
    now
  );
  return row;
}

/** End the unit's open park, if any, recording who ended it when a person did. True when one was open. */
export function closePark(projectCwd: string, unitId: string, how: ParkEnd, now = Date.now(), by?: ParkEndedBy): boolean {
  const res = getDatabase()
    .prepare('UPDATE factory_parks SET ended_at = ?, ended_by = ?, actor = ?, note = ? WHERE project_key = ? AND unit_id = ? AND ended_at IS NULL')
    .run(new Date(now).toISOString(), how, by?.actor ?? null, by?.note ?? null, pathKey(projectCwd), unitId);
  return res.changes > 0;
}

export function openParkOf(projectCwd: string, unitId: string): ParkRow | null {
  const row = getDatabase()
    .prepare('SELECT * FROM factory_parks WHERE project_key = ? AND unit_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1')
    .get(pathKey(projectCwd), unitId) as Row | undefined;
  return row ? toRow(row) : null;
}

/** Every park of the unit, oldest first. */
export function parkHistory(projectCwd: string, unitId: string): ParkRow[] {
  const rows = getDatabase()
    .prepare('SELECT * FROM factory_parks WHERE project_key = ? AND unit_id = ? ORDER BY id')
    .all(pathKey(projectCwd), unitId) as Row[];
  return rows.map(toRow);
}

/** The card's and drawer's view of an open park. */
export function parkInfo(row: ParkRow): FactoryParkInfo {
  const failure = isFailureKind(row.kind);
  return {
    kind: row.kind,
    failure,
    step: row.step,
    detail: failure ? row.detail : null,
    // A stuck park keeps the file it is stuck on in `detail` (runner.ts).
    file: row.kind === 'stuck' ? row.detail : null,
    since: row.startedAt,
  };
}

/** The newest agent run of a unit's step (agent_runs, tagged before the spawn): what a failure is pinned to. */
export function lastRunIdOf(jobId: string, step: string | null): number | null {
  if (!step) return null;
  const row = getDatabase()
    .prepare('SELECT id FROM agent_runs WHERE job_id = ? AND stage = ? ORDER BY id DESC LIMIT 1')
    .get(jobId, step) as { id: number } | undefined;
  return row?.id ?? null;
}

// --- Failure classification ------------------------------------------------------------

/**
 * Exit codes of a process killed by a Windows logoff or shutdown, not by its own
 * fault: 0xC0000142 (STATUS_DLL_INIT_FAILED: a process launched while the session
 * ends) and 0x40010004 (DBG_TERMINATE_PROCESS: killed as the session ends). Run 669
 * died with the first two minutes after the user shut down (review §2.6 row 6, B4).
 */
const SHUTDOWN_CODES = new Map<number, string>([
  [0xc0000142, 'killed at logoff'],
  [0x40010004, 'killed at shutdown'],
]);

/** A process that exits this soon after its spawn never got going: a failed launch. */
export const LAUNCH_WINDOW_MS = 10_000;

/** A command a step ran (verify) died of a shutdown or logoff: the runner requeues the unit. */
export class ShutdownKillError extends Error {
  constructor(
    readonly exitCode: number,
    what: string
  ) {
    super(`${what} ${describeExit(exitCode)}`);
    this.name = 'ShutdownKillError';
  }
}

/** True for an exit code a logoff or shutdown leaves. Codes come signed or unsigned. */
export function isShutdownCode(code: number | null | undefined): code is number {
  return typeof code === 'number' && SHUTDOWN_CODES.has(code >>> 0);
}

function hex(code: number): string {
  return `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

/** "killed at logoff (0xC0000142)", "exited with code 1", "exited with 0xC0000005". */
export function describeExit(code: number | null): string {
  if (code === null) return 'was killed';
  const shutdown = SHUTDOWN_CODES.get(code >>> 0);
  if (shutdown) return `${shutdown} (${hex(code)})`;
  return (code >>> 0) > 255 ? `exited with ${hex(code)}` : `exited with code ${code}`;
}

export interface RunFailure {
  /** `shutdown`: killed by a logoff or shutdown; the runner requeues instead of parking. */
  kind: 'shutdown' | 'failed-launch' | 'timeout' | 'killed' | 'step-failed';
  code: number | null;
  /** In a few words, for the drawer's failure line. */
  detail: string;
}

/** The exit code of a failed run: RunExitError's, else read from an older message. */
function exitCodeOf(error: unknown): number | null {
  if (error instanceof RunExitError) return error.exitCode;
  const m = /claude exited with code (-?\d+)/.exec(error instanceof Error ? error.message : String(error));
  return m ? Number(m[1]) : null;
}

/** What made a step fail, from the error that reached the runner. */
export function classifyRunFailure(error: unknown): RunFailure {
  if (error instanceof ShutdownKillError) return { kind: 'shutdown', code: error.exitCode, detail: describeExit(error.exitCode) };
  if (error instanceof RunTimedOutError) return { kind: 'timeout', code: null, detail: error.message.replace(/^run /, '') };
  const code = exitCodeOf(error);
  if (isShutdownCode(code)) return { kind: 'shutdown', code, detail: describeExit(code) };
  if (code !== null) {
    const ranMs = error instanceof RunExitError ? error.ranMs : null;
    if (ranMs !== null && ranMs < LAUNCH_WINDOW_MS) return { kind: 'failed-launch', code, detail: `${describeExit(code)} at launch` };
    return { kind: 'killed', code, detail: describeExit(code) };
  }
  // The process could not be spawned at all (ENOENT, EACCES, …).
  const sysCode = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (typeof sysCode === 'string' && /^E[A-Z]+$/.test(sysCode) && /spawn/i.test(message)) {
    return { kind: 'failed-launch', code: null, detail: `could not launch (${sysCode})` };
  }
  const first = message.split('\n')[0].trim();
  return { kind: 'step-failed', code: null, detail: first.length > 80 ? `${first.slice(0, 79)}…` : first };
}
