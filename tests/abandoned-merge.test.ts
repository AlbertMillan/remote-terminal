import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { branchedTrack } from './helpers/branched-track.js';
import { testRepo } from './helpers/test-repo.js';

// Real repositories: every git spawn costs ~50-100ms on Windows.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

/**
 * A track worktree left mid-merge by a session that is gone: Land and the
 * factory's merge queue set it aside instead of waiting for ever
 * (projects/abandoned-merge.ts), against real repositories.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-abandoned-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const { landTrack } = await import('../src/server/projects/track-land-core.js');
const { updateTrackFromMain, continueTrackUpdate } = await import('../src/server/projects/track-update.js');
const { ABANDONED_MERGE_QUIET_MS, releaseAbandonedMerge } = await import('../src/server/projects/abandoned-merge.js');
const queue = await import('../src/server/factory/merge-queue.js');
const store = await import('../src/server/factory/store.js');
const { getMerge } = await import('../src/server/factory/merge-queue-store.js');

const DOC = `## Track: Alpha
- [ ] \`f-aaaaaa\` First step
`;

let repo: string;
let scratch: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function commitFile(cwd: string, rel: string, content: string): void {
  writeFileSync(join(cwd, rel), content);
  git(cwd, 'add', '--', rel);
  git(cwd, 'commit', '-q', '-m', `edit ${rel}`);
}

const read = (cwd: string, rel: string) => readFileSync(join(cwd, rel), 'utf-8').replace(/\r\n/g, '\n');
const merging = (cwd: string) => spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd }).status === 0;
const project = () => ({ cwd: repo });
const landDeps = (sessions: { id: string; cwd: string }[] = []) => ({
  sessions,
  terminateSession: async () => true,
  removeSessions: async () => undefined,
});

/** Make everything the merge left look older than the quiet period. */
function leaveAlone(wt: string): void {
  const old = new Date(Date.now() - ABANDONED_MERGE_QUIET_MS - 60_000);
  const gitDir = git(wt, 'rev-parse', '--absolute-git-dir');
  const changed = git(wt, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all')
    .split('\n')
    .filter(Boolean)
    .map((line) => join(wt, line.replace(/^.{1,2} /, '').trim()));
  for (const path of [join(gitDir, 'MERGE_HEAD'), join(gitDir, 'index'), ...changed]) {
    if (existsSync(path)) utimesSync(path, old, old);
  }
}

/** A track whose Update conflicted and was left for its session, half resolved. */
async function midMerge() {
  const track = await branchedTrack(project(), 'Alpha');
  commitFile(track.worktreePath, 'shared.ts', 'one\nfrom the track\n');
  commitFile(repo, 'shared.ts', 'one\nfrom main\n');
  await updateTrackFromMain(project(), 'Alpha', { keepConflict: true });
  writeFileSync(join(track.worktreePath, 'notes.txt'), 'half-done\n');
  expect(merging(track.worktreePath)).toBe(true);
  return track;
}

const savedRefs = () => git(repo, 'for-each-ref', '--format=%(refname)', 'refs/claude-remote/abandoned-merges').split('\n').filter(Boolean);

beforeAll(() => {
  loadConfig();
  initDatabase();
});

afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  getDatabase().exec('DELETE FROM track_branches; DELETE FROM factory_merges; DELETE FROM factory_items');
  repo = mkdtempSync(join(tmpdir(), 'cr-abandoned-repo-'));
  scratch = mkdtempSync(join(tmpdir(), 'cr-abandoned-wt-'));
  testRepo(repo, { 'PROJECT.md': DOC, 'shared.ts': 'one\ntwo\n', 'other.ts': 'other\n', 'gone.ts': 'gone\n' });
});

