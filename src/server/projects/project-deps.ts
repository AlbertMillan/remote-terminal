import { spawn } from 'child_process';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { rm } from 'fs/promises';
import { join, resolve } from 'path';
import { killTree } from '../agent/claude-run.js';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';

const logger = createLogger('project-deps');

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_CHARS = 600;
/** Output kept while the install runs; only the tail is ever reported. */
const KEEP_CHARS = 64 * 1024;

export interface InstallResult {
  /** False when the project has no lockfile, or `node_modules` was already there and complete. */
  ran: boolean;
  ok: boolean;
  detail: string;
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_OUTPUT_CHARS ? `…${trimmed.slice(-MAX_OUTPUT_CHARS)}` : trimmed;
}

/** Every lockfile installCommandFor() knows: a change to one means `node_modules` is stale. */
export const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];

/**
 * The install command the project's lockfile asks for, or null with none.
 *
 * Frozen installs only: a worktree must get exactly what its branch locked,
 * and an install that rewrites the lockfile would show up in the branch's diff.
 */
export function installCommandFor(cwd: string): string | null {
  if (existsSync(join(cwd, 'package-lock.json'))) return 'npm ci --prefer-offline --no-audit --no-fund';
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm install --frozen-lockfile --prefer-offline';
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn install --frozen-lockfile --prefer-offline';
  return null;
}

const INCOMPLETE_MARKER = 'claude-remote-install-incomplete';

/**
 * Where an install that never finished is recorded: in the checkout's git
 * directory (`.git`, or `.git/worktrees/<name>` for a worktree), so it never
 * shows in `git status`, and outside `node_modules`, which `npm ci` deletes
 * first. Null outside a git checkout: there, a partial folder goes unnoticed,
 * as before.
 */
function incompleteMarker(cwd: string): string | null {
  const dotGit = join(cwd, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return join(dotGit, INCOMPLETE_MARKER);
    const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf-8'))?.[1]?.trim();
    return gitdir ? join(resolve(cwd, gitdir), INCOMPLETE_MARKER) : null;
  } catch {
    return null;
  }
}

/**
 * Record that `cwd`'s `node_modules` is about to stop matching its lockfile, so
 * needsInstall() is true until an install succeeds. Written before the lockfile
 * changes: a run that dies between the change and the install still reinstalls.
 * Throws when the marker can't be written, unlike runInstall()'s own write: the
 * caller must then leave the lockfile as it is (fastForwardToBase() does).
 */
export function markInstallStale(cwd: string): void {
  const marker = incompleteMarker(cwd);
  if (marker) writeFileSync(marker, `${new Date().toISOString()} lockfile changed\n`);
}

/**
 * True when the project locks dependencies and `node_modules` is missing, or
 * is what an install left when it failed. A failed install over a folder in
 * use (a dev server or vitest holding files: EBUSY on Windows) can delete only
 * part of it, and a folder that merely exists would read as installed.
 */
export function needsInstall(cwd: string): boolean {
  if (installCommandFor(cwd) === null) return false;
  if (!existsSync(join(cwd, 'node_modules'))) return true;
  const marker = incompleteMarker(cwd);
  return marker !== null && existsSync(marker);
}

// One install per folder at a time. Two into one node_modules corrupt it, and
// a double-clicked Open session would otherwise start a second.
const inFlight = new Map<string, Promise<InstallResult>>();

/**
 * True while an install is writing into `cwd`. Land and Delete track refuse
 * then: their teardown would delete node_modules under a running npm, which
 * keeps writing into a folder git has already deregistered.
 */
export function isInstalling(cwd: string): boolean {
  return inFlight.has(pathKey(cwd));
}

