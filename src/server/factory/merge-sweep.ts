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
async function dropReason(record: MergeRecord): Promise<string | null> {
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
    const docRel = docRelOf(loadRegistry().projects.find((p) => pathKey(p.cwd) === pathKey(cwd)) ?? ({ doc: 'PROJECT.md' } as never));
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
  try {
    for (const record of listParkedLands(projectCwd)) {
      try {
        const reason = await dropReason(record);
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
