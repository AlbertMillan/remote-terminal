import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * The factory's real EngineDeps (factory/deps.ts, f-uwj3b0): the pieces the
 * engine tests replace with fakes. Worktree creation and dependency installs
 * are mocked; the ledger and the project lock are real.
 */

const { installDependencies, needsInstall, getRunState, runGit, git } = vi.hoisted(() => ({
  installDependencies: vi.fn(),
  needsInstall: vi.fn(),
  getRunState: vi.fn(),
  runGit: vi.fn(),
  git: vi.fn(),
}));
vi.mock('../src/server/factory/run-state.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/server/factory/run-state.js')>()),
  getRunState,
}));
vi.mock('../src/server/utils/git.js', async (importActual) => {
  const actual = await importActual<typeof import('../src/server/utils/git.js')>();
  runGit.mockImplementation(actual.runGit);
  git.mockImplementation(actual.git);
  return { ...actual, runGit, git };
});
vi.mock('../src/server/projects/project-deps.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/server/projects/project-deps.js')>()),
  installDependencies,
  needsInstall,
}));
vi.mock('../src/server/worktrees/worktree.js', async (importActual) => ({
  ...(await importActual<typeof import('../src/server/worktrees/worktree.js')>()),
  createWorktree: vi.fn(async (_cwd: string, _id: string, _title: string, target: { path: string; branch: string }) => ({
    path: target.path,
    branch: target.branch,
    baseBranch: 'main',
    initialisedRepo: false,
  })),
  branchExists: vi.fn(async () => true),
  fastForwardToBase: vi.fn(async () => {}),
}));

const dataDir = makeTmpDataDir('factory-deps');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const { chooseItemBranch, defaultEngineDeps, unitTokens } = await import('../src/server/factory/deps.js');
const { ProjectBusyError, withProjectLock } = await import('../src/server/projects/project-lock.js');

const PROJECT = 'C:\\projects\\alpha';

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => closeDatabase());
beforeEach(() => {
  installDependencies.mockReset();
  needsInstall.mockReset();
  getDatabase().exec('DELETE FROM usage_messages');
});

const unit = {
  projectCwd: PROJECT,
  unitId: 'f-aaa111',
  trackName: 'Inbox',
  isTrack: false,
  featureIds: ['f-aaa111'],
};

describe('prepareWorktree', () => {
  it('installs a new worktree’s dependencies from its lockfile, with the run’s signal', async () => {
    needsInstall.mockReturnValue(true);
    installDependencies.mockResolvedValue({ ran: true, ok: true, detail: 'npm ci' });
    const signal = new AbortController().signal;
    const wt = await defaultEngineDeps().prepareWorktree(unit, 'Do the thing', signal);
    expect(wt.branch).toBe('factory/do-the-thing-f-aaa111');
    expect(installDependencies).toHaveBeenCalledWith(wt.path, signal);
  });

  it('fails the run when the install fails, rather than verifying against no node_modules', async () => {
    needsInstall.mockReturnValue(true);
    installDependencies.mockResolvedValue({ ran: true, ok: false, detail: 'ERESOLVE' });
    await expect(defaultEngineDeps().prepareWorktree(unit, 'x', new AbortController().signal)).rejects.toThrow(
      /Installing dependencies failed: ERESOLVE/
    );
  });

  it('does not reinstall a worktree that already has its dependencies', async () => {
    needsInstall.mockReturnValue(false);
    await defaultEngineDeps().prepareWorktree(unit, 'x', new AbortController().signal);
    expect(installDependencies).not.toHaveBeenCalled();
  });

  it('reads the run state once for both the saved branch and the saved base', async () => {
    needsInstall.mockReturnValue(false);
    const branch = 'factory/lane-2-fix-f-aaa111';
    getRunState.mockClear();
    getRunState.mockReturnValue({ branch, baseBranch: 'develop' });
    runGit.mockResolvedValueOnce({ ok: true, stdout: `refs/heads/${branch}\n`, stderr: '' });
    git.mockResolvedValueOnce('');
    const { createWorktree } = await import('../src/server/worktrees/worktree.js');
    const wt = await defaultEngineDeps().prepareWorktree(unit, 'Renamed since', new AbortController().signal);
    expect(wt.branch).toBe(branch);
    expect(vi.mocked(createWorktree).mock.lastCall?.[3]).toMatchObject({ branch, base: 'develop' });
    expect(git).toHaveBeenLastCalledWith(PROJECT, ['worktree', 'prune']);
    expect(getRunState).toHaveBeenCalledTimes(1);
    getRunState.mockReset();
  });
});

