import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * The New Session folder field (project/new-session-folder-picker.md): completion, project
 * search, and creating a missing folder, all held inside a stand-in home folder. Nothing
 * here reads the real home folder or ~/.claude.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-folder-picker-'));
const home = join(dataDir, 'home');
const projects = join(home, 'NodeProjects');
const outside = join(dataDir, 'outside');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, sessions: { defaultCwd: projects } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

let recent: { cwd: string; lastUsed: number }[] = [];
let discovered: { cwd: string; lastActivity: string | null }[] = [];
let registered: { cwd: string }[] = [];
// The network-path tests run the real discovery, over stand-in session rows and no transcripts.
let realDiscovery = false;
let rows: { cwd: string; lastAccessedAt: string }[] = [];
// How often the known-project walk ran, and which paths it resolved.
let discoveries = 0;
const resolved: string[] = [];
vi.mock('../src/server/sessions/recent-paths.js', () => ({ getRecentPaths: () => recent }));
vi.mock('../src/server/projects/project-discovery.js', async (orig) => {
  const real = await orig<typeof import('../src/server/projects/project-discovery.js')>();
  return {
    ...real,
    discoverProjects: () => {
      discoveries++;
      return realDiscovery ? real.discoverProjects({ force: true }) : discovered;
    },
  };
});
vi.mock('../src/server/db/queries.js', async (orig) => ({
  ...(await orig<typeof import('../src/server/db/queries.js')>()),
  getRecentCwds: () => rows,
}));
vi.mock('../src/server/accounts.js', async (orig) => ({
  ...(await orig<typeof import('../src/server/accounts.js')>()),
  allProjectsDirs: () => [],
}));
vi.mock('../src/server/projects/registry.js', async (orig) => ({
  ...(await orig<typeof import('../src/server/projects/registry.js')>()),
  loadRegistry: () => ({ projects: registered, splitChildren: [], favorites: [] }),
}));
// The real `projectRoot`, watched: it reads the disk synchronously, so a search limits its calls.
// One mock feeds both `resolved` and `rootSpy`: a second vi.mock of the same module replaces the first.
const rootSpy = vi.hoisted(() => vi.fn<(cwd: string) => void>());
vi.mock('../src/server/sessions/project-root.js', async (orig) => {
  const real = await orig<typeof import('../src/server/sessions/project-root.js')>();
  return {
    ...real,
    projectRoot: (cwd: string) => {
      resolved.push(cwd);
      rootSpy(cwd);
      return real.projectRoot(cwd);
    },
  };
});
// Which paths reached the disk: a refused path must reach none. `touched` holds the
// fs/promises calls, `touchedSync` the synchronous ones.
const { touched, touchedSync, watch } = vi.hoisted(() => {
  const watch =
    (into: string[]) =>
    <F>(fn: F): F =>
      ((p: unknown, ...rest: unknown[]) => {
        into.push(String(p));
        return (fn as (...args: unknown[]) => unknown)(p, ...rest);
      }) as F;
  return { touched: [] as string[], touchedSync: [] as string[], watch };
});
vi.mock('fs/promises', async (orig) => {
  const real = await orig<typeof import('fs/promises')>();
  const w = watch(touched);
  return { ...real, stat: w(real.stat), realpath: w(real.realpath), readdir: w(real.readdir) };
});
vi.mock('fs', async (orig) => {
  const real = await orig<typeof import('fs')>();
  const w = watch(touchedSync);
  return {
    ...real,
    accessSync: w(real.accessSync),
    existsSync: w(real.existsSync),
    lstatSync: w(real.lstatSync),
    openSync: w(real.openSync),
    readdirSync: w(real.readdirSync),
    readFileSync: w(real.readFileSync),
    realpathSync: w(real.realpathSync),
    statSync: w(real.statSync),
  };
});

const { loadConfig, getConfig } = await import('../src/server/config.js');
const picker = await import('../src/server/sessions/folder-picker.js');
const discovery = await import('../src/server/projects/project-discovery.js');
const workspace = await import('../src/server/projects/workspace.js');
const { projectRoot } = await import('../src/server/sessions/project-root.js');
loadConfig();

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  mkdirSync(join(projects, 'market-analyzer', '.git'), { recursive: true });
  mkdirSync(join(projects, 'Market-Analyzer-client'), { recursive: true });
  mkdirSync(join(projects, 'mcps'), { recursive: true });
  mkdirSync(join(projects, '.hidden-thing'), { recursive: true });
  writeFileSync(join(projects, 'market-analyzer', 'PROJECT.md'), '# x\n');
  writeFileSync(join(projects, 'notes.txt'), 'a file');
  mkdirSync(outside, { recursive: true });
  recent = [];
  discovered = [];
  registered = [];
  realDiscovery = false;
  rows = [];
  discoveries = 0;
  resolved.length = 0;
  touched.length = 0;
  touchedSync.length = 0;
  rootSpy.mockClear();
  picker.resetFolderCaches();
});

