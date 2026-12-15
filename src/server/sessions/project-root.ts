import { readFileSync, statSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { isInternalPath } from '../projects/internal-paths.js';

/**
 * Which folder the working-directory suggestions offer for a path a session ran in.
 * Git worktrees are read off the disk, without starting git: the dropdown asks on every
 * keystroke.
 */

/** UNC and device paths: touching one offers the user's NTLM hash to that host. */
const NETWORK_PATH = /^[\\/]{2}/;
/** Lexical, so it can be asked before anything touches the disk. */
export const isNetworkPath = (path: string): boolean => NETWORK_PATH.test(path);
/** Where Claude Code puts the worktrees it makes for its agents. */
const AGENT_WORKTREE = /[\\/]\.claude[\\/]worktrees[\\/]/i;

/**
 * The main checkout of the linked worktree whose top folder is `dir`, or null when `dir`
 * is not one. A submodule's `.git` file points into `.git/modules`, so it is not.
 */
function mainCheckoutAt(dir: string): string | null {
  let text: string;
  try {
    text = readFileSync(join(dir, '.git'), 'utf8');
  } catch {
    return null; // no `.git`, or a folder: an ordinary repository
  }
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(text)?.[1];
  if (!gitdir || NETWORK_PATH.test(gitdir)) return null;
  const target = resolve(dir, gitdir);
  const worktrees = dirname(target);
  const gitFolder = dirname(worktrees);
  if (basename(worktrees) !== 'worktrees' || basename(gitFolder) !== '.git') return null;
  return dirname(gitFolder);
}

/** Whether this very folder is a linked worktree. */
export function isLinkedWorktree(dir: string): boolean {
  return mainCheckoutAt(dir) !== null;
}

/** The main checkout of the linked worktree `path` is in, or null when it is in none. */
function mainCheckoutOf(path: string): string | null {
  for (let dir = path; ; dir = dirname(dir)) {
    try {
      // Most levels have no `.git`: asked not to throw, as building the error is the cost.
      const git = statSync(join(dir, '.git'), { throwIfNoEntry: false });
      // The nearest `.git` decides: a repository inside a worktree is its own project.
      if (git) return git.isFile() ? mainCheckoutAt(dir) : null;
    } catch {
      // Unreadable (access denied, say): the parent decides.
    }
    if (dirname(dir) === dir) return null;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether `path` is no longer a folder on disk. A network path is never looked at. */
export function isDeletedFolder(path: string): boolean {
  return !NETWORK_PATH.test(path) && !isDirectory(path);
}

/**
 * The project to suggest for `path`: its main checkout when it is in a linked worktree,
 * else the path itself. Null when there is nothing to suggest: a network path (the field
 * refuses it, and a caller would stat it), an agent's own folder, or a worktree whose main
 * checkout is gone.
 */
export function projectRoot(path: string): string | null {
  if (isNetworkPath(path)) return null;
  const main = mainCheckoutOf(path);
  if (main !== null) return isDirectory(join(main, '.git')) && !isInternalPath(main) ? main : null;
  // A removed agent worktree leaves nothing to tell it by but where it was.
  return AGENT_WORKTREE.test(path) || isInternalPath(path) ? null : path;
}