describe('chooseItemBranch (the branch of a loose item whose folder is gone)', () => {
  const id = 'f-aaa111';
  const lane = `factory/lane-1-t-${id}`;
  const x = `factory/x-${id}`;
  const y = `factory/y-${id}`;
  const choose = (branches: string[], saved: string | null, named = x) => chooseItemBranch(branches, id, saved, 't', named);

  it('takes the saved branch while it exists and is the item’s', () => {
    expect(choose([x, y], y)).toBe(y);
    expect(choose([x], y)).toBe(x);
    expect(choose([x, 'factory/z-f-bbb222'], 'factory/z-f-bbb222')).toBe(x);
  });

  it('takes the only branch named for the item, or none', () => {
    expect(choose(['main', 'factory/z-f-bbb222', x], null)).toBe(x);
    expect(choose(['main', 'factory/z-f-bbb222'], null)).toBeNull();
  });

  it('refuses to guess between several, naming them', () => {
    expect(() => choose([x, y], null)).toThrow(`(${x}, ${y})`);
    expect(() => choose([x, y], 'factory/gone-f-aaa111')).toThrow(`(${x}, ${y})`);
  });

  it('never picks a lane’s branch that is not the saved one', () => {
    expect(choose([lane], null)).toBeNull();
    expect(choose([lane], null, lane)).toBeNull();
    expect(choose([lane, x], null)).toBe(x);
    expect(choose([lane, x], x)).toBe(x);
    // Nor one of a lane whose track has been renamed since.
    expect(choose([`factory/lane-1-old-name-${id}`], null)).toBeNull();
    // A title that merely starts with "lane" is an ordinary item.
    expect(choose([`factory/lane-ordering-${id}`], null)).toBe(`factory/lane-ordering-${id}`);
  });

  it('picks the branch of an item titled "Lane 2 fix", by its saved name or its title', () => {
    const own = `factory/lane-2-fix-${id}`;
    expect(choose([own], own)).toBe(own);
    expect(choose([own], null, own)).toBe(own);
    expect(choose([own, lane], own)).toBe(own);
  });

  it('picks the saved branch of an item titled "Lane 1 t", named exactly like a lane of its track', () => {
    expect(choose([lane], lane, lane)).toBe(lane);
    // The saved name is enough: the title may have changed since.
    expect(choose([lane], lane)).toBe(lane);
    expect(choose([lane, x], lane)).toBe(lane);
  });
});

describe('tickFeature', () => {
  it('never waits on the project lock: a held lock throws ProjectBusyError at once', async () => {
    let release!: () => void;
    const held = withProjectLock(PROJECT, 'Land', () => new Promise<void>((r) => (release = r)));
    const started = Date.now();
    await expect(defaultEngineDeps().tickFeature(PROJECT, join(dataDir, 'wt'), 'f-aaa111')).rejects.toBeInstanceOf(
      ProjectBusyError
    );
    expect(Date.now() - started).toBeLessThan(1000);
    release();
    await held;
  });
});

describe('unitTokens (the runaway guard’s count)', () => {
  it('counts input, output and cache writes, never cache reads', () => {
    const insert = getDatabase().prepare(
      `INSERT INTO usage_messages (message_id, session_id, project_cwd, job_id, model, ts, input_tokens,
         output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens)
       VALUES (?, 's', ?, ?, 'claude-opus-5-5', '2026-11-26T10:00:00Z', ?, ?, ?, ?, ?)`
    );
    insert.run('m1', PROJECT, 'factory:abc:f-aaa111', 100, 200, 5_000_000, 30, 40);
    insert.run('m2', PROJECT, 'factory:abc:f-aaa111', 1, 2, 9_000_000, 3, 4);
    insert.run('m3', PROJECT, 'factory:abc:other', 1000, 1000, 0, 0, 0);
    expect(unitTokens('factory:abc:f-aaa111')).toBe(100 + 200 + 30 + 40 + 1 + 2 + 3 + 4);
    expect(unitTokens('factory:abc:none')).toBe(0);
  });
});
