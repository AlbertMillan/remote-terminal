import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';
import { testRepo } from './helpers/test-repo.js';

// Each test is a few dozen git processes: 3-13 s on a slow or busy Windows machine.
vi.setConfig({ testTimeout: 60_000 });

/**
 * prepareWorktree on a loose item's reused worktree: fast-forwarded to its base
 * once the base has moved on (a blocker merged), and left alone otherwise. Real
 * git and a real createWorktree; only the install itself is mocked.
 */

const { installDependencies } = vi.hoisted(() => ({ installDependencies: vi.fn() }));
vi.mock('../src/server/projects/project-deps.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/server/projects/project-deps.js')>()),
  installDependencies,
}));

const dataDir = makeTmpDataDir('factory-refresh');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const { defaultEngineDeps } = await import('../src/server/factory/deps.js');
const { ensureRunState, saveRunState } = await import('../src/server/factory/run-state.js');
const { createWorktree, fastForwardToBase } = await import('../src/server/worktrees/worktree.js');
const { markInstallStale } = await import('../src/server/projects/project-deps.js');
const { pathKey } = await import('../src/server/utils/paths.js');

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => closeDatabase());
beforeEach(() => {
  installDependencies.mockReset();
  installDependencies.mockResolvedValue({ ran: true, ok: true, detail: 'npm ci' });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();

/** Commit `name` with `content`: one process for a file the repo already has (none is ignored here), two for a new one. */
function commitFile(cwd: string, name: string, content: string): void {
  const tracked = existsSync(join(cwd, name));
  writeFileSync(join(cwd, name), content);
  if (!tracked) git(cwd, 'add', name);
  git(cwd, 'commit', '-q', '-m', name, ...(tracked ? ['--', name] : []));
}

let n = 0;

/** A project with a loose item whose factory worktree was made at `base`'s first commit. */
function claimed(files: Record<string, string> = { 'a.txt': 'a\n' }, base = 'main') {
  const id = `f-ref${++n}`;
  const cwd = join(dataDir, `project-${n}`);
  testRepo(cwd, { '.gitignore': 'node_modules\n', ...files });
  if (base !== 'main') git(cwd, 'checkout', '-q', '-b', base);
  const path = join(dataDir, 'worktrees', `factory-${id}`);
  mkdirSync(join(dataDir, 'worktrees'), { recursive: true });
  git(cwd, 'worktree', 'add', '-q', '-b', `factory/x-${id}`, path, base);
  ensureRunState(cwd, id);
  saveRunState(cwd, id, { worktreePath: path, branch: `factory/x-${id}`, baseBranch: base });
  const unit = { projectCwd: cwd, unitId: id, trackName: 'Inbox', isTrack: false, featureIds: [id] };
  const prepare = (title = 'x') => defaultEngineDeps().prepareWorktree(unit, title, new AbortController().signal);
  return { id, cwd, path, prepare };
}

/** A repository's or worktree's git dir, read from disk. */
function gitDirOf(dir: string): string {
  const dotGit = join(dir, '.git');
  if (statSync(dotGit).isDirectory()) return dotGit;
  return resolve(dir, readFileSync(dotGit, 'utf-8').replace(/^gitdir:\s*/, '').trim());
}

/** The checked-out commit, without `git rev-parse`: these repos' refs are loose, and every process counts. */
const head = (cwd: string): string => {
  const gitDir = gitDirOf(cwd);
  const value = readFileSync(join(gitDir, 'HEAD'), 'utf-8').trim();
  if (!value.startsWith('ref: ')) return value;
  const commondir = join(gitDir, 'commondir');
  const common = existsSync(commondir) ? resolve(gitDir, readFileSync(commondir, 'utf-8').trim()) : gitDir;
  return readFileSync(join(common, value.slice(5)), 'utf-8').trim();
};

/** Put a repository's HEAD on a new branch at `sha`, without `git checkout`; its files stay as they are. */
function pointAt(cwd: string, branch: string, sha: string): void {
  writeFileSync(join(cwd, '.git', 'refs', 'heads', branch), `${sha}\n`);
  writeFileSync(join(cwd, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
}

let shared: ReturnType<typeof claimed> | undefined;

/**
 * One claimed item whose base has since moved its lockfile, shared by the tests that
 * assert its worktree is left where it is. A test that changes anything in it puts that back.
 */
function behind(): ReturnType<typeof claimed> {
  if (!shared) {
    shared = claimed({ 'package-lock.json': '{}\n' });
    commitFile(shared.cwd, 'package-lock.json', '{ "changed": true }\n');
  }
  return shared;
}

describe('prepareWorktree on a requeued item', () => {
  it('reports a reused worktree’s own branch, whatever the title, and refuses any other', async () => {
    const t = claimed();
    const wt = await t.prepare('Renamed since the first claim');
    expect(wt.branch).toBe(`factory/x-${t.id}`);

    // HEAD written directly: a checkout per case would put this file over the process limit.
    const gitDir = readFileSync(join(t.path, '.git'), 'utf-8').replace(/^gitdir:\s*/, '').trim();
    const sha = head(t.cwd);
    for (const other of ['main', 'factory/x-f-someoneelse']) {
      if (other !== 'main') writeFileSync(join(t.cwd, '.git', 'refs', 'heads', ...other.split('/')), `${sha}\n`);
      writeFileSync(join(gitDir, 'HEAD'), `ref: refs/heads/${other}\n`);
      await expect(t.prepare()).rejects.toThrow(`is on "${other}", not this item's`);
    }

    writeFileSync(join(gitDir, 'HEAD'), `${sha}\n`);
    await expect(t.prepare()).rejects.toThrow(/is on no readable branch/);
  });

  it('recreates a folder deleted by hand on its branch, fast-forwarded to the saved base once the blocker merged', async () => {
    const t = claimed();
    // Deleted by hand: git still has the worktree registered, with the branch checked out in it.
    rmSync(t.path, { recursive: true });
    const start = head(t.cwd);
    // The blocker's change to a file the repo has: one commit process, where a new file takes two.
    commitFile(t.cwd, 'a.txt', 'done\n');
    const tip = head(t.cwd);
    // The main checkout on another branch, written directly: every process counts.
    pointAt(t.cwd, 'elsewhere', start);
    const wt = await t.prepare();
    expect(wt).toEqual({ path: t.path, branch: `factory/x-${t.id}`, baseBranch: 'main' });
    expect(head(t.path)).toBe(tip);
    expect(readFileSync(join(t.path, 'a.txt'), 'utf-8')).toBe('done\n');
    expect(installDependencies).not.toHaveBeenCalled();
  });

  it('refreshes an item of a branched track from the track’s branch', async () => {
    const t = claimed(undefined, 'track/t');
    commitFile(t.cwd, 'a.txt', 'done\n');
    getDatabase()
      .prepare(
        `INSERT INTO track_branches (id, project_key, project_cwd, track_name, branch, worktree_path, base_branch, created_at)
         VALUES ('t1', ?, ?, 'Inbox', 'track/t', ?, 'main', '2026-12-16')`
      )
      .run(pathKey(t.cwd), t.cwd, t.cwd);
    const wt = await t.prepare();
    expect(wt.baseBranch).toBe('track/t');
    expect(head(t.path)).toBe(head(t.cwd));
  });

  it('leaves a dirty worktree exactly as it is', async () => {
    const t = behind();
    const before = head(t.path);
    const wip = join(t.path, 'wip.txt');
    writeFileSync(wip, 'half\n');
    try {
      await t.prepare();
      expect(head(t.path)).toBe(before);
      expect(readFileSync(wip, 'utf-8')).toBe('half\n');
    } finally {
      rmSync(wip);
    }
  });

  it('checks out the old branch after a rename, its own commits unmoved by a diverged base', async () => {
    const t = behind();
    const start = head(t.path);
    commitFile(t.path, 'mine.txt', 'mine\n');
    try {
      const before = head(t.path);
      rmSync(t.path, { recursive: true });
      const wt = await t.prepare('Renamed since the first claim');
      expect(wt.branch).toBe(`factory/x-${t.id}`);
      expect(readdirSync(join(t.cwd, '.git', 'refs', 'heads', 'factory'))).toEqual([`x-${t.id}`]);
      expect(head(t.path)).toBe(before);
      expect(readFileSync(join(t.path, 'mine.txt'), 'utf-8')).toBe('mine\n');
      expect(readFileSync(join(t.path, 'package-lock.json'), 'utf-8')).toBe('{}\n');
    } finally {
      git(t.path, 'reset', '-q', '--hard', start);
    }
  });

  it('moves nothing when git status cannot be read', async () => {
    const t = behind();
    const before = head(t.path);
    // A corrupt index fails `git status` while refs stay readable.
    const index = join(gitDirOf(t.path), 'index');
    const intact = readFileSync(index);
    writeFileSync(index, 'not an index');
    try {
      const touched = vi.fn();
      expect(await fastForwardToBase(t.path, 'main', ['package-lock.json'], touched)).toBe(false);
      expect(touched).not.toHaveBeenCalled();
      expect(head(t.path)).toBe(before);
    } finally {
      writeFileSync(index, intact);
    }
  });

  it('leaves a detached HEAD where it is', async () => {
    const t = behind();
    const before = head(t.path);
    const headFile = join(gitDirOf(t.path), 'HEAD');
    const onBranch = readFileSync(headFile, 'utf-8');
    writeFileSync(headFile, `${before}\n`);
    try {
      const touched = vi.fn();
      expect(await fastForwardToBase(t.path, 'main', ['package-lock.json'], touched)).toBe(false);
      expect(touched).not.toHaveBeenCalled();
      expect(head(t.path)).toBe(before);
    } finally {
      writeFileSync(headFile, onBranch);
    }
  });

  it('skips the fast-forward when the stale marker cannot be written', async () => {
    const t = behind();
    const before = head(t.path);
    // A directory where the marker file belongs makes the real write fail.
    const marker = join(gitDirOf(t.path), 'claude-remote-install-incomplete');
    mkdirSync(marker);
    try {
      const mark = vi.fn(() => markInstallStale(t.path));
      expect(await fastForwardToBase(t.path, 'main', ['package-lock.json'], mark)).toBe(false);
      expect(mark).toHaveBeenCalledTimes(1);
      expect(head(t.path)).toBe(before);
    } finally {
      rmSync(marker, { recursive: true });
    }
  });

  it('awaits an async beforeTouching before it fast-forwards', async () => {
    const t = behind();
    const before = head(t.path);
    let headWhenDone = '';
    const slow = async (): Promise<void> => {
      await new Promise((r) => setImmediate(r));
      headWhenDone = head(t.path);
    };
    try {
      expect(await fastForwardToBase(t.path, 'main', ['package-lock.json'], slow)).toBe(true);
      expect(headWhenDone).toBe(before);
      expect(head(t.path)).toBe(head(t.cwd));
    } finally {
      git(t.path, 'reset', '-q', '--hard', before);
    }
  });

  it('reinstalls over an existing node_modules when the lockfile moved, and retries after a failure', async () => {
    const t = claimed({ 'package-lock.json': '{}\n' });
    mkdirSync(join(t.path, 'node_modules'));
    commitFile(t.cwd, 'package-lock.json', '{ "changed": true }\n');
    // With the folder present too, the target is the saved base, whatever main has checked out.
    const tip = head(t.cwd);
    pointAt(t.cwd, 'elsewhere', head(t.path));
    installDependencies.mockResolvedValue({ ran: true, ok: false, detail: 'ERESOLVE' });
    await expect(t.prepare()).rejects.toThrow(/Installing dependencies failed: ERESOLVE/);
    expect(head(t.path)).toBe(tip);

    // Nothing left to fast-forward: the retry comes from the recorded marker.
    mkdirSync(join(t.path, 'node_modules'), { recursive: true });
    installDependencies.mockClear();
    await expect(t.prepare()).rejects.toThrow(/Installing dependencies failed/);
    expect(installDependencies).toHaveBeenCalledTimes(1);
  });
});

describe('createWorktree on an existing folder', () => {
  // Lane and track callers go to createWorktree directly, past prepareWorktree's branch check.
  it('reports the branch the caller asked for, whatever the folder has checked out', async () => {
    const t = behind();
    const created = await createWorktree(t.cwd, t.id, 'x', { path: t.path, branch: 'track/t', base: 'main' });
    expect(created).toMatchObject({ path: t.path, branch: 'track/t', baseBranch: 'main' });
  });
});