afterEach(() => {
  queue.resetMergeQueue();
  rmSync(repo, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

describe('releaseAbandonedMerge', () => {
  it('saves the half-resolved worktree to a ref, then aborts the merge', async () => {
    const track = await midMerge();
    const wt = track.worktreePath;
    const head = git(wt, 'rev-parse', 'HEAD');
    const theirs = git(wt, 'rev-parse', 'MERGE_HEAD');
    leaveAlone(wt);

    const ref = await releaseAbandonedMerge(track, { sessionOpen: false });

    expect(savedRefs()).toEqual([ref]);
    expect(merging(wt)).toBe(false);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(head);
    expect(read(wt, 'shared.ts')).toBe('one\nfrom the track\n');
    expect(git(repo, 'show', `${ref}:shared.ts`)).toContain('<<<<<<<');
    expect(git(repo, 'show', `${ref}:notes.txt`)).toBe('half-done');
    expect(git(repo, 'rev-parse', `${ref}^1`, `${ref}^2`).split('\n')).toEqual([head, theirs]);

    await expect(continueTrackUpdate(project(), 'Alpha')).rejects.toMatchObject({
      message: expect.stringContaining(ref as string),
    });
  });

  it('aborts too when a resolution was edited again after it was staged', async () => {
    const track = await midMerge();
    const wt = track.worktreePath;
    writeFileSync(join(wt, 'shared.ts'), 'resolved\n');
    git(wt, 'add', 'shared.ts');
    writeFileSync(join(wt, 'shared.ts'), 'edited again\n');
    leaveAlone(wt);

    const ref = await releaseAbandonedMerge(track, { sessionOpen: false });

    expect(ref).not.toBeNull();
    expect(merging(wt)).toBe(false);
    expect(git(repo, 'show', `${ref}:shared.ts`)).toBe('edited again');
  });

  it('keeps untracked files and unrelated edits through the second try', async () => {
    const track = await midMerge();
    const wt = track.worktreePath;
    writeFileSync(join(wt, 'shared.ts'), 'resolved\n');
    git(wt, 'add', 'shared.ts');
    writeFileSync(join(wt, 'shared.ts'), 'edited again\n');
    writeFileSync(join(wt, 'other.ts'), 'unrelated edit\n');
    leaveAlone(wt);

    expect(await releaseAbandonedMerge(track, { sessionOpen: false })).not.toBeNull();

    expect(merging(wt)).toBe(false);
    expect(read(wt, 'shared.ts')).toBe('one\nfrom the track\n');
    expect(read(wt, 'notes.txt')).toBe('half-done\n');
    expect(read(wt, 'other.ts')).toBe('unrelated edit\n');
    await expect(landTrack(project(), 'Alpha', landDeps())).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining(savedRefs()[0]),
    });

    // Once what the merge left is gone, an unrelated file is not blamed on it.
    rmSync(join(wt, 'notes.txt'));
    git(wt, 'checkout', '--', 'other.ts');
    writeFileSync(join(wt, 'later.txt'), 'later\n');
    await expect(landTrack(project(), 'Alpha', landDeps())).rejects.toMatchObject({
      status: 409,
      message: expect.not.stringContaining('set aside'),
    });
  });

  it('leaves the index as it was when the second try fails too', async () => {
    commitFile(repo, 'added.ts', 'added\n');
    const track = await branchedTrack(project(), 'Alpha');
    const wt = track.worktreePath;
    commitFile(wt, 'shared.ts', 'one\nfrom the track\n');
    commitFile(repo, 'shared.ts', 'one\nfrom main\n');
    git(repo, 'rm', '-q', 'gone.ts');
    commitFile(repo, 'added.ts', 'added on main\n');
    await updateTrackFromMain(project(), 'Alpha', { keepConflict: true });
    // The abort would have to write gone.ts over this untracked one.
    writeFileSync(join(wt, 'gone.ts'), 'mine\n');
    writeFileSync(join(wt, 'added.ts'), 'edited after staging\n');
    const status = git(wt, '--no-optional-locks', 'status', '--porcelain');
    leaveAlone(wt);

    expect(await releaseAbandonedMerge(track, { sessionOpen: false })).toBeNull();

    expect(merging(wt)).toBe(true);
    expect(git(wt, '--no-optional-locks', 'status', '--porcelain')).toBe(status);
    expect(read(wt, 'gone.ts')).toBe('mine\n');
  });

  it('keeps no ref for an abort that fails, and tries again once something changes', async () => {
    const track = await branchedTrack(project(), 'Alpha');
    const wt = track.worktreePath;
    commitFile(wt, 'shared.ts', 'one\nfrom the track\n');
    commitFile(repo, 'shared.ts', 'one\nfrom main\n');
    git(repo, 'rm', '-q', 'gone.ts');
    git(repo, 'commit', '-q', '-m', 'drop gone.ts');
    await updateTrackFromMain(project(), 'Alpha', { keepConflict: true });
    // In the way of the abort, with nothing edited after staging to try again with.
    writeFileSync(join(wt, 'gone.ts'), 'mine\n');
    leaveAlone(wt);

    expect(await releaseAbandonedMerge(track, { sessionOpen: false })).toBeNull();
    expect(await releaseAbandonedMerge(track, { sessionOpen: false })).toBeNull();

    expect(savedRefs()).toEqual([]);
    expect(merging(wt)).toBe(true);

    rmSync(join(wt, 'gone.ts'));
    leaveAlone(wt);

    expect(await releaseAbandonedMerge(track, { sessionOpen: false })).not.toBeNull();
    expect(merging(wt)).toBe(false);
  });

  it('leaves alone a merge while a factory agent runs in the worktree', async () => {
    const track = await midMerge();
    leaveAlone(track.worktreePath);
    store.createItem({ projectCwd: repo, featureId: 'f-aaaaaa', trackName: 'Alpha', workflow: 'build' });
    expect(store.claimItem(repo, 'f-aaaaaa', { owner: 'run:1', kind: 'run' }).ok).toBe(true);

    expect(await releaseAbandonedMerge(track, { sessionOpen: false })).toBeNull();

    expect(merging(track.worktreePath)).toBe(true);
    expect(savedRefs()).toEqual([]);
  });

  it('leaves alone a merge with a session open, or one touched recently', async () => {
    const track = await midMerge();

    expect(await releaseAbandonedMerge(track, { sessionOpen: false })).toBeNull();
    leaveAlone(track.worktreePath);
    expect(await releaseAbandonedMerge(track, { sessionOpen: true })).toBeNull();

    expect(merging(track.worktreePath)).toBe(true);
    expect(savedRefs()).toEqual([]);
  });
});

describe('Land', () => {
  it('lands past an abandoned merge and says where it was saved', async () => {
    const track = await midMerge();
    // The leftover untracked file is uncommitted work, which Land still refuses.
    rmSync(join(track.worktreePath, 'notes.txt'));
    // Main back to the branch's side, so the Land itself has no conflict.
    commitFile(repo, 'shared.ts', 'one\ntwo\n');
    leaveAlone(track.worktreePath);

    const result = await landTrack(project(), 'Alpha', landDeps());

    expect(read(repo, 'shared.ts')).toBe('one\nfrom the track\n');
    expect(result.detail).toContain(savedRefs()[0]);
  });

  it('still refuses while a session is open in the worktree', async () => {
    const track = await midMerge();
    leaveAlone(track.worktreePath);

    await expect(landTrack(project(), 'Alpha', landDeps([{ id: 's1', cwd: track.worktreePath }]))).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('merge in progress'),
    });
    expect(merging(track.worktreePath)).toBe(true);
  });
});

