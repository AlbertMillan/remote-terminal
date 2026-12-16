import { getDatabase } from '../db/schema.js';
import { pathKey } from '../utils/paths.js';

/**
 * The merge queue's verify history (`factory_verify_runs`, migration 048;
 * project/factory-verify-retries.md): one row per declared verify command it
 * ran. The last pass of a command sizes its next timeout and gives the
 * expected test count; passing re-runs are the flaky files. Rows are never
 * deleted.
 */

export type VerifyRunStatus = 'passed' | 'failed' | 'timeout';

export interface VerifyRunInput {
  projectCwd: string;
  mergeId: string;
  command: string;
  /** The re-run of failed test files outside the diff. */
  rerun: boolean;
  status: VerifyRunStatus;
  /** Null: the runner's output gave no count. */
  passed: number | null;
  failed: number | null;
  /** A re-run: the files it ran again. Otherwise the failing files. */
  files: string[];
  durationMs: number;
  startedAt: string;
}

export function recordVerifyRun(run: VerifyRunInput): void {
  getDatabase()
    .prepare(
      `INSERT INTO factory_verify_runs (project_key, merge_id, command, rerun, status, passed, failed, files_json, duration_ms, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pathKey(run.projectCwd),
      run.mergeId,
      run.command,
      run.rerun ? 1 : 0,
      run.status,
      run.passed,
      run.failed,
      JSON.stringify(run.files),
      Math.max(0, Math.round(run.durationMs)),
      run.startedAt
    );
}

/** The newest full (not re-run) pass of `command` in the project, or null. */
export function lastPass(projectCwd: string, command: string): { durationMs: number; passed: number | null } | null {
  const row = getDatabase()
    .prepare(
      `SELECT duration_ms, passed FROM factory_verify_runs
       WHERE project_key = ? AND command = ? AND rerun = 0 AND status = 'passed'
       ORDER BY id DESC LIMIT 1`
    )
    .get(pathKey(projectCwd), command) as { duration_ms: number; passed: number | null } | undefined;
  return row ? { durationMs: row.duration_ms, passed: row.passed } : null;
}

/**
 * The failing files the newest failed full verify run of merge entry `mergeId` named;
 * [] when none failed or the run named none (a timeout, a command with no test output).
 */
export function lastFailedFiles(mergeId: string): string[] {
  const row = getDatabase()
    .prepare(
      `SELECT files_json FROM factory_verify_runs
       WHERE merge_id = ? AND rerun = 0 AND status != 'passed'
       ORDER BY id DESC LIMIT 1`
    )
    .get(mergeId) as { files_json: string } | undefined;
  if (!row) return [];
  try {
    const files: unknown = JSON.parse(row.files_json);
    return Array.isArray(files) ? files.filter((f): f is string => typeof f === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Test files that failed and then passed on their re-run since `since` (ISO),
 * with how many times, most first.
 */
export function flakyFiles(projectCwd: string, since: string): { file: string; count: number }[] {
  const rows = getDatabase()
    .prepare(
      `SELECT files_json FROM factory_verify_runs
       WHERE project_key = ? AND rerun = 1 AND status = 'passed' AND started_at >= ?`
    )
    .all(pathKey(projectCwd), since) as { files_json: string }[];
  const counts = new Map<string, number>();
  for (const row of rows) {
    let files: unknown;
    try {
      files = JSON.parse(row.files_json);
    } catch {
      continue;
    }
    if (!Array.isArray(files)) continue;
    for (const f of new Set(files.filter((x): x is string => typeof x === 'string'))) counts.set(f, (counts.get(f) ?? 0) + 1);
  }
  return [...counts]
    .map(([file, count]) => ({ file, count }))
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));
}
