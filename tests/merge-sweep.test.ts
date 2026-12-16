import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { branchedTrack } from './helpers/branched-track.js';
import { testRepo } from './helpers/test-repo.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

/** The sweep of parked session-land entries (merge-sweep.ts) against real repositories. */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-merge-sweep-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const { insertMerge, updateMerge, getMerge } = await import('../src/server/factory/merge-queue-store.js');
const { sweepParkedLands, kickBoardSweep, resetBoardSweeps, BOARD_SWEEP_INTERVAL_MS } = await import('../src/server/factory/merge-sweep.js');
const { pathKey } = await import('../src/server/utils/paths.js');
const { factoryEvents } = await import('../src/server/factory/events.js');

const DOC = `## Track: Alpha
- [ ] \`f-aaaaaa\` First step
`;

let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function commitFile(cwd: string, rel: string, content: string): void {
  writeFileSync(join(cwd, rel), content);
  git(cwd, 'add', '--', rel);
  git(cwd, 'commit', '-q', '-m', `add ${rel}`);
}

type Track = Awaited<ReturnType<typeof branchedTrack>>;

function parkedLand(track: Track, status: 'parked' | 'queued' | 'holding' | 'running' | 'merged' = 'parked', kind: 'session-land' | 'item' | 'track' = 'session-land') {
  const record = insertMerge({
    projectCwd: repo,
    kind,
    branch: track.branch,
    worktreePath: track.worktreePath,
    baseBranch: track.baseBranch,
    featureIds: [],
    trackName: track.trackName,
  });
  updateMerge(record.id, { status });
  return record.id;
}

beforeAll(() => {
  loadConfig();
  initDatabase();
});

afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  getDatabase().exec('DELETE FROM track_branches; DELETE FROM factory_merges');
  repo = mkdtempSync(join(tmpdir(), 'cr-merge-sweep-repo-'));
  testRepo(repo, { 'PROJECT.md': DOC });
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('sweepParkedLands: drops', () => {
  it('drops a Land whose track has no unlanded row, and emits a change', async () => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    commitFile(track.worktreePath, 'a.ts', 'a\n');
    const id = parkedLand(track);
    getDatabase().exec('DELETE FROM track_branches');
    const changed = vi.fn();
    const off = factoryEvents.onChange(changed);
    expect(await sweepParkedLands(repo)).toBe(1);
    off();
    expect(getMerge(id)).toBeNull();
    expect(changed).toHaveBeenCalled();
  });

  it('drops a Land of a track that was re-branched under another branch', async () => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    commitFile(track.worktreePath, 'a.ts', 'a\n');
    const id = parkedLand(track);
    getDatabase().prepare('UPDATE track_branches SET branch = ?').run('track/other');
    expect(await sweepParkedLands()).toBe(1);
    expect(getMerge(id)).toBeNull();
  });

  it('drops a Land whose branch no longer exists', async () => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    const id = parkedLand(track);
    git(repo, 'worktree', 'remove', '--force', track.worktreePath);
    git(repo, 'branch', '-D', track.branch);
    expect(await sweepParkedLands(repo)).toBe(1);
    expect(getMerge(id)).toBeNull();
  });

  it('drops a Land whose branch is in main when its worktree holds no code (planning files do not count)', async () => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    writeFileSync(join(track.worktreePath, 'PROJECT.md'), `${DOC}\n- [ ] \`f-bbbbbb\` Extra\n`);
    const id = parkedLand(track);
    expect(await sweepParkedLands(repo)).toBe(1);
    expect(getMerge(id)).toBeNull();
  });
});