describe('a factory merge into the track', () => {
  it('lets `update --continue` finish the merge its track entry holds on, with a session open', async () => {
    const track = await midMerge();
    const wt = track.worktreePath;
    rmSync(join(wt, 'notes.txt'));
    queue.configureMergeQueue({
      verify: async () => ({ ok: true, detail: 'ok' }),
      project: (cwd) => ({ cwd }),
      sessionsIn: () => ['s1'],
      land: async () => ({
        trackName: 'Alpha',
        mergeSha: 'abc',
        pushed: false,
        detail: 'landed',
        build: { ran: false, ok: true, detail: '' },
      }) as never,
      holdPollMs: 50,
      busyRetryMs: 50,
    });

    const ticket = queue.enqueueMerge({
      projectCwd: repo,
      kind: 'track',
      branch: track.branch,
      worktreePath: wt,
      baseBranch: track.baseBranch,
      featureIds: [],
      trackName: 'Alpha',
    });
    await vi.waitFor(() => expect(getMerge(ticket.id)?.status).toBe('holding'), { timeout: 30_000 });
    writeFileSync(join(wt, 'shared.ts'), 'resolved\n');
    git(wt, 'add', 'shared.ts');

    await continueTrackUpdate(project(), 'Alpha');

    expect(merging(wt)).toBe(false);
    expect((await ticket.done).status).toBe('merged');
  });

  it('holds while the merge is recent, then sets it aside and merges', async () => {
    const track = await midMerge();
    const wt = track.worktreePath;
    rmSync(join(wt, 'notes.txt'));
    const itemPath = join(scratch, 'item');
    git(repo, 'worktree', 'add', '-q', '-b', 'factory/item', itemPath, track.branch);
    commitFile(itemPath, 'item.ts', 'item\n');
    queue.configureMergeQueue({
      verify: async () => ({ ok: true, detail: 'ok' }),
      build: async () => ({ ran: false, ok: true, detail: '' }),
      project: (cwd) => ({ cwd }),
      sessionsIn: () => [],
      holdPollMs: 50,
      busyRetryMs: 50,
    });

    const ticket = queue.enqueueMerge({
      projectCwd: repo,
      kind: 'item',
      branch: 'factory/item',
      worktreePath: itemPath,
      baseBranch: track.branch,
      featureIds: ['f-aaaaaa'],
      trackName: 'Alpha',
    });
    await vi.waitFor(() => expect(getMerge(ticket.id)?.status).toBe('holding'), { timeout: 30_000 });
    expect(getMerge(ticket.id)?.detail).toContain('merge in progress');
    leaveAlone(wt);

    expect((await ticket.done).status).toBe('merged');
    expect(read(wt, 'item.ts')).toBe('item\n');
    expect(savedRefs()).toHaveLength(1);
  });
});
