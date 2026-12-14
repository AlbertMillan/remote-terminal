import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createLogger } from '../utils/logger.js';
import { COMMIT_IDENTITY, git, gitStatusEntries } from '../utils/git.js';
import { listItems } from '../factory/store.js';
import { mergeInProgress } from './track-plan.js';
import type { TrackBranch } from './track-store.js';

/**
 * A track worktree left mid-merge with nobody to finish it (docs/track-branches.md,
 * "An abandoned merge"): Land refuses on it and a factory merge into the track holds
 * on it, so without this both wait for ever.
 */

const logger = createLogger('track-branches');

/**
 * How long the merge must have been left alone. No open session does not prove
 * nobody is at it: a user may be resolving in an editor, and a restart parks a
 * session before it revives.
 */
export const ABANDONED_MERGE_QUIET_MS = 10 * 60_000;

/** Said by the refusal and the hold while a merge is not (yet) abandoned. */
export const ABANDONED_MERGE_HINT =
  `With no session open there, it is set aside by itself once untouched for ${ABANDONED_MERGE_QUIET_MS / 60_000} minutes.`;

const refPrefix = (branch: string) => `refs/claude-remote/abandoned-merges/${branch}/`;

/**
 * Abort the merge in progress in a track's worktree if it is abandoned: no
 * session running there, no factory agent running in it, and nothing of the
 * merge touched for ABANDONED_MERGE_QUIET_MS. Everything in the worktree,
 * half-done resolutions included, is first committed to a ref of its own, so
 * nothing is lost. The caller holds the project lock.
 *
 * Returns that ref, or null when nothing was aborted: no merge, not abandoned,
 * or git could not save or undo it (the merge then stays exactly as it was).
 */
export async function releaseAbandonedMerge(
  track: TrackBranch,
  opts: { sessionOpen: boolean; now?: number }
): Promise<string | null> {
  const wt = track.worktreePath;
  if (opts.sessionOpen || !(await mergeInProgress(wt))) return null;
  // Lanes run in worktrees of their own; any other unit of the track runs here.
  const agentHere = listItems({ projectCwd: track.projectCwd }).some(
    (i) => i.trackName === track.trackName && i.lane === null && i.status === 'in_progress' && i.claimKind === 'run'
  );
  if (agentHere) return null;

  const touched = await lastTouched(wt);
  const now = opts.now ?? Date.now();
  if (touched === null || now - touched < ABANDONED_MERGE_QUIET_MS) return null;

  const ref = `${refPrefix(track.branch)}${now}`;
  if (!(await saveWorktree(wt, ref))) {
    logger.warn({ wt }, 'abandoned merge: could not save the worktree, so it was left as it is');
    return null;
  }
  if (!(await abortMerge(wt))) {
    logger.warn({ wt, ref }, 'abandoned merge: git merge --abort failed');
    return null;
  }
  logger.warn({ cwd: track.projectCwd, track: track.trackName, wt, ref }, 'abandoned merge set aside');
  return ref;
}

/**
 * `git merge --abort`, or false with the merge and its index as they were.
 *
 * git refuses over a file edited after it was staged. Only those are staged
 * for the retry: the abort deletes or reverts whatever is staged, so `add -A`
 * would take untracked files and unrelated edits with it, and mark conflicts
 * resolved with their markers in.
 */
async function abortMerge(wt: string): Promise<boolean> {
  const abort = async () => (await git(wt, ['merge', '--abort'])) !== null;
  // A file only touched since it was staged reads as edited until the index is
  // refreshed. It exits non-zero over unmerged entries, which is expected here.
  await git(wt, ['update-index', '-q', '--refresh']);
  if (await abort()) return true;

  const names = async (...args: string[]) =>
    (await git(wt, ['diff', '--name-only', '-z', '--no-renames', ...args]))?.split('\0').filter(Boolean) ?? null;
  const unstaged = await names();
  // Lower-case u: without the unmerged ones.
  const staged = await names('--cached', '--diff-filter=u');
  const gitDir = (await git(wt, ['rev-parse', '--absolute-git-dir']))?.trim();
  if (!unstaged || !staged || !gitDir) return false;
  const isStaged = new Set(staged);
  const editedAfter = unstaged.filter((p) => isStaged.has(p));
  if (editedAfter.length === 0) return false;

  const index = join(gitDir, 'index');
  const before = readFileSync(index);
  // In batches: Windows caps a command line at 32k characters.
  for (let i = 0; i < editedAfter.length; i += 100) {
    await git(wt, ['--literal-pathspecs', 'add', '-A', '--', ...editedAfter.slice(i, i + 100)]);
  }
  if (await abort()) return true;
  writeFileSync(index, before);
  return false;
}

/** The newest ref a merge of `branch` was set aside to, or null. */
export async function setAsideMerge(cwd: string, branch: string): Promise<string | null> {
  const out = await git(cwd, ['for-each-ref', '--format=%(refname)', '--sort=-refname', refPrefix(branch)]);
  return out?.split('\n')[0].trim() || null;
}

/** What to tell someone looking for the merge that was set aside. */
export function setAsideNote(ref: string): string {
  return `An abandoned merge in the track worktree was set aside; its files are saved at ${ref}`;
}

/**
 * For a refusal over uncommitted files where a merge was set aside before:
 * the abort leaves its untracked files, which nothing can tell from the
 * user's own, so they are named as something to check, never removed.
 */
export async function leftoverNote(cwd: string, branch: string): Promise<string> {
  const ref = await setAsideMerge(cwd, branch);
  return ref ? `. ${setAsideNote(ref)}. Untracked files it left stay there: delete those that were only part of that merge` : '';
}

/** When the merge or a file it left uncommitted last changed; null when unreadable. */
async function lastTouched(wt: string): Promise<number | null> {
  const gitDir = (await git(wt, ['rev-parse', '--absolute-git-dir']))?.trim();
  const entries = await gitStatusEntries(wt, { allUntracked: true });
  if (!gitDir || entries === null) return null;
  const paths = [join(gitDir, 'MERGE_HEAD'), join(gitDir, 'index'), ...entries.map((e) => join(wt, e.path))];
  let newest = 0;
  for (const path of paths) {
    try {
      newest = Math.max(newest, statSync(path).mtimeMs);
    } catch {
      // Deleted by the merge or its resolution: the index records when.
    }
  }
  return newest;
}

/**
 * The worktree as it is, conflict markers and untracked files included, as a
 * commit on `ref` with the merge's two parents. Built in a temporary index, so
 * the merge's own is untouched.
 */
async function saveWorktree(wt: string, ref: string): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'cr-abandoned-'));
  const env = { GIT_INDEX_FILE: join(dir, 'index') };
  try {
    if ((await git(wt, ['read-tree', 'HEAD'], { env })) === null) return false;
    if ((await git(wt, ['add', '-A'], { env })) === null) return false;
    const tree = (await git(wt, ['write-tree'], { env }))?.trim();
    if (!tree) return false;
    const commit = (
      await git(wt, [...COMMIT_IDENTITY, 'commit-tree', tree, '-p', 'HEAD', '-p', 'MERGE_HEAD', '-m', 'Abandoned merge, as it was left'])
    )?.trim();
    return !!commit && (await git(wt, ['update-ref', ref, commit])) !== null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