describe('checkLexically', () => {
  it.each([
    ['\\\\host\\share\\x', 'Network'],
    ['//host/share', 'Network'],
    ['~/NodeProjects/../../x', '".."'],
    ['~/.ssh/keys', '.ssh'],
    ['~/AppData/Local/x', 'AppData'],
    ['~/NodeProjects/a:b', 'not a valid folder name'],
    ['~/NodeProjects/con', 'not a valid folder name'],
    ['~/NodeProjects/trailing.', 'not a valid folder name'],
  ])('refuses %s', (input, reason) => {
    const r = picker.checkLexically(input, home);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(reason);
  });

  it('refuses a path outside the home folder', () => {
    const r = picker.checkLexically(outside, home);
    expect(r).toMatchObject({ ok: false });
  });

  it('reads ~ as the home folder and a relative path as under the default folder', () => {
    expect(picker.checkLexically('~/NodeProjects/a/b', home)).toEqual({ ok: true, path: join(projects, 'a', 'b') });
    expect(picker.checkLexically('steam', home)).toEqual({ ok: true, path: join(projects, 'steam') });
    expect(picker.checkLexically('~\\NodeProjects\\c', home)).toEqual({ ok: true, path: join(projects, 'c') });
  });
});

describe('checkFolder', () => {
  it('names the default folder for an empty field', async () => {
    expect(await picker.checkFolder('', home)).toEqual({ kind: 'empty', path: projects, display: '~/NodeProjects' });
  });

  it('touches no filesystem for a network path', async () => {
    const v = await picker.checkFolder('\\\\evil-host\\share\\x', home);
    expect(v.kind).toBe('refused');
    expect(touched).toEqual([]);
  });

  it('knows an existing folder and its project', async () => {
    expect(await picker.checkFolder('~/NodeProjects/market-analyzer', home)).toMatchObject({
      kind: 'exists',
      project: 'market-analyzer',
    });
    expect(await picker.checkFolder('~/NodeProjects/mcps', home)).toMatchObject({ kind: 'exists', project: null });
  });

  it('lists every missing level, outermost first', async () => {
    expect(await picker.checkFolder('~/NodeProjects/games/recipe-scaler', home)).toMatchObject({
      kind: 'creatable',
      existing: projects,
      create: ['games', 'recipe-scaler'],
      display: '~/NodeProjects/games/recipe-scaler',
    });
  });

  it('refuses a path through a file', async () => {
    expect((await picker.checkFolder('~/NodeProjects/notes.txt/x', home)).kind).toBe('refused');
  });

  it('refuses a junction under home that leads outside it', async () => {
    symlinkSync(outside, join(projects, 'escape'), 'junction');
    const v = await picker.checkFolder('~/NodeProjects/escape/new', home);
    expect(v).toMatchObject({ kind: 'refused' });
    if (v.kind === 'refused') expect(v.reason).toContain('outside your user folder');
  });
});

describe('existing folders open wherever they are', () => {
  // The user-folder rules are for creating: a track worktree lives under ~/.claude-remote.
  it.each([
    ['a track worktree under a hidden folder', () => join(home, '.claude-remote', 'worktrees', 'tracks', 'abc')],
    ['a folder under AppData', () => join(home, 'AppData', 'Local', 'proj')],
    ['a folder outside the home folder', () => outside],
  ])('%s', async (_label, at) => {
    const path = at();
    mkdirSync(path, { recursive: true });
    expect(await picker.checkFolder(path, home)).toMatchObject({ kind: 'exists', path });
    expect(await picker.createFolder(path, { git: true, projectDoc: true }, home)).toBe(path);
    expect(existsSync(join(path, '.git'))).toBe(false);
  });

  it('still refuses to create a folder under a hidden one that exists', async () => {
    mkdirSync(join(home, '.claude-remote'), { recursive: true });
    expect((await picker.checkFolder('~/.claude-remote/new', home)).kind).toBe('refused');
  });

  it('opens a junction that exists, wherever it leads', async () => {
    symlinkSync(outside, join(projects, 'escape'), 'junction');
    expect((await picker.checkFolder('~/NodeProjects/escape', home)).kind).toBe('exists');
  });

  it('still refuses a network path that might exist, before any disk access', async () => {
    expect((await picker.checkFolder('\\\\server\\share', home)).kind).toBe('refused');
    expect(touched).toEqual([]);
  });
});

