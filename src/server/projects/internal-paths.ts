import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { getConfig } from '../config.js';
import { isInside } from '../utils/paths.js';

/** A path with a folder whose name starts with `.tmp`. */
const TEMP_FOLDER = /(^|[\\/])\.tmp/i;

/**
 * A folder agents run in that is never a project of the user's. Claude Code records a
 * transcript for each, so without this they are offered as projects of their own.
 *
 * - claude-remote's factory and track worktrees, factory task folders (triage runs in
 *   `<dataDir>/factory/intake`), prompt folders and Say It Right's runs (say/suggest.ts).
 *   The default data folder counts too: an isolated boot has its own `dataDir` but reads the
 *   same transcripts.
 * - Claude Code's scratchpads (`<tmp>/claude/<project slug>/<session id>/scratchpad`),
 *   where isolated boots keep their data folders.
 * - `.tmp…` folders, wherever they are: what Rust's `tempfile::tempdir()` makes. Programs
 *   that run `claude -p` in one (tidemark-tune does) leave a transcript per run.
 */
export function isInternalPath(path: string): boolean {
  if (TEMP_FOLDER.test(path)) return true;
  const dataDirs = [getConfig().persistence.dataDir, join(homedir(), '.claude-remote')];
  const roots = dataDirs.flatMap((dir) => ['worktrees', 'factory', 'prompts', 'say-it-right'].map((name) => join(dir, name)));
  return [...roots, join(tmpdir(), 'claude')].some((root) => isInside(root, path));
}
