import { join } from 'path';
import { getConfig } from '../config.js';
import { isInside } from '../utils/paths.js';
import { worktreeRoot } from '../worktrees/worktree.js';

/**
 * A folder claude-remote runs agents in for itself: a factory or track worktree, or a
 * factory task's folder (triage runs in `<dataDir>/factory/intake`). Claude Code records
 * a transcript for each, so without this they are offered as projects of their own.
 */
export function isInternalPath(path: string): boolean {
  return [worktreeRoot(), join(getConfig().persistence.dataDir, 'factory')].some((root) => isInside(root, path));
}