/**
 * Install a worktree's own dependencies from its lockfile.
 *
 * Never links another checkout's `node_modules` in, as a fallback or
 * otherwise: `git worktree remove` on Windows deletes through a junction and
 * empties the target (docs/track-branches.md, "Dependencies"). A caller that
 * passes `signal` gets the whole process tree killed on abort, and the
 * promise settles only once it is dead, so a teardown that follows never
 * races npm writing into the folder.
 *
 * `refresh` installs over an existing `node_modules` too: after a merge
 * brought in a new lockfile, the folder exists but no longer matches it, and
 * needsInstall() only asks whether it exists.
 */
export function installDependencies(
  cwd: string,
  signal?: AbortSignal,
  options: { refresh?: boolean } = {}
): Promise<InstallResult> {
  const key = pathKey(cwd);
  const running = inFlight.get(key);
  if (running) return running;
  const started = runInstall(cwd, signal, options.refresh === true).finally(() => inFlight.delete(key));
  inFlight.set(key, started);
  return started;
}

async function runInstall(cwd: string, signal: AbortSignal | undefined, refresh: boolean): Promise<InstallResult> {
  if (refresh ? installCommandFor(cwd) === null : !needsInstall(cwd)) {
    return { ran: false, ok: true, detail: 'nothing to install' };
  }
  const command = installCommandFor(cwd) as string;
  const startedAt = Date.now();
  logger.info({ cwd, command }, 'installing dependencies');
  // Removed only once the install succeeds: anything else (a failure, a
  // timeout, the server dying mid-install) leaves needsInstall() true.
  const marker = incompleteMarker(cwd);
  if (marker) {
    try {
      writeFileSync(marker, `${new Date().toISOString()} ${command}\n`);
    } catch (error) {
      logger.warn({ cwd, code: (error as NodeJS.ErrnoException).code }, 'could not mark the install as under way');
    }
  }

  let output = '';
  let stopped: 'timeout' | 'aborted' | null = null;
  let killed: Promise<void> = Promise.resolve();
  const code = await new Promise<number | null>((done) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true });
    // Decoded per stream, so a character split across two chunks survives.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const keep = (chunk: string): void => {
      output = (output + chunk).slice(-KEEP_CHARS);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const stop = (why: 'timeout' | 'aborted'): void => {
      if (stopped) return;
      stopped = why;
      killed = killTree(child);
    };
    const timer = setTimeout(() => stop('timeout'), INSTALL_TIMEOUT_MS);
    const onAbort = (): void => stop('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    // Settles on whichever comes first. A process that never started may emit
    // 'error' with no 'close', and waiting on 'close' alone would then hang
    // this install, and every later one for the folder behind it, forever.
    let finished = false;
    const finish = (exitCode: number | null): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // The shell can close before taskkill reaches npm under it.
      void killed.then(() => done(exitCode));
    };
    child.on('error', (error) => {
      output += `\n${error.message}`;
      finish(null);
    });
    child.on('close', finish);
  });

  const seconds = Math.round((Date.now() - startedAt) / 1000);
  if (code === 0 && !stopped) {
    if (marker) rmSync(marker, { force: true });
    logger.info({ cwd, command, seconds }, 'dependencies installed');
    return { ran: true, ok: true, detail: `dependencies installed (${seconds}s)` };
  }

  // A half-written node_modules would read as installed to the next session
  // opened here, which then skips the install and fails its tests instead.
  // The marker covers a removal that fails partway (files held open).
  // rm removes a link itself, never what it points at; async, since a
  // partial install can be thousands of files and this runs on the event loop.
  try {
    await rm(join(cwd, 'node_modules'), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (error) {
    logger.warn({ cwd, code: (error as NodeJS.ErrnoException).code }, 'could not remove a partial node_modules');
  }
  const why =
    stopped === 'timeout'
      ? `timed out after ${INSTALL_TIMEOUT_MS / 60_000} minutes`
      : stopped === 'aborted'
        ? 'cancelled'
        : tail(output) || `exited with code ${code}`;
  logger.warn({ cwd, command, code, stopped, seconds }, 'dependency install failed');
  return { ran: true, ok: false, detail: `${command} failed: ${why}` };
}
