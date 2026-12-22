import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';

/** The working-directory suggestions: claude-remote's own folders are never among them. */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-recent-paths-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

let rows: { cwd: string; lastAccessedAt: string }[] = [];
vi.mock('../src/server/db/queries.js', () => ({ getRecentCwds: () => rows }));
// No transcripts: the DB rows are the only source, and ~/.claude is never read.
vi.mock('../src/server/accounts.js', () => ({ allProjectsDirs: () => [] }));

const { loadConfig } = await import('../src/server/config.js');
const { getRecentPaths } = await import('../src/server/sessions/recent-paths.js');
loadConfig();

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

// Each test runs past the last one's cache.
let clock = Date.UTC(2030, 0, 1);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime((clock += 60_000));
});
afterEach(() => {
  vi.useRealTimers();
});

/** A `.git` file, as git writes one for a worktree or a submodule. */
function linkGit(dir: string, gitdir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.git'), `gitdir: ${gitdir.replace(/\\/g, '/')}\n`);
}

describe('getRecentPaths', () => {
  it('leaves out worktrees and factory task folders, without spending the limit on them', () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
    const project = join(dataDir, 'my-project');
    mkdirSync(project, { recursive: true });
    // More internal folders than the list holds, all newer than the project.
    rows = [
      { cwd: join(dataDir, 'factory', 'intake'), lastAccessedAt: at(59) },
      { cwd: join(dataDir, 'worktrees', 'tracks', 'abc123'), lastAccessedAt: at(58) },
      ...Array.from({ length: 20 }, (_, i) => ({
        cwd: join(dataDir, 'worktrees', `factory-f-${i}`),
        lastAccessedAt: at(30 + i),
      })),
      { cwd: project, lastAccessedAt: at(1) },
    ];

    expect(getRecentPaths().map((p) => p.cwd)).toEqual([project]);
  });

  it('leaves out scratchpad factory folders, other data folders’ worktrees and removed agent worktrees', () => {
    const project = join(dataDir, 'my-project');
    mkdirSync(project, { recursive: true });
    rows = [
      join(tmpdir(), 'claude', 's', '653527246481', 'scratchpad', 'data', 'factory', 'intake'),
      join(homedir(), '.claude-remote', 'worktrees', 'tracks', 'gone'),
      join(dataDir, 'prompts', 'abc'),
      join(project, '.claude', 'worktrees', 'gone'),
      project,
    ].map((cwd) => ({ cwd, lastAccessedAt: new Date(0).toISOString() }));

    expect(getRecentPaths().map((p) => p.cwd)).toEqual([project]);
  });

  it('leaves out .tmp folders a program ran claude in, without spending the limit on them', () => {
    const project = join(dataDir, 'my-project');
    // Still on disk, so the deleted-folder rule isn't what drops them.
    const temps = [
      join(dataDir, '.tmp3nHXKu'),
      join(dataDir, '.tmpYu8Hy9', 'workspace'),
      ...Array.from({ length: 20 }, (_, i) => join(dataDir, `.tmpRun${i}`)),
    ];
    // Only the leading `.tmp` marks one.
    const lookalike = join(dataDir, 'site.tmp');
    for (const dir of [project, lookalike, ...temps]) mkdirSync(dir, { recursive: true });
    rows = [
      ...temps.map((cwd) => ({ cwd, lastAccessedAt: new Date(Date.UTC(2026, 0, 2)).toISOString() })),
      { cwd: project, lastAccessedAt: new Date(1000).toISOString() },
      { cwd: lookalike, lastAccessedAt: new Date(0).toISOString() },
    ];

    expect(getRecentPaths().map((p) => p.cwd)).toEqual([project, lookalike]);
  });

  it('counts a linked worktree as its main checkout, ranked by the newest use', () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
    const repo = join(dataDir, 'repo');
    const other = join(dataDir, 'other');
    const nested = join(repo, '.claude', 'worktrees', 'x');
    const sibling = join(dataDir, 'repo-feature');
    mkdirSync(join(repo, '.git'), { recursive: true });
    linkGit(nested, join(repo, '.git', 'worktrees', 'x'));
    linkGit(sibling, join(repo, '.git', 'worktrees', 'repo-feature'));
    mkdirSync(join(sibling, 'src'));
    mkdirSync(other);
    // Used only through its worktrees: it must not disappear.
    rows = [
      { cwd: join(sibling, 'src'), lastAccessedAt: at(9) },
      { cwd: other, lastAccessedAt: at(5) },
      { cwd: nested, lastAccessedAt: at(3) },
    ];

    expect(getRecentPaths()).toEqual([
      { cwd: repo, lastUsed: Date.parse(at(9)) },
      { cwd: other, lastUsed: Date.parse(at(5)) },
    ]);
  });

  it('leaves out network and device paths, without spending the limit on them', () => {
    const project = join(dataDir, 'my-project');
    const network = ['\\\\host\\share\\proj', '//host/share/other', '\\\\?\\C:\\proj'];
    rows = [
      ...network,
      ...Array.from({ length: 20 }, (_, i) => `\\\\host\\share\\p${i}`),
    ].map((cwd) => ({ cwd, lastAccessedAt: new Date(Date.UTC(2026, 0, 2)).toISOString() }));
    rows.push({ cwd: project, lastAccessedAt: new Date(0).toISOString() });

    expect(getRecentPaths().map((p) => p.cwd)).toEqual([project]);
  });

  it('leaves out deleted folders, without spending the limit on them', () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
    const kept = join(dataDir, 'kept');
    const file = join(dataDir, 'now-a-file');
    mkdirSync(kept, { recursive: true });
    writeFileSync(file, 'x');
    // More deleted folders than the list holds, all newer than the one still there.
    rows = [
      ...Array.from({ length: 20 }, (_, i) => ({
        cwd: join(dataDir, `deleted-${i}`),
        lastAccessedAt: at(30 + i),
      })),
      { cwd: file, lastAccessedAt: at(20) },
      { cwd: kept, lastAccessedAt: at(1) },
    ];

    expect(getRecentPaths().map((p) => p.cwd)).toEqual([kept]);
  });

  it('lists a submodule, and never follows a network gitdir', () => {
    const submodule = join(dataDir, 'super', 'lib');
    const remote = join(dataDir, 'remote-worktree');
    linkGit(submodule, join(dataDir, 'super', '.git', 'modules', 'lib'));
    linkGit(remote, '//evil-host/share/.git/worktrees/x');
    rows = [submodule, remote].map((cwd) => ({ cwd, lastAccessedAt: new Date(0).toISOString() }));

    expect(getRecentPaths().map((p) => p.cwd)).toEqual([submodule, remote]);
  });

  it('leaves out mktemp folders directly under the temp folder, without spending the limit on them', () => {
    const made = Array.from({ length: 21 }, () => mkdtempSync(join(tmpdir(), 'tmp.')));
    // Still on disk, so the deleted-folder rule isn't what drops them.
    const inside = join(made[0], 'workspace');
    // Only the folder directly under the temp folder counts, and only with the dot.
    const nested = join(dataDir, 'tmp.notes');
    const dotless = mkdtempSync(join(tmpdir(), 'tmp-project-'));
    for (const dir of [inside, nested]) mkdirSync(dir, { recursive: true });
    rows = [
      ...[inside, ...made].map((cwd) => ({ cwd, lastAccessedAt: new Date(2000).toISOString() })),
      { cwd: nested, lastAccessedAt: new Date(1000).toISOString() },
      { cwd: dotless, lastAccessedAt: new Date(0).toISOString() },
    ];

    try {
      expect(getRecentPaths().map((p) => p.cwd)).toEqual([nested, dotless]);
    } finally {
      for (const dir of [...made, dotless]) rmSync(dir, { recursive: true, force: true });
    }
  });
});
