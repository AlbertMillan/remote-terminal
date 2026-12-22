import { existsSync, readFileSync, rmSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { AgentSessionError } from '../agent/agent-common.js';
import { mergeInProgress, mergeInProgressMessage } from '../projects/track-plan.js';
import { withProjectLock } from '../projects/project-lock.js';
import type { TrackBranch } from '../projects/track-store.js';
import { agentKindOf } from '../sessions/agent-kind.js';
import type { SessionMetadata } from '../sessions/types.js';
import { git, runGit } from '../utils/git.js';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';
import { resolveInWorktree } from '../worktrees/resolve.js';

/**
 * The commit of a started Codex session (docs/codex-sessions.md, "Commits"). A worktree's index,
 * objects and branch live in the main checkout's `.git`, which its sandbox can't write and must
 * never be able to: `.git/worktrees/<name>/commondir`, or a hook, chooses programs the server's own
 * git calls then run as the user. So the server commits for it, in the caller's own worktree, the
 * files it names.
 */

const logger = createLogger('codex-commit');

export const MAX_COMMIT_FILES = 500;
const MAX_COMMIT_MESSAGE = 20_000;
/** A commit can wait for something nobody answers, such as a signing passphrase, and it holds the project's lock. */
const COMMIT_TIMEOUT_MS = 60_000;

export interface CommitDeps {
  getSession(id: string): SessionMetadata | null;
  /** The unlanded track whose worktree holds `cwd`, or null. */
  trackBranchFor(cwd: string): Pick<TrackBranch, 'worktreePath' | 'projectCwd' | 'trackName'> | null;
  /** For a test; COMMIT_TIMEOUT_MS otherwise. */
  timeoutMs?: number;
}

/**
 * Whether the worktree's `.git` still names the folder git made for it in the project's own
 * `.git`, and that folder names it back. Read from the files: a `.git` that points elsewhere
 * chooses the config the next git command runs with, so it is checked before any.
 */
export function worktreeLinkIntact(worktreePath: string, projectCwd: string): boolean {
  try {
    const target = /^gitdir: (.+)\s*$/.exec(readFileSync(join(worktreePath, '.git'), 'utf-8'))?.[1];
    if (!target) return false;
    const admin = resolve(worktreePath, target);
    if (pathKey(resolve(admin, '..')) !== pathKey(join(projectCwd, '.git', 'worktrees'))) return false;
    if (pathKey(resolve(admin, readFileSync(join(admin, 'commondir'), 'utf-8').trim())) !== pathKey(join(projectCwd, '.git'))) return false;
    return pathKey(readFileSync(join(admin, 'gitdir'), 'utf-8').trim()) === pathKey(join(worktreePath, '.git'));
  } catch {
    return false;
  }
}

// What `git add` and `git commit` can run. Not skipped with --no-verify: the project wants them.
const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-index-change', 'reference-transaction', 'pre-auto-gc'];
// What an Update from main can run (projects/track-update.ts): its commits do pass --no-verify, which
// skips pre-commit and commit-msg only, and it checks files out.
const UPDATE_HOOKS = ['prepare-commit-msg', 'post-commit', 'post-index-change', 'reference-transaction', 'pre-auto-gc', 'post-checkout'];

/** The first of `names` that git in `wt` would run, wherever the project keeps its hooks, or null. */
async function hookIn(wt: string, names: string[]): Promise<string | null> {
  const folder = (await git(wt, ['rev-parse', '--git-path', 'hooks']))?.trim();
  if (!folder) throw new AgentSessionError(500, `git could not read ${wt}`);
  return names.find((name) => ['', '.exe'].some((ext) => existsSync(join(resolve(wt, folder), name + ext)))) ?? null;
}

function requireWorktreeLink(wt: string, projectCwd: string): void {
  if (!worktreeLinkIntact(wt, projectCwd)) {
    throw new AgentSessionError(409, `The .git file of ${wt} doesn't point where git put it, so nothing runs there. Tell your user`);
  }
}

/**
 * Refuses a Codex session's update when git would run a hook for it, as a commit is: with a relative
 * `core.hooksPath` (Husky's) the hooks are files of the worktree, which the session writes.
 */
export async function refuseUpdateHooks(branch: Pick<TrackBranch, 'worktreePath' | 'projectCwd'>): Promise<void> {
  requireWorktreeLink(branch.worktreePath, branch.projectCwd);
  const hook = await hookIn(branch.worktreePath, UPDATE_HOOKS);
  if (hook) {
    throw new AgentSessionError(
      409,
      `This project has a git hook (${hook}) that would run here, outside a Codex sandbox, so claude-remote does not update for you. Nothing was changed. Ask the session that started you, or your user, to update the track`
    );
  }
}

/** What a stopped git leaves: with it there, every later commit in `wt` fails. The project's lock is held, and git is gone. */
async function clearIndexLock(wt: string): Promise<void> {
  const lock = (await git(wt, ['rev-parse', '--git-path', 'index.lock']))?.trim();
  if (lock) rmSync(resolve(wt, lock), { force: true });
}

function filesOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new AgentSessionError(400, 'Name the files to commit, one by one');
  if (value.length > MAX_COMMIT_FILES) throw new AgentSessionError(400, `At most ${MAX_COMMIT_FILES} files in one commit`);
  if (value.some((f) => typeof f !== 'string' || !f.trim())) throw new AgentSessionError(400, 'files must be paths inside the worktree');
  return [...new Set((value as string[]).map((f) => f.replace(/\\/g, '/').replace(/^(\.\/)+/, '')))];
}

