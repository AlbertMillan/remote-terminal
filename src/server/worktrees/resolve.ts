import { lstatSync, realpathSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve } from 'path';
import { relativeInside } from '../utils/paths.js';

/**
 * Resolve a caller-supplied path inside a worktree (or any checkout), or null.
 *
 * The path is untrusted input, the same stance history-delete.ts takes towards
 * marker text. Symlinks are resolved before the containment check, so a link
 * inside the worktree cannot be used to read or write the rest of the disk.
 * A path that does not exist yet is not a containment failure (the caller
 * reports it as "missing", or creates it): the folders it does have are
 * resolved and the missing tail is kept.
 */
export function resolveInWorktree(worktreePath: string, rel: string): string | null {
  if (!rel || isAbsolute(rel) || rel.includes('\0')) return null;
  const abs = resolve(worktreePath, rel);
  if (!contains(worktreePath, abs)) return null;
  try {
    // The deepest part of the path that is there, as an entry: existsSync would
    // follow a link with no target as "missing", and a write would create it.
    let existing = abs;
    while (!hasEntry(existing)) {
      const parent = dirname(existing);
      // Nothing is there, not even the worktree, so there is no link to follow.
      if (parent === existing) return abs;
      existing = parent;
    }
    // Above the worktree: it does not exist itself.
    if (relativeInside(worktreePath, existing) === null) return abs;
    // realpath throws for a link whose target is missing, which is refused.
    const real = resolve(realpathSync(existing), relative(existing, abs));
    if (!contains(realpathSync(worktreePath), real)) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * True when `rel` is reached through a link below `root`, or is one itself, wherever it
 * leads. For deleting or rewriting a file git listed: git lists what is behind a junction
 * as the checkout's own, so the lexical path would change files somewhere else.
 * Unreadable counts as a link.
 */
export function passesThroughLink(root: string, rel: string): boolean {
  let path = root;
  for (const part of rel.split('/')) {
    path = join(path, part);
    try {
      if (lstatSync(path).isSymbolicLink()) return true;
    } catch (err) {
      return !isAbsent(err);
    }
  }
  return false;
}

function hasEntry(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if (isAbsent(err)) return false;
    throw err;
  }
}

function isAbsent(err: unknown): boolean {
  const { code } = err as NodeJS.ErrnoException;
  // ENOTDIR: a parent is a file.
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function contains(root: string, target: string): boolean {
  return !!relativeInside(root, target);
}