describe('createFolder', () => {
  it('makes every level, then git and a starter PROJECT.md', async () => {
    const path = await picker.createFolder('~/NodeProjects/games/recipe-scaler', { git: true, projectDoc: true }, home);
    expect(path).toBe(join(projects, 'games', 'recipe-scaler'));
    expect(existsSync(join(path, '.git'))).toBe(true);
    const doc = readFileSync(join(path, 'PROJECT.md'), 'utf8');
    expect(doc).toContain('name: recipe-scaler');
    expect(doc).toContain('status: active');
    expect(existsSync(join(projects, 'games', '.git'))).toBe(false);
  });

  it('leaves out what was not asked for', async () => {
    const path = await picker.createFolder('~/NodeProjects/plain', { git: false, projectDoc: false }, home);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(path, '.git'))).toBe(false);
    expect(existsSync(join(path, 'PROJECT.md'))).toBe(false);
  });

  it('opens an existing folder without changing it', async () => {
    const path = await picker.createFolder('~/NodeProjects/mcps', { git: true, projectDoc: true }, home);
    expect(path).toBe(join(projects, 'mcps'));
    expect(existsSync(join(path, '.git'))).toBe(false);
    expect(existsSync(join(path, 'PROJECT.md'))).toBe(false);
  });

  it('refuses, and creates nothing, outside the home folder', async () => {
    const target = join(outside, 'new');
    await expect(picker.createFolder(target, { git: true, projectDoc: true }, home)).rejects.toThrow(
      picker.FolderRefusedError
    );
    expect(existsSync(target)).toBe(false);
  });
});