export async function commitForCodex(
  deps: CommitDeps,
  callerId: string,
  body: { files?: unknown; message?: unknown }
): Promise<{ sha: string; files: string[] }> {
  const caller = deps.getSession(callerId);
  if (!caller) throw new AgentSessionError(401, 'The calling session no longer exists');
  if (agentKindOf(caller) !== 'codex' || !caller.spawnedBy) {
    throw new AgentSessionError(403, 'Only a Codex session that another session started commits this way; use git');
  }
  if (caller.access === 'read') throw new AgentSessionError(403, 'A read-only peer does not commit');
  const branch = deps.trackBranchFor(caller.cwd);
  if (!branch) throw new AgentSessionError(400, "This session isn't in a track's worktree");
  const files = filesOf(body.files);
  if (typeof body.message !== 'string' || !body.message.trim()) throw new AgentSessionError(400, 'The commit message is empty');
  if (body.message.length > MAX_COMMIT_MESSAGE) throw new AgentSessionError(413, 'The commit message is too long');
  const message = body.message;
  const wt = branch.worktreePath;

  const missing: string[] = [];
  for (const file of files) {
    const path = resolveInWorktree(wt, file);
    // The first part only: `.git` is git's own there, and any deeper one git refuses itself.
    if (!path || /^\.git(\/|$)/i.test(file)) throw new AgentSessionError(400, `${file} is not a file inside the worktree`);
    if (!existsSync(path)) missing.push(file);
    // A folder would take everything under it, `.` the whole worktree.
    else if (!statSync(path).isFile()) throw new AgentSessionError(400, `${file} is a folder: name its files one by one`);
  }

  return withProjectLock(branch.projectCwd, `committing on "${branch.trackName}"`, async () => {
    requireWorktreeLink(wt, branch.projectCwd);
    if (await mergeInProgress(wt)) throw new AgentSessionError(409, mergeInProgressMessage(wt, 'commit'));
    const hook = await hookIn(wt, COMMIT_HOOKS);
    if (hook) {
      throw new AgentSessionError(
        409,
        `This project has a git hook (${hook}) that would run here, outside your sandbox, so claude-remote does not commit for you. Leave the files uncommitted and ask the session that started you to commit them`
      );
    }
    if (missing.length > 0) {
      // Deleted files: only ones git has, each by its own name, never a deleted folder's.
      const known = new Set((await git(wt, ['--literal-pathspecs', 'ls-files', '-z', '--', ...missing]))?.split('\0'));
      const unknown = missing.find((f) => !known.has(f));
      if (unknown) throw new AgentSessionError(400, `${unknown} does not exist, and git has no such file to delete`);
    }
    const timeoutMs = deps.timeoutMs ?? COMMIT_TIMEOUT_MS;
    const headOf = async () => (await git(wt, ['rev-parse', 'HEAD']))?.trim();
    const before = await headOf();
    const add = await runGit(wt, ['--literal-pathspecs', 'add', '-A', '--', ...files], { timeoutMs });
    const commit = add.ok ? await runGit(wt, ['--literal-pathspecs', 'commit', '-q', '-F', '-', '--only', '--', ...files], { input: message, timeoutMs }) : add;
    if (commit.timedOut) await clearIndexLock(wt);
    // One stopped after its commit was made, in git's own clean-up, did commit.
    if (!commit.ok && !(commit.timedOut && before && (await headOf()) !== before)) {
      // Back out of the index: this session can't, and the next commit would carry them.
      await runGit(wt, ['--literal-pathspecs', 'reset', '-q', '--', ...files]);
      if (commit.timedOut) {
        throw new AgentSessionError(504, `Nothing was committed: ${commit.stderr}. It may have been waiting for a passphrase to sign with: tell your user`);
      }
      const why = `${commit.stderr}\n${commit.stdout}`.trim().slice(0, 2000);
      throw new AgentSessionError(409, why || 'Nothing to commit in those files');
    }
    const sha = (await git(wt, ['rev-parse', '--short', 'HEAD']))?.trim() ?? '';
    logger.info({ callerId, track: branch.trackName, sha, files: files.length }, 'codex-commit: committed');
    return { sha, files };
  });
}