describe('sweepParkedLands: keeps', () => {
  it('keeps a Land whose branch has commits not in main', async () => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    commitFile(track.worktreePath, 'a.ts', 'a\n');
    const id = parkedLand(track);
    expect(await sweepParkedLands(repo)).toBe(0);
    expect(getMerge(id)?.status).toBe('parked');
  });

  it('keeps a Land whose branch is in main but whose worktree has uncommitted code', async () => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    writeFileSync(join(track.worktreePath, 'wip.ts'), 'typing\n');
    const id = parkedLand(track);
    expect(await sweepParkedLands(repo)).toBe(0);
    expect(getMerge(id)?.status).toBe('parked');
  });

  it('keeps a Land when git cannot be read (project folder missing) while the track row exists', async () => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    const id = parkedLand(track);
    const lost = `${repo}-gone`;
    getDatabase().prepare('UPDATE factory_merges SET project_cwd = ?, project_key = ?').run(lost, pathKey(lost));
    getDatabase().prepare('UPDATE track_branches SET project_cwd = ?, project_key = ?').run(lost, pathKey(lost));
    expect(await sweepParkedLands()).toBe(0);
    expect(getMerge(id)?.status).toBe('parked');
  });

  it('drops a Land with an unreadable folder when the database shows its track gone', async () => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    const id = parkedLand(track);
    getDatabase().exec('DELETE FROM track_branches');
    getDatabase().prepare('UPDATE factory_merges SET project_cwd = ?, project_key = ?').run(`${repo}-gone`, pathKey(`${repo}-gone`));
    expect(await sweepParkedLands()).toBe(1);
    expect(getMerge(id)).toBeNull();
  });

  it.each(['queued', 'holding', 'running', 'merged'] as const)('never deletes a %s entry', async (status) => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    getDatabase().exec('DELETE FROM track_branches');
    const id = parkedLand(track, status);
    expect(await sweepParkedLands(repo)).toBe(0);
    expect(getMerge(id)?.status).toBe(status);
  });

  it.each(['item', 'track'] as const)('never touches a parked %s entry', async (kind) => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    getDatabase().exec('DELETE FROM track_branches');
    const id = parkedLand(track, 'parked', kind);
    expect(await sweepParkedLands(repo)).toBe(0);
    expect(getMerge(id)?.status).toBe('parked');
  });

  it('does not delete an entry requeued while the sweep was reading git', async () => {
    const track = await branchedTrack({ cwd: repo }, 'Alpha');
    const id = parkedLand(track);
    getDatabase().exec('DELETE FROM track_branches');
    const sweeping = sweepParkedLands(repo);
    updateMerge(id, { status: 'queued' }); // synchronous, before the sweep's first await resolves
    expect(await sweeping).toBe(0);
    expect(getMerge(id)?.status).toBe('queued');
  });
});

describe('kickBoardSweep: the board load', () => {
  /** A parked Land of a track with no row: the sweep drops it from the database alone, no git. */
  function goneLand(): string {
    const record = insertMerge({
      projectCwd: repo,
      kind: 'session-land',
      branch: 'track/gone',
      worktreePath: join(repo, 'gone'),
      baseBranch: 'main',
      featureIds: [],
      trackName: 'Gone',
    });
    updateMerge(record.id, { status: 'parked' });
    return record.id;
  }

  beforeEach(() => resetBoardSweeps());

  it('shares a running sweep instead of starting a second', async () => {
    goneLand();
    const first = kickBoardSweep(repo, 0);
    expect(first).not.toBeNull();
    expect(kickBoardSweep(repo, 0)).toBe(first);
    expect(await first).toBe(1);
  });

  it('starts no other sweep of the same scope within the interval, and one after it', async () => {
    expect(await kickBoardSweep(repo, 0)).toBe(0);
    const id = goneLand();
    expect(kickBoardSweep(repo, BOARD_SWEEP_INTERVAL_MS - 1)).toBeNull();
    expect(getMerge(id)?.status).toBe('parked');
    expect(await kickBoardSweep(repo, BOARD_SWEEP_INTERVAL_MS)).toBe(1);
    expect(getMerge(id)).toBeNull();
  });

  it('throttles each scope on its own', async () => {
    expect(await kickBoardSweep(repo, 0)).toBe(0);
    goneLand();
    expect(await kickBoardSweep(undefined, 1)).toBe(1);
  });
});
