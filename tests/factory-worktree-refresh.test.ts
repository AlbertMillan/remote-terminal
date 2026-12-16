import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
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

function commitFile(cwd: string, name: string, content: string): void {
  writeFileSync(join(cwd, name), content);
  git(cwd, 'add', name);
  git(cwd, 'commit', '-q', '-m', name);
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

const head = (cwd: string) => git(cwd, 'rev-parse', 'HEAD');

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

    // Lane and track callers go to createWorktree directly, and get what they asked for.
    const created = await createWorktree(t.cwd, t.id, 'x', { path: t.path, branch: 'track/t', base: 'main' });
    expect(created.branch).toBe('track/t');

    writeFileSync(join(gitDir, 'HEAD'), `${sha}\n`);
    await expect(t.prepare()).rejects.toThrow(/is on no readable branch/);
  });

  it('fast-forwards to the saved base once the blocker merged, whatever main has checked out', async () => {
    const t = claimed();
    commitFile(t.cwd, 'blocker.txt', 'done\n');
    const tip = head(t.cwd);
    git(t.cwd, 'checkout', '-q', '-b', 'elsewhere', 'HEAD~1');
    const wt = await t.prepare();
    expect(wt.baseBranch).toBe('main');
    expect(head(t.path)).toBe(tip);
    expect(existsSync(join(t.path, 'blocker.txt'))).toBe(true);
    expect(installDependencies).not.toHaveBeenCalled();
  });

  it('refreshes an item of a branched track from the track’s branch', async () => {
    const t = claimed(undefined, 'track/t');
    commitFile(t.cwd, 'blocker.txt', 'done\n');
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
    const t = claimed();
    const before = head(t.path);
    commitFile(t.cwd, 'blocker.txt', 'done\n');
    writeFileSync(join(t.path, 'wip.txt'), 'half\n');
    await t.prepare();
    expect(head(t.path)).toBe(before);
    expect(readFileSync(join(t.path, 'wip.txt'), 'utf-8')).toBe('half\n');
  });

  it('leaves a branch with its own commits exactly as it is', async () => {
    const t = claimed();
    commitFile(t.path, 'mine.txt', 'mine\n');
    const before = head(t.path);
    commitFile(t.cwd, 'blocker.txt', 'done\n');
    await t.prepare();
    expect(head(t.path)).toBe(before);
    expect(existsSync(join(t.path, 'blocker.txt'))).toBe(false);
  });

  it('moves nothing when git status cannot be read', async () => {
    const t = claimed();
    const before = head(t.path);
    commitFile(t.cwd, 'blocker.txt', 'done\n');
    // A corrupt index fails `git status` while refs stay readable.
    const gitDir = readFileSync(join(t.path, '.git'), 'utf-8').replace(/^gitdir:\s*/, '').trim();
    writeFileSync(join(gitDir, 'index'), 'not an index');
    const touched = vi.fn();
    expect(await fastForwardToBase(t.path, 'main', ['blocker.txt'], touched)).toBe(false);
    expect(touched).not.toHaveBeenCalled();
    expect(head(t.path)).toBe(before);
  });

  it('skips the fast-forward when the stale marker cannot be written, and awaits an async beforeTouching', async () => {
    const t = claimed({ 'package-lock.json': '{}\n' });
    const before = head(t.path);
    commitFile(t.cwd, 'package-lock.json', '{ "changed": true }\n');
    // A directory where the marker file belongs makes the real write fail.
    const gitDir = readFileSync(join(t.path, '.git'), 'utf-8').replace(/^gitdir:\s*/, '').trim();
    const marker = join(gitDir, 'claude-remote-install-incomplete');
    mkdirSync(marker);
    const paths = ['package-lock.json'];
    expect(await fastForwardToBase(t.path, 'main', paths, () => markInstallStale(t.path))).toBe(false);
    expect(head(t.path)).toBe(before);

    let headWhenDone = '';
    const slow = async (): Promise<void> => {
      await new Promise((r) => setImmediate(r));
      headWhenDone = head(t.path);
    };
    expect(await fastForwardToBase(t.path, 'main', paths, slow)).toBe(true);
    expect(headWhenDone).toBe(before);
    expect(head(t.path)).toBe(head(t.cwd));
  });

  it('reinstalls over an existing node_modules when the lockfile moved, and retries after a failure', async () => {
    const t = claimed({ 'package-lock.json': '{}\n' });
    mkdirSync(join(t.path, 'node_modules'));
    commitFile(t.cwd, 'package-lock.json', '{ "changed": true }\n');
    installDependencies.mockResolvedValue({ ran: true, ok: false, detail: 'ERESOLVE' });
    await expect(t.prepare()).rejects.toThrow(/Installing dependencies failed: ERESOLVE/);
    expect(head(t.path)).toBe(head(t.cwd));

    // Nothing left to fast-forward: the retry comes from the recorded marker.
    mkdirSync(join(t.path, 'node_modules'), { recursive: true });
    installDependencies.mockClear();
    await expect(t.prepare()).rejects.toThrow(/Installing dependencies failed/);
    expect(installDependencies).toHaveBeenCalledTimes(1);
  });
});
