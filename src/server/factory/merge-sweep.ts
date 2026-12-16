import { existsSync } from 'fs';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';
import { gitStatusEntries, isGitRepo, runGit } from '../utils/git.js';
import { loadRegistry } from '../projects/registry.js';
import { docRelOf, isPlanningPath, isSessionLogPath } from '../projects/track-plan.js';
import { findActiveTrackBranchByName, getActiveTrackBranch } from '../projects/track-store.js';
import { deleteParkedMerge, listParkedLands, type MergeRecord } from './merge-queue-store.js';

const logger = createLogger('merge-sweep');

/**
 * Why a parked Land can no longer lead to a useful Land, or null (keep it).
 * A git or status read that fails is never "gone" and never "clean": it keeps the entry.
 */
async function dropReason(record: MergeRecord, docRelFor: (cwd: string) => string): Promise<string | null> {
  const { projectCwd: cwd, branch, baseBranch } = record;
  const track = record.trackName
    ? getActiveTrackBranch(cwd, record.trackName)
    : findActiveTrackBranchByName(cwd, branch);
  if (!track || track.branch !== branch) return 'its track is deleted, landed or on another branch';

  if (!existsSync(cwd) || !(await isGitRepo(cwd))) return null;
  const exists = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  if (!exists.ok) return exists.code === 1 ? 'its branch no longer exists' : null;

  // 0 = the branch tip is in the base, 1 = it is not; anything else is a read failure.
  const merged = await runGit(cwd, ['merge-base', '--is-ancestor', branch, baseBranch]);
  if (merged.code !== 0) return null;

  // Tip in the base: still relevant when its worktree holds uncommitted code (a refused Land of a new branch).
  if (existsSync(record.worktreePath)) {
    const entries = await gitStatusEntries(record.worktreePath, { allUntracked: true });
    if (entries === null) return null;
    const docRel = docRelFor(cwd);
    if (entries.some((e) => !isPlanningPath(e.path, docRel) && !isSessionLogPath(e.path))) return null;
  }
  return 'its branch is already merged into the base';
}

/**
 * Delete the parked session-land entries whose track or branch is gone (all
 * projects, or one). Only `parked` rows: the delete is conditional on it, so an
 * entry requeued while git was being read survives. Never throws.
 */
export async function sweepParkedLands(projectCwd?: string): Promise<number> {
  let dropped = 0;
  // The registry is read once per sweep, and only if an entry gets as far as its status check.
  let projects: ReturnType<typeof loadRegistry>['projects'] | null = null;
  const docRelFor = (cwd: string): string => {
    projects ??= loadRegistry().projects;
    const found = projects.find((p) => pathKey(p.cwd) === pathKey(cwd));
    return found ? docRelOf(found) : 'PROJECT.md';
  };
  try {
    for (const record of listParkedLands(projectCwd)) {
      try {
        const reason = await dropReason(record, docRelFor);
        if (reason && deleteParkedMerge(record.id)) {
          dropped++;
          logger.info({ id: record.id, track: record.trackName, branch: record.branch, reason }, 'merge sweep: dropped a parked Land');
        }
      } catch (error) {
        logger.warn({ id: record.id, error: (error as Error).message }, 'merge sweep: entry skipped');
      }
    }
  } catch (error) {
    logger.warn({ error: (error as Error).message }, 'merge sweep failed');
  }
  return dropped;
}

/** How long after a board-triggered sweep (per scope) the board starts no other. */
export const BOARD_SWEEP_INTERVAL_MS = 30_000;

const boardSweeps = new Map<string, { running: Promise<number> | null; lastAt: number }>();

/**
 * The board's sweep: started in the background, never awaited by the response. Each parked
 * Land costs up to 3 git starts, and the board reloads on every factory change, so a scope
 * (one project, or all) sweeps at most once per BOARD_SWEEP_INTERVAL_MS and never twice at
 * once. A drop emits a factory change (deleteParkedMerge), which reloads the board without it.
 * Returns the running or started sweep, or null when throttled (tests await it).
 */
export function kickBoardSweep(projectCwd?: string, now = Date.now()): Promise<number> | null {
  const key = projectCwd === undefined ? '*' : pathKey(projectCwd);
  const state = boardSweeps.get(key) ?? { running: null, lastAt: -Infinity };
  boardSweeps.set(key, state);
  if (state.running) return state.running;
  if (now - state.lastAt < BOARD_SWEEP_INTERVAL_MS) return null;
  state.lastAt = now;
  state.running = sweepParkedLands(projectCwd).finally(() => {
    state.running = null;
  });
  return state.running;
}

/** Tests: forget the board's throttle. */
export function resetBoardSweeps(): void {
  boardSweeps.clear();
}