describe('completeFolder', () => {
  it('lists the folders under the typed parent, case aside, hidden ones never', async () => {
    const c = await picker.completeFolder('~/NodeProjects/ma', home);
    expect(c.mode).toBe('path');
    expect(c.items.map((i) => i.name)).toEqual(['market-analyzer', 'Market-Analyzer-client']);
    expect(c.items[0]).toMatchObject({ git: true, projectDoc: true, display: '~/NodeProjects/market-analyzer' });
    const all = await picker.completeFolder('~/NodeProjects/', home);
    expect(all.items.map((i) => i.name)).not.toContain('.hidden-thing');
    expect(all.items.map((i) => i.name)).not.toContain('notes.txt');
  });

  it('ranks recently used folders first', async () => {
    recent = [{ cwd: join(projects, 'Market-Analyzer-client'), lastUsed: 5 }];
    const c = await picker.completeFolder('~/NodeProjects/ma', home);
    expect(c.items.map((i) => i.name)).toEqual(['Market-Analyzer-client', 'market-analyzer']);
    expect(c.items[0].recent).toBe(true);
  });

  it('never lists AppData, a link, or a file', async () => {
    mkdirSync(join(home, 'AppData'), { recursive: true });
    symlinkSync(outside, join(home, 'linked'), 'junction');
    const names = (await picker.completeFolder('~/', home)).items.map((i) => i.name);
    expect(names).toEqual(['NodeProjects']);
  });

  it('lists nothing under a refused parent', async () => {
    expect((await picker.completeFolder('~/.ssh/', home)).items).toEqual([]);
    expect((await picker.completeFolder('~/AppData/', home)).items).toEqual([]);
  });

  it('searches known projects by name, and offers a new folder for the word', async () => {
    discovered = [
      { cwd: join(projects, 'market-analyzer'), lastActivity: '2026-01-02T00:00:00Z' },
      { cwd: join(projects, 'mcps'), lastActivity: '2026-01-01T00:00:00Z' },
    ];
    const c = await picker.completeFolder('ANALY', home);
    expect(c.mode).toBe('search');
    // The known project first; the default folder's other match after it.
    expect(c.items.map((i) => i.name)).toEqual(['market-analyzer', 'Market-Analyzer-client']);
    expect(c.newFolder).toEqual({ path: join(projects, 'ANALY'), display: '~/NodeProjects/ANALY' });
    expect(c.verdict.kind).toBe('creatable');
  });

  it('also finds folders in the default folder no session has run in, after known ones', async () => {
    discovered = [{ cwd: join(projects, 'Market-Analyzer-client'), lastActivity: '2026-01-02T00:00:00Z' }];
    const c = await picker.completeFolder('market', home);
    expect(c.items.map((i) => i.name)).toEqual(['Market-Analyzer-client', 'market-analyzer']);
    expect((await picker.completeFolder('hidden', home)).items).toEqual([]);
  });

  it('never offers a worktree or a factory task folder as a known project', async () => {
    const internal = [
      join(dataDir, 'worktrees', 'factory-f-abc123'),
      join(dataDir, 'worktrees', 'tracks', 'abc123'),
      join(dataDir, 'factory', 'intake'),
    ];
    // A sibling that only starts with the same letters is an ordinary project.
    const sibling = join(dataDir, 'factory-intake-notes');
    for (const dir of [...internal, sibling]) mkdirSync(dir, { recursive: true });
    discovered = [...internal, sibling].map((cwd) => ({ cwd, lastActivity: null }));

    expect((await picker.completeFolder('abc123', home)).items).toEqual([]);
    expect((await picker.completeFolder('intake', home)).items.map((i) => i.path)).toEqual([sibling]);
  });

  it('never offers a scratchpad factory folder as a known project', async () => {
    const intake = join(tmpdir(), 'claude', 's', '1', 'scratchpad', 'data', 'factory', 'intake');
    discovered = [{ cwd: intake, lastActivity: null }];
    expect((await picker.completeFolder('intake', home)).items).toEqual([]);
  });

  it('offers a worktree’s main checkout in its place, and never the worktree itself', async () => {
    const repo = join(projects, 'market-analyzer');
    const worktree = join(projects, 'market-analyzer-wt');
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`);
    discovered = [{ cwd: worktree, lastActivity: null }];

    const search = await picker.completeFolder('market', home);
    expect(search.items.map((i) => i.name)).toEqual(['market-analyzer', 'Market-Analyzer-client']);
    const typed = await picker.completeFolder('~/NodeProjects/market', home);
    expect(typed.items.map((i) => i.name)).toEqual(['market-analyzer', 'Market-Analyzer-client']);
    // Typed in full, it still opens.
    expect((await picker.checkFolder(worktree, home)).kind).toBe('exists');
  });

  describe('runs projectRoot only on folders that can be shown', () => {
    const numbered = (n: number) => `app-${String(n).padStart(2, '0')}`;
    const checked = () => rootSpy.mock.calls.map(([cwd]) => cwd);
    const makeApps = (count: number) => {
      // Newest name first, so an unsorted check would show.
      for (let n = count; n >= 1; n--) mkdirSync(join(projects, numbered(n)));
    };
    /** A linked worktree of market-analyzer, kept in the default folder. */
    const makeWorktree = (name: string) => {
      const path = join(projects, name);
      mkdirSync(path);
      const gitdir = join(projects, 'market-analyzer', '.git', 'worktrees', name);
      writeFileSync(join(path, '.git'), `gitdir: ${gitdir}\n`);
      return path;
    };

    it('not on a name without the query', async () => {
      const c = await picker.completeFolder('ANALY', home);
      expect(c.items.map((i) => i.name)).toEqual(['market-analyzer', 'Market-Analyzer-client']);
      expect(checked()).toEqual([join(projects, 'market-analyzer'), join(projects, 'Market-Analyzer-client')]);
    });

    it('not again on a folder already among the known projects', async () => {
      const known = join(projects, 'market-analyzer');
      discovered = [{ cwd: known, lastActivity: null }];
      await picker.completeFolder('market', home);
      // Once, as a known project; not a second time as a child of the default folder.
      expect(checked().filter((p) => p === known)).toHaveLength(1);
    });

    it('by name, and no further than fills the list', async () => {
      makeApps(25);
      const c = await picker.completeFolder('app-', home);
      const first20 = Array.from({ length: 20 }, (_, i) => numbered(i + 1));
      expect(c.items.map((i) => i.name)).toEqual(first20);
      expect(checked()).toEqual(first20.map((n) => join(projects, n)));
    });

    it('counts the known projects toward the limit', async () => {
      makeApps(25);
      discovered = [{ cwd: join(projects, numbered(25)), lastActivity: null }];
      const c = await picker.completeFolder('app-', home);
      const next19 = Array.from({ length: 19 }, (_, i) => numbered(i + 1));
      expect(c.items.map((i) => i.name)).toEqual([numbered(25), ...next19]);
      expect(checked()).toEqual([numbered(25), ...next19].map((n) => join(projects, n)));
    });

    it('gives a rejected folder’s place to a later match', async () => {
      const worktree = makeWorktree('app-00');
      makeApps(21);
      const c = await picker.completeFolder('app-', home);
      expect(c.items.map((i) => i.name)).toEqual(Array.from({ length: 20 }, (_, i) => numbered(i + 1)));
      expect(checked()).toContain(worktree);
      expect(checked()).not.toContain(join(projects, numbered(21)));
    });
  });

  it('offers no new folder for a name that exists', async () => {
    const c = await picker.completeFolder('mcps', home);
    expect(c.newFolder).toBeNull();
    expect(c.verdict.kind).toBe('exists');
  });

  it('names the home folder and the default folder for the client', async () => {
    const c = await picker.completeFolder('', home);
    expect(c.home).toBe(home);
    expect(c.defaultDisplay).toBe('~/NodeProjects');
    expect(c.verdict.kind).toBe('empty');
  });
});

describe('network paths in the suggestions', () => {
  const unc = ['\\\\evil-host\\share\\proj', '//evil-host/share/proj', '\\\\?\\UNC\\evil-host\\share\\proj'];
  const device = '\\\\?\\C:\\evil-host\\proj';
  const network = [...unc, device];
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const reached = () => [...touched, ...touchedSync].filter((p) => p.includes('evil-host'));

  it('lists none in an empty field, touches none, and spends no slot on them', async () => {
    const local = ['market-analyzer', 'Market-Analyzer-client', 'mcps'].map((n) => join(projects, n));
    recent = [...Array.from({ length: 3 }, () => network).flat(), ...local].map((cwd, i) => ({
      cwd,
      lastUsed: 100 - i,
    }));
    const c = await picker.completeFolder('', home);
    expect(c.items.map((i) => i.path)).toEqual(local);
    expect(c.items[0]).toMatchObject({ git: true, projectDoc: true });
    expect(reached()).toEqual([]);
    // The watch is live: the local folders did go through it.
    expect(touchedSync).toContain(local[0]);
  });

  it('searches past them without touching any, discovery included', async () => {
    realDiscovery = true;
    // More than the search list holds, all used more recently than the local project.
    const many = Array.from({ length: 24 }, (_, i) => `\\\\evil-host\\share\\proj-${i}`);
    rows = [...network, ...many].map((cwd) => ({ cwd, lastAccessedAt: at(30) }));
    rows.push({ cwd: join(projects, 'market-analyzer'), lastAccessedAt: at(1) });
    registered = network.map((cwd) => ({ cwd }));
    recent = network.map((cwd) => ({ cwd, lastUsed: 5 }));

    expect((await picker.completeFolder('proj', home)).items).toEqual([]);
    const c = await picker.completeFolder('a', home);
    expect(c.items.map((i) => i.name)).toContain('market-analyzer');
    expect(c.items.filter((i) => i.path.includes('evil-host'))).toEqual([]);
    expect(reached()).toEqual([]);
  });

  it('keeps the ones past sessions ran in off both boards, touching none', () => {
    realDiscovery = true;
    const local = join(projects, 'market-analyzer');
    rows = [...network, local].map((cwd) => ({ cwd, lastAccessedAt: at(1) }));
    discovery.invalidateProjectCache();

    expect(workspace.getWorkspaceBoard().map((p) => p.cwd)).toEqual([local]);
    expect(workspace.listBoardCwds()).toEqual([local]);
    expect(workspace.findWorkspaceProject(unc[0])).toBeNull();
    expect(discovery.getProjectBoard().map((p) => p.cwd)).toEqual([local]);
    expect(discovery.findProjectByCwd(unc[0])).toBeUndefined();
    expect(reached()).toEqual([]);
    expect(touchedSync).toContain(join(local, 'PROJECT.md'));
  });

  it('still discovers the ones projects.json covers', () => {
    realDiscovery = true;
    const own = '\\\\my-nas\\code\\app';
    const under = `${own}\\sub`;
    registered = [{ cwd: own }];
    rows = [own, under, '\\\\my-nas\\code\\app-other', unc[0]].map((cwd) => ({ cwd, lastAccessedAt: at(1) }));

    // Only the names: reading `hasLog` would reach for the host.
    expect(discovery.discoverProjects().map((p) => p.cwd)).toEqual([own, under]);
  });

  it('leaves discovery’s other callers the same hasLog', () => {
    realDiscovery = true;
    const logged = join(projects, 'market-analyzer');
    writeFileSync(join(logged, 'SESSION-LOG.md'), '# log\n');
    rows = [logged, join(projects, 'mcps')].map((cwd) => ({ cwd, lastAccessedAt: at(1) }));

    const found = discovery.discoverProjects();
    expect(Object.fromEntries(found.map((p) => [p.name, p.hasLog]))).toEqual({ 'market-analyzer': true, mcps: false });
    // It survives serialising, as a plain field would.
    expect(JSON.parse(JSON.stringify(found))[0]).toHaveProperty('hasLog');
  });
});

describe('the known-project cache', () => {
  // Outside the default folder, so only the known-project walk ever offers these.
  const elsewhere = join(home, 'elsewhere');
  const alpha = join(elsewhere, 'alpha-app');
  const beta = join(elsewhere, 'beta-app');
  const names = async (q: string) => (await picker.completeFolder(q, home)).items.map((i) => i.name);

  beforeEach(() => {
    mkdirSync(alpha, { recursive: true });
    mkdirSync(beta, { recursive: true });
    discovered = [{ cwd: alpha, lastActivity: null }];
    recent = [{ cwd: beta, lastUsed: 1 }];
    // Only the clock: the search's own filesystem promises stay real.
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves the known projects once for several queries', async () => {
    expect(await names('alpha')).toEqual(['alpha-app']);
    expect(discoveries).toBe(1);
    expect(resolved).toContain(alpha);
    resolved.length = 0;

    // A different query, filtered from the same list.
    expect(await names('beta')).toEqual(['beta-app']);
    expect(discoveries).toBe(1);
    expect(resolved).not.toContain(alpha);
    expect(resolved).not.toContain(beta);
  });

  it('rebuilds the list once the lifetime is over', async () => {
    expect(await names('app')).toEqual(['beta-app', 'alpha-app']);
    const gamma = join(elsewhere, 'gamma-app');
    mkdirSync(gamma);
    discovered = [...discovered, { cwd: gamma, lastActivity: null }];

    vi.advanceTimersByTime(4_999);
    expect(await names('gamma')).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(await names('gamma')).toEqual(['gamma-app']);
    expect(discoveries).toBe(2);
  });

  it('never offers a folder deleted while the list is cached', async () => {
    expect(await names('alpha')).toEqual(['alpha-app']);
    rmSync(alpha, { recursive: true });
    expect(await names('alpha')).toEqual([]);
    expect(discoveries).toBe(1);
  });
});

describe('projectRoot', () => {
  const repo = join(projects, 'market-analyzer');
  const worktree = join(projects, 'market-analyzer-wt');

  beforeEach(() => {
    mkdirSync(worktree);
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`);
  });

  it('walks up to the nearest .git, past levels that have none or do not exist', () => {
    mkdirSync(join(worktree, 'src', 'deep'), { recursive: true });
    expect(projectRoot(join(worktree, 'src', 'deep'))).toBe(repo);
    expect(projectRoot(join(worktree, 'gone', 'deeper'))).toBe(repo);
  });

  it('lets a repository inside a worktree be its own project', () => {
    const nested = join(worktree, 'vendor');
    mkdirSync(join(nested, '.git'), { recursive: true });
    expect(projectRoot(nested)).toBe(nested);
  });

  it('keeps a path with no .git anywhere above it', () => {
    expect(projectRoot(join(projects, 'mcps'))).toBe(join(projects, 'mcps'));
  });
});

describe('defaultCwd', () => {
  it('falls back to the home folder when the configured one is missing', () => {
    rmSync(projects, { recursive: true, force: true });
    expect(picker.defaultCwd(home)).toBe(home);
  });

  it.each(['\\\\host\\share\\projects', '//host/share/projects'])('falls back to the home folder for a network path %s, touching nothing', (unc) => {
    const sessions = getConfig().sessions as { defaultCwd?: string };
    const before = sessions.defaultCwd;
    sessions.defaultCwd = unc;
    try {
      expect(picker.defaultCwd(home)).toBe(home);
      expect(touchedSync.filter((p) => p.startsWith('\\\\') || p.startsWith('//'))).toEqual([]);
    } finally {
      sessions.defaultCwd = before;
    }
  });
});
