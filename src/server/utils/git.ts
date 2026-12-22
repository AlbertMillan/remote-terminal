import { execFile } from 'child_process';
import { promisify } from 'util';
import { killTree } from './kill-tree.js';
import { createLogger } from './logger.js';

const execFileAsync = promisify(execFile);
const logger = createLogger('git');

/**
 * The one place claude-remote runs git. Every helper here is non-throwing:
 * a missing git, a non-repo folder and a failed command are all valid states
 * its callers branch on.
 */

/**
 * `-c` flags for commits claude-remote makes itself (merges, ticks, lands,
 * deletes), so they work on a machine with no git identity configured and are
 * recognisable in the log. Spread before the subcommand: `git(cwd, [...COMMIT_IDENTITY, 'commit', …])`.
 */
export const COMMIT_IDENTITY = [
  '-c',
  'user.name=claude-remote',
  '-c',
  'user.email=claude-remote@localhost',
];

export interface GitResult {
  ok: boolean;
  stdout: string;
  /** Trimmed; on a spawn failure (no git) the error's message instead. */
  stderr: string;
  /** Exit code, or null when git never ran. */
  code: number | null;
  /** Stopped by `timeoutMs`: what it was doing may be half done, its lock files left behind. */
  timedOut?: true;
}

export interface GitOptions {
  /** Extra environment on top of the server's (e.g. `GIT_INDEX_FILE`). */
  env?: Record<string, string>;
  /** Written to git's stdin, which is then closed. */
  input?: string;
  /** Stops git, and whatever it started, after this long. Left out, it may take for ever. */
  timeoutMs?: number;
}

/** How long a stopped git gets to be gone. */
const KILL_WAIT_MS = 5_000;

/** git with everything it said, for callers that read stderr or a non-zero exit's stdout. */
export async function runGit(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  let timer: NodeJS.Timeout | undefined;
  let stopped: Promise<unknown> | undefined;
  try {
    const running = execFileAsync('git', args, {
      cwd,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    });
    if (opts.input !== undefined) {
      // A git that fails before reading it all breaks the pipe; its exit code says so.
      running.child.stdin?.on('error', () => {});
      running.child.stdin?.end(opts.input);
    }
    const { timeoutMs } = opts;
    const late = new Promise<never>((_, reject) => {
      if (timeoutMs === undefined) return;
      timer = setTimeout(() => {
        const { child } = running;
        const gone = new Promise<void>((done) => {
          child.once('exit', () => done());
          setTimeout(done, KILL_WAIT_MS).unref();
        });
        stopped = Promise.all([killTree(child), gone]);
        // Not left to `running`: a program git started can hold its output open.
        void stopped.then(() => reject(new Error('stopped')));
      }, timeoutMs);
    });
    const { stdout, stderr } = await Promise.race([running, late]);
    return { ok: true, stdout, stderr: stderr.trim(), code: 0 };
  } catch (error) {
    if (stopped) {
      await stopped;
      return { ok: false, stdout: '', stderr: `git did not finish within ${(opts.timeoutMs ?? 0) / 1000} s and was stopped`, code: null, timedOut: true };
    }
    const e = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: ((typeof e.stderr === 'string' && e.stderr) || e.message || '').trim(),
      code: typeof e.code === 'number' ? e.code : null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** git's stdout, or null when it failed. */
export async function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<string | null> {
  const result = await runGit(cwd, args, opts);
  return result.ok ? result.stdout : null;
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  const out = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
  return out?.trim() === 'true';
}

/** The repo's current branch, or null when detached or unreadable. */
export async function currentBranch(cwd: string): Promise<string | null> {
  const out = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const name = out?.trim();
  return name && name !== 'HEAD' ? name : null;
}

/**
 * What HEAD is on when it is not `expected` (`"HEAD"` when detached), or null
 * when it is. Merging a job and landing a track both refuse to run off the
 * branch they were cut from; each words its own refusal.
 */
export async function offBranch(cwd: string, expected: string): Promise<string | null> {
  const current = (await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim();
  return current === expected ? null : (current ?? 'an unreadable branch');
}

/** True when the repo has a remote configured, so a push is meaningful. */
export async function hasRemote(cwd: string): Promise<boolean> {
  const out = await git(cwd, ['remote']);
  return !!out?.trim();
}

export interface GitStatusEntry {
  path: string;
  /** Porcelain X column: what is staged. ' ' when nothing, '?' for untracked. */
  staged: string;
  untracked: boolean;
}

/** The checkout's uncommitted files could not be read. Its own status: trying again usually works. */
export class GitStatusError extends Error {
  readonly status = 503;
  constructor(cwd: string) {
    super(`The uncommitted files in ${cwd} could not be read (git status failed) — try again`);
    this.name = 'GitStatusError';
  }
}

/**
 * The entries, or a throw when they could not be read: for callers about to change or
 * delete files on the strength of "nothing uncommitted", which a `?? []` would invent.
 */
export function requireStatus(entries: GitStatusEntry[] | null, cwd: string): GitStatusEntry[] {
  if (entries === null) throw new GitStatusError(cwd);
  return entries;
}

/**
 * `git status --porcelain`, one entry per path; null when not a repo, or when git failed.
 * Null is not "clean": see requireStatus.
 */
export async function gitStatusEntries(
  cwd: string,
  opts: { allUntracked?: boolean } = {}
): Promise<GitStatusEntry[] | null> {
  // By default git collapses a new directory to one `?? dir/` entry. Callers
  // that match individual files (attribution, Delete track, plan moves) need every file.
  // core.quotePath=false: a non-ASCII name comes back as itself, not as a
  // quoted C-escaped string the unquoting below leaves escaped, which no
  // `git diff -z` path (or file on disk) would ever match.
  // --no-optional-locks: status otherwise rewrites the index it has just refreshed, and on
  // Windows a second git opening it in that moment fails with "index file open failed".
  const { ok, stdout: out, stderr } = await runGit(cwd, [
    '--no-optional-locks',
    '-c',
    'core.quotePath=false',
    'status',
    '--porcelain',
    ...(opts.allUntracked ? ['--untracked-files=all'] : []),
  ]);
  if (!ok) {
    if (!/not a git repository/i.test(stderr)) logger.warn({ cwd, error: stderr }, 'git status failed');
    return null;
  }
  const entries: GitStatusEntry[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    let p = line.slice(3).trim();
    const arrow = p.indexOf(' -> '); // rename: keep the new path
    if (arrow !== -1) p = p.slice(arrow + 4);
    if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1); // git quotes odd paths
    entries.push({ path: p, staged: line[0], untracked: line.startsWith('??') });
  }
  return entries;
}
