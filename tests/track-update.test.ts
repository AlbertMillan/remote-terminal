import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { branchedTrack } from './helpers/branched-track.js';
import { testRepo } from './helpers/test-repo.js';

// Real repositories: every git spawn costs ~50-100ms on Windows, and the
// suites run in parallel, so the 5s default is too tight under load.
vi.setConfig({ testTimeout: 30_000 });

/**
 * Behind main, and Update from main, against real repositories.
 *
 * The trap these cover is a property of git: main holds the commit that took
 * the track's section and specs off it when the track branched, so a plain
 * `git merge main` in the worktree deletes a spec the branch never touched
 * without any conflict. A stub would never show that.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-update-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
// Track branches, Land's git half and Update from main: one namespace, as before the split.
const tracks = {
  ...(await import('../src/server/projects/track-branches.js')),
  ...(await import('../src/server/projects/track-land-core.js')),
  ...(await import('../src/server/projects/track-update.js')),
};
const { updateAndInstall } = await import('../src/server/projects/track-land.js');
const { registerProjectRoutes } = await import('../src/server/projects/routes.js');
const { withProjectLock } = await import('../src/server/projects/project-lock.js');
const { sessionManager } = await import('../src/server/sessions/manager.js');
const queue = await import('../src/server/factory/merge-queue.js');
const store = await import('../src/server/factory/store.js');
const { getMerge } = await import('../src/server/factory/merge-queue-store.js');
type InstallResult = import('../src/server/projects/project-deps.js').InstallResult;
const NO_SESSIONS = { sessions: [], terminateSession: async () => true, removeSessions: async () => undefined };

// Two specs: alpha.md is revised in some tests, alpha-notes.md never is —
// the silent-delete case.
const DOC = `## Track: Alpha
- [ ] \`f-aaaaaa\` First step → project/alpha.md
- [ ] \`f-bbbbbb\` Second step → project/alpha-notes.md

## Track: Beta
- [ ] \`f-cccccc\` Unrelated
`;

let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function commitFile(cwd: string, rel: string, content: string, message: string): void {
  mkdirSync(join(cwd, rel, '..'), { recursive: true });
  writeFileSync(join(cwd, rel), content);
  git(cwd, 'add', '--', rel);
  git(cwd, 'commit', '-q', '-m', message);
}

const read = (cwd: string, rel: string) => readFileSync(join(cwd, rel), 'utf-8').replace(/\r\n/g, '\n');

beforeAll(() => {
  loadConfig();
  initDatabase();
});

afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  getDatabase().exec('DELETE FROM track_branches');
  repo = mkdtempSync(join(tmpdir(), 'cr-update-repo-'));
  testRepo(repo, {
    'PROJECT.md': DOC,
    'project/alpha.md': '# Alpha\n\nPlanned on main.\n',
    'project/alpha-notes.md': '# Alpha notes\n\nNever touched.\n',
    'shared.ts': 'one\n',
  });
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

const project = () => ({ cwd: repo });

/** The track's section as the worktree's PROJECT.md has it. */
function alphaSection(cwd: string): string {
  const text = read(cwd, 'PROJECT.md');
  const start = text.indexOf('## Track: Alpha');
  if (start === -1) return '';
  const next = text.indexOf('## Track:', start + 1);
  return text.slice(start, next === -1 ? undefined : next).trim();
}

describe('behindMain', () => {
  it('does not count the commit that moved the plan off main', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('Move "Alpha" plan into its track branch');
    expect(await tracks.behindMain(project(), t)).toEqual({ behind: 0, wouldConflict: [] });
  });

  it('lists a code file both sides changed, and recomputes once a sha moves', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'shared.ts', 'track side\n', 'track edit');
    commitFile(repo, 'shared.ts', 'main side\n', 'main edit');
    expect(await tracks.behindMain(project(), t)).toEqual({ behind: 1, wouldConflict: ['shared.ts'] });

    commitFile(repo, 'other.ts', 'x\n', 'more on main');
    expect(await tracks.behindMain(project(), t)).toEqual({ behind: 2, wouldConflict: ['shared.ts'] });
  });

  it('leaves the plan doc and the track’s specs out of the conflicts', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    // The branch revises a spec main deleted (modify/delete) and ticks its
    // section next to a Beta line main renamed.
    commitFile(t.worktreePath, 'project/alpha.md', '# Alpha\n\nRevised in the track.\n', 'revise spec');
    const ticked = read(t.worktreePath, 'PROJECT.md')
      .replace('- [ ] `f-bbbbbb`', '- [x] `f-bbbbbb`')
      .replace('Unrelated', 'Unrelated, stale copy');
    commitFile(t.worktreePath, 'PROJECT.md', ticked, 'tick');
    commitFile(repo, 'PROJECT.md', read(repo, 'PROJECT.md').replace('Unrelated', 'Unrelated, renamed'), 'rename');
    commitFile(repo, 'src/main.ts', 'x\n', 'code on main');

    // Git does conflict on both; the filter is what drops them.
    const raw = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', t.branch, 'main'], {
      cwd: repo,
      encoding: 'utf-8',
    });
    expect(raw.status).toBe(1);
    expect(raw.stdout).toContain('project/alpha.md');
    expect(raw.stdout).toContain('PROJECT.md');
    expect(await tracks.behindMain(project(), t)).toEqual({ behind: 1, wouldConflict: [] });
  });
});

describe('addBehindMain', () => {
  it('honours the registry’s doc override, so a plan-only commit there is not counted', async () => {
    git(repo, 'mv', 'PROJECT.md', 'PLAN.md');
    git(repo, 'commit', '-q', '-m', 'custom plan doc');
    const withDoc = { cwd: repo, doc: 'PLAN.md' };
    const t = await branchedTrack(withDoc, 'Alpha');
    commitFile(repo, 'PLAN.md', read(repo, 'PLAN.md').replace('Unrelated', 'Unrelated, renamed'), 'plan only');

    const board = () =>
      [{ cwd: repo, tracks: [{ name: 'Alpha', branch: { name: t.branch }, worktreeMissing: false }] }] as unknown as Parameters<
        typeof tracks.addBehindMain
      >[0];
    const registryPath = join(dataDir, 'projects.json');
    try {
      // Unregistered, the board can only assume PROJECT.md, and counts both
      // plan-only commits: the branch's move and the rename.
      const [unregistered] = await tracks.addBehindMain(board());
      expect(unregistered.tracks[0]).toMatchObject({ behind: 2 });

      writeFileSync(registryPath, JSON.stringify({ projects: [withDoc] }));
      const [registered] = await tracks.addBehindMain(board());
      expect(registered.tracks[0]).toMatchObject({ behind: 0, wouldConflict: [] });
    } finally {
      rmSync(registryPath, { force: true });
    }
  });
});

describe('updateTrackFromMain', () => {
  it('brings main’s change in and keeps the section and every spec, including one the branch never touched', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    const sectionBefore = alphaSection(t.worktreePath);
    commitFile(repo, 'src/main.ts', 'export const m = 1;\n', 'unrelated change on main');
    expect(await tracks.behindMain(project(), t)).toEqual({ behind: 1, wouldConflict: [] });

    // What the trap looks like: a plain merge would delete the untouched spec.
    const plain = git(repo, 'merge-tree', '--write-tree', t.branch, 'main').split('\n')[0];
    expect(git(repo, 'ls-tree', '--name-only', plain, 'project/')).toBe('');

    const result = await tracks.updateTrackFromMain(project(), 'Alpha');

    expect(result.mergeSha).toBe(git(t.worktreePath, 'rev-parse', 'HEAD'));
    // The board's count, not the move commit as well.
    expect(result.detail).toContain('Merged 1 commit from main');
    expect(git(t.worktreePath, 'log', '-1', '--format=%s')).toBe('Merge main into track: Alpha');
    expect(git(t.worktreePath, 'rev-parse', 'HEAD^2')).toBe(git(repo, 'rev-parse', 'main'));
    expect(read(t.worktreePath, 'src/main.ts')).toBe('export const m = 1;\n');
    expect(alphaSection(t.worktreePath)).toBe(sectionBefore);
    expect(read(t.worktreePath, 'project/alpha.md')).toBe('# Alpha\n\nPlanned on main.\n');
    expect(read(t.worktreePath, 'project/alpha-notes.md')).toBe('# Alpha notes\n\nNever touched.\n');
    expect(git(t.worktreePath, 'status', '--porcelain')).toBe('');
    expect(await tracks.behindMain(project(), t)).toEqual({ behind: 0, wouldConflict: [] });

    // Main itself is untouched, and nothing was pushed or landed.
    expect(existsSync(join(repo, 'project', 'alpha-notes.md'))).toBe(false);
    expect(tracks.getActiveTrackBranch(repo, 'Alpha')?.landedAt).toBeNull();
  });

  it('keeps the branch’s version of a spec it revised (modify/delete)', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'project/alpha.md', '# Alpha\n\nRevised in the track.\n', 'revise spec');
    commitFile(repo, 'src/main.ts', 'x\n', 'code on main');

    await tracks.updateTrackFromMain(project(), 'Alpha');

    expect(read(t.worktreePath, 'project/alpha.md')).toBe('# Alpha\n\nRevised in the track.\n');
    expect(read(t.worktreePath, 'project/alpha-notes.md')).toBe('# Alpha notes\n\nNever touched.\n');
    expect(git(t.worktreePath, 'status', '--porcelain')).toBe('');
  });

  it('refuses a code conflict naming the file, leaving HEAD, index and files as they were', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'shared.ts', 'track side\n', 'track edit');
    commitFile(repo, 'shared.ts', 'main side\n', 'main edit');
    const head = git(t.worktreePath, 'rev-parse', 'HEAD');
    const doc = read(t.worktreePath, 'PROJECT.md');

    const refusal = tracks.updateTrackFromMain(project(), 'Alpha');
    await expect(refusal).rejects.toMatchObject({ status: 409, message: expect.stringContaining('shared.ts') });
    // The way out it names must not be the trap: a plain merge deletes specs.
    await expect(refusal).rejects.toThrow(/Update again. Don't run a plain `git merge main`/);

    expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(t.worktreePath, 'status', '--porcelain')).toBe('');
    expect(read(t.worktreePath, 'shared.ts')).toBe('track side\n');
    expect(read(t.worktreePath, 'PROJECT.md')).toBe(doc);
    expect(existsSync(join(t.worktreePath, 'project', 'alpha-notes.md'))).toBe(true);
    expect(() => git(t.worktreePath, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow();
  });

  describe('a spec another section shares (main still has it)', () => {
    /** Beta links alpha.md too, so the move leaves it on main. */
    async function branchWithSharedSpec() {
      commitFile(repo, 'PROJECT.md', `${DOC}- [ ] \`f-eeeeee\` Shares Alpha's spec → project/alpha.md\n`, 'share');
      const t = await branchedTrack(project(), 'Alpha');
      expect(existsSync(join(repo, 'project', 'alpha.md'))).toBe(true);
      return t;
    }

    it('is a real conflict when both sides edit it: listed, and Update refuses', async () => {
      const t = await branchWithSharedSpec();
      commitFile(t.worktreePath, 'project/alpha.md', '# Alpha\n\nTrack side.\n', 'track edits the spec');
      commitFile(repo, 'project/alpha.md', '# Alpha\n\nMain side.\n', 'main edits the spec');
      commitFile(repo, 'src/main.ts', 'x\n', 'code on main');
      const head = git(t.worktreePath, 'rev-parse', 'HEAD');

      expect(await tracks.behindMain(project(), t)).toEqual({ behind: 1, wouldConflict: ['project/alpha.md'] });
      await expect(tracks.updateTrackFromMain(project(), 'Alpha')).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining('project/alpha.md'),
      });
      expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(t.worktreePath, 'status', '--porcelain')).toBe('');
    });

    it('takes main’s edit when only main changed it', async () => {
      const t = await branchWithSharedSpec();
      commitFile(repo, 'project/alpha.md', '# Alpha\n\nEdited on main.\n', 'main edits the spec');
      commitFile(repo, 'src/main.ts', 'x\n', 'code on main');

      await tracks.updateTrackFromMain(project(), 'Alpha');

      expect(read(t.worktreePath, 'project/alpha.md')).toBe('# Alpha\n\nEdited on main.\n');
      expect(read(t.worktreePath, 'project/alpha-notes.md')).toBe('# Alpha notes\n\nNever touched.\n');
    });
  });

  it('takes main’s other sections and keeps its own when main changed other tracks', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    const ticked = read(t.worktreePath, 'PROJECT.md')
      .replace('- [ ] `f-aaaaaa`', '- [x] `f-aaaaaa`')
      .replace('Unrelated', 'Unrelated, stale copy');
    commitFile(t.worktreePath, 'PROJECT.md', ticked, 'tick in the worktree');
    const mainDoc = `${read(repo, 'PROJECT.md').replace('Unrelated', 'Unrelated, renamed on main')}
## Track: Gamma
- [ ] \`f-dddddd\` Added on main
`;
    commitFile(repo, 'PROJECT.md', mainDoc, 'plan other tracks on main');
    commitFile(repo, 'src/main.ts', 'x\n', 'code on main');
    expect(await tracks.behindMain(project(), t)).toEqual({ behind: 1, wouldConflict: [] });

    await tracks.updateTrackFromMain(project(), 'Alpha');

    const doc = read(t.worktreePath, 'PROJECT.md');
    expect(doc).toContain('- [ ] `f-cccccc` Unrelated, renamed on main');
    expect(doc).not.toContain('stale copy');
    expect(doc).toContain('## Track: Gamma');
    expect(doc).toContain('- [x] `f-aaaaaa` First step');
    expect(doc).toContain('- [ ] `f-bbbbbb` Second step');
    expect(git(t.worktreePath, 'status', '--porcelain')).toBe('');
  });

  it('refuses uncommitted code in the worktree, naming it', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(repo, 'src/main.ts', 'x\n', 'code on main');
    writeFileSync(join(t.worktreePath, 'scratch.ts'), 'wip\n');
    const head = git(t.worktreePath, 'rev-parse', 'HEAD');

    await expect(tracks.updateTrackFromMain(project(), 'Alpha')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('scratch.ts'),
    });
    expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('commits uncommitted planning first, then updates', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(repo, 'src/main.ts', 'x\n', 'code on main');
    writeFileSync(
      join(t.worktreePath, 'PROJECT.md'),
      read(t.worktreePath, 'PROJECT.md').replace('- [ ] `f-aaaaaa`', '- [x] `f-aaaaaa`')
    );
    writeFileSync(join(t.worktreePath, 'project', 'alpha.md'), '# Alpha\n\nEdited, uncommitted.\n');

    await tracks.updateTrackFromMain(project(), 'Alpha');

    expect(git(t.worktreePath, 'log', '-1', '--format=%s', 'HEAD^1')).toContain('planning before updating');
    expect(read(t.worktreePath, 'PROJECT.md')).toContain('- [x] `f-aaaaaa`');
    expect(read(t.worktreePath, 'project/alpha.md')).toBe('# Alpha\n\nEdited, uncommitted.\n');
    expect(existsSync(join(t.worktreePath, 'src', 'main.ts'))).toBe(true);
    expect(git(t.worktreePath, 'status', '--porcelain')).toBe('');
  });

  it('says so, and merges nothing, when already up to date', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    await tracks.updateTrackFromMain(project(), 'Alpha'); // takes in the move commit
    const head = git(t.worktreePath, 'rev-parse', 'HEAD');
    const again = await tracks.updateTrackFromMain(project(), 'Alpha');
    expect(again.mergeSha).toBeNull();
    expect(again.lockfileChanged).toBe(false);
    expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('says whether the merge changed a lockfile', async () => {
    commitFile(repo, 'package-lock.json', '{"v":1}\n', 'lockfile');
    await branchedTrack(project(), 'Alpha');
    commitFile(repo, 'src/main.ts', 'x\n', 'code on main');
    expect((await tracks.updateTrackFromMain(project(), 'Alpha')).lockfileChanged).toBe(false);

    commitFile(repo, 'package-lock.json', '{"v":2}\n', 'main adds a package');
    expect((await tracks.updateTrackFromMain(project(), 'Alpha')).lockfileChanged).toBe(true);
  });

  it('leaves a Land afterwards clean: the section goes back and every spec is intact on main', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'project/alpha.md', '# Alpha\n\nRevised in the track.\n', 'revise spec');
    commitFile(t.worktreePath, 'src/a.ts', 'export const a = 1;\n', 'implement a');
    const ticked = read(t.worktreePath, 'PROJECT.md').replace('- [ ] `f-aaaaaa`', '- [x] `f-aaaaaa`');
    commitFile(t.worktreePath, 'PROJECT.md', ticked, 'tick');
    commitFile(repo, 'src/main.ts', 'x\n', 'code on main');

    await tracks.updateTrackFromMain(project(), 'Alpha');
    commitFile(repo, 'src/later.ts', 'y\n', 'more on main after the update');
    const landed = await tracks.landTrack(project(), 'Alpha', NO_SESSIONS);

    expect(git(repo, 'log', '-1', '--format=%s', landed.mergeSha)).toBe('Merge track: Alpha');
    expect(landed.synced).toEqual(['f-aaaaaa', 'f-bbbbbb']);
    const doc = read(repo, 'PROJECT.md');
    expect(doc).toContain('- [x] `f-aaaaaa` First step');
    expect(doc).toContain('## Track: Beta');
    expect(doc.match(/## Track: Alpha/g)).toHaveLength(1);
    expect(read(repo, 'project/alpha.md')).toBe('# Alpha\n\nRevised in the track.\n');
    expect(read(repo, 'project/alpha-notes.md')).toBe('# Alpha notes\n\nNever touched.\n');
    for (const f of ['src/a.ts', 'src/main.ts', 'src/later.ts']) expect(existsSync(join(repo, f))).toBe(true);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });
});

/**
 * A session updating its own track (keepConflict): a conflict is left in
 * progress for it, plan already back, and continueTrackUpdate commits it.
 */
describe('a conflict kept for the track’s session', () => {
  /** Both sides edit shared.ts; the branch also revises one spec and never touches the other (the trap). */
  async function conflicted() {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'project/alpha.md', '# Alpha\n\nRevised in the track.\n', 'revise spec');
    const ticked = read(t.worktreePath, 'PROJECT.md').replace('- [ ] `f-aaaaaa`', '- [x] `f-aaaaaa`');
    commitFile(t.worktreePath, 'PROJECT.md', ticked, 'tick');
    commitFile(t.worktreePath, 'shared.ts', 'track side\n', 'track edit');
    commitFile(repo, 'shared.ts', 'main side\n', 'main edit');
    commitFile(repo, 'src/main.ts', 'export const m = 1;\n', 'code on main');
    const head = git(t.worktreePath, 'rev-parse', 'HEAD');
    const section = alphaSection(t.worktreePath);
    const result = await tracks.updateTrackFromMain(project(), 'Alpha', { keepConflict: true });
    return { t, head, section, result };
  }

  it('leaves the merge in progress, naming the unmerged paths and both sides', async () => {
    const { t, head, result } = await conflicted();

    expect(result.mergeSha).toBeNull();
    expect(result.conflict).toEqual({
      paths: ['shared.ts'],
      ours: { branch: t.branch, sha: head },
      theirs: { branch: 'main', sha: git(repo, 'rev-parse', 'main') },
    });
    expect(result.detail).toMatch(/conflicts in shared\.ts\. The merge is left in progress/);
    expect(result.detail).toContain('update --continue');
    expect(git(t.worktreePath, 'rev-parse', 'MERGE_HEAD')).toBe(git(repo, 'rev-parse', 'main'));
    expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
    expect(read(t.worktreePath, 'shared.ts')).toContain('<<<<<<<');
  });

  it('puts the plan back before reporting: the section, the revised spec and the untouched one', async () => {
    const { t, section } = await conflicted();

    expect(alphaSection(t.worktreePath)).toBe(section);
    expect(read(t.worktreePath, 'PROJECT.md')).toContain('## Track: Beta');
    expect(read(t.worktreePath, 'project/alpha.md')).toBe('# Alpha\n\nRevised in the track.\n');
    expect(read(t.worktreePath, 'project/alpha-notes.md')).toBe('# Alpha notes\n\nNever touched.\n');
    // Only the real conflict is unmerged; the plan files are staged as restored.
    expect(git(t.worktreePath, 'diff', '--name-only', '--diff-filter=U')).toBe('shared.ts');
    const status = git(t.worktreePath, 'status', '--porcelain');
    expect(status).not.toMatch(/^D. project\//m);
  });

  it('refuses a second update while the merge is in progress, and Land too, saying merge in progress', async () => {
    const { t } = await conflicted();

    await expect(tracks.updateTrackFromMain(project(), 'Alpha')).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/merge is already in progress.*update --continue.*git merge --abort/s),
    });
    const landError = await tracks.landTrack(project(), 'Alpha', NO_SESSIONS).then(
      () => null,
      (e: { status: number; message: string }) => e
    );
    expect(landError).toMatchObject({ status: 409, message: expect.stringContaining('merge in progress') });
    expect(landError?.message).not.toContain('uncommitted changes');
    expect(git(t.worktreePath, 'rev-parse', 'MERGE_HEAD')).toBe(git(repo, 'rev-parse', 'main'));
  });

  it('--continue refuses while a path is unmerged, and leaves the merge in progress', async () => {
    const { t } = await conflicted();

    await expect(tracks.continueTrackUpdate(project(), 'Alpha')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('still unmerged: shared.ts'),
    });
    expect(git(t.worktreePath, 'rev-parse', 'MERGE_HEAD')).toBe(git(repo, 'rev-parse', 'main'));
  });

  it('--continue refuses a conflict marker left in a staged file', async () => {
    const { t, head } = await conflicted();
    git(t.worktreePath, 'add', '--', 'shared.ts'); // markers and all

    await expect(tracks.continueTrackUpdate(project(), 'Alpha')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('still hold conflict markers: shared.ts'),
    });
    expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(t.worktreePath, 'rev-parse', 'MERGE_HEAD')).toBe(git(repo, 'rev-parse', 'main'));
  });

  it('--continue refuses a resolution that is not staged', async () => {
    const { t } = await conflicted();
    git(t.worktreePath, 'add', '--', 'shared.ts');
    writeFileSync(join(t.worktreePath, 'shared.ts'), 'both sides\n'); // fixed, but not added again

    await expect(tracks.continueTrackUpdate(project(), 'Alpha')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('not staged'),
    });
  });

  it('--continue commits the resolved merge with the track’s section and specs intact', async () => {
    const { t, head, section } = await conflicted();
    writeFileSync(join(t.worktreePath, 'shared.ts'), 'both sides\n');
    git(t.worktreePath, 'add', '--', 'shared.ts');
    // Whatever the session did to the plan while resolving, the restore holds.
    git(t.worktreePath, 'rm', '-q', '--', 'project/alpha-notes.md');

    const result = await tracks.continueTrackUpdate(project(), 'Alpha');

    expect(result.conflict).toBeUndefined();
    expect(result.mergeSha).toBe(git(t.worktreePath, 'rev-parse', 'HEAD'));
    expect(result.lockfileChanged).toBe(false);
    expect(result.detail).toContain('from main into the track');
    expect(git(t.worktreePath, 'log', '-1', '--format=%s')).toBe('Merge main into track: Alpha');
    expect(git(t.worktreePath, 'rev-parse', 'HEAD^1')).toBe(head);
    expect(git(t.worktreePath, 'rev-parse', 'HEAD^2')).toBe(git(repo, 'rev-parse', 'main'));
    expect(read(t.worktreePath, 'shared.ts')).toBe('both sides\n');
    expect(read(t.worktreePath, 'src/main.ts')).toBe('export const m = 1;\n');
    expect(alphaSection(t.worktreePath)).toBe(section);
    expect(read(t.worktreePath, 'project/alpha.md')).toBe('# Alpha\n\nRevised in the track.\n');
    expect(read(t.worktreePath, 'project/alpha-notes.md')).toBe('# Alpha notes\n\nNever touched.\n');
    expect(git(t.worktreePath, 'status', '--porcelain')).toBe('');
    expect(await tracks.behindMain(project(), t)).toEqual({ behind: 0, wouldConflict: [] });
  });

  it('--continue with no merge in progress refuses (409) and changes nothing', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    const head = git(t.worktreePath, 'rev-parse', 'HEAD');
    await expect(tracks.continueTrackUpdate(project(), 'Alpha')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('no merge in progress'),
    });
    expect(git(t.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('keeps today’s abort-and-refuse without keepConflict (the board’s button)', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'shared.ts', 'track side\n', 'track edit');
    commitFile(repo, 'shared.ts', 'main side\n', 'main edit');
    await expect(updateAndInstall(project(), 'Alpha')).rejects.toMatchObject({ status: 409 });
    expect(() => git(t.worktreePath, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow();
  });
});

describe('updateAndInstall', () => {
  /** The fakes: what was installed where, and which projects were announced. */
  function fakes(
    result: InstallResult | Error = { ran: true, ok: true, detail: 'dependencies installed (3s)' },
    during: () => Promise<void> = async () => {}
  ) {
    const installs: string[] = [];
    const announced: string[] = [];
    return {
      installs,
      announced,
      deps: {
        install: async (wt: string) => {
          installs.push(wt);
          await during();
          if (result instanceof Error) throw result;
          return result;
        },
        announce: (cwd: string) => announced.push(cwd),
      },
    };
  }

  /** A track whose worktree has a complete install, as one opened in a session has. */
  async function installedTrack() {
    commitFile(repo, 'package-lock.json', '{"v":1}\n', 'lockfile');
    const t = await branchedTrack(project(), 'Alpha');
    mkdirSync(join(t.worktreePath, 'node_modules'));
    return t;
  }

  it('reinstalls in the worktree when main changed the lockfile, and says so', async () => {
    const t = await installedTrack();
    commitFile(repo, 'package-lock.json', '{"v":2}\n', 'main adds a package');
    const f = fakes();

    const result = await updateAndInstall(project(), 'Alpha', f.deps);

    expect(f.installs).toEqual([t.worktreePath]);
    expect(result.install).toMatchObject({ ran: true, ok: true });
    expect(result.detail).toContain('The lockfile changed, so they were reinstalled (dependencies installed (3s)).');
    expect(f.announced).toEqual([repo]);
  });

  it('installs outside the project lock, and announces the merge before the install ends', async () => {
    await installedTrack();
    commitFile(repo, 'package-lock.json', '{"v":2}\n', 'main adds a package');
    const { withProjectLock } = await import('../src/server/projects/project-lock.js');
    let lockFree = false;
    let announcedFirst = false;
    const f = fakes(undefined, async () => {
      // A real install runs for a while: by then the lock callback that started it is done.
      await new Promise((r) => setTimeout(r, 0));
      // A Land or Delete could take the lock now; it refuses on isInstalling instead.
      lockFree = await withProjectLock(repo, 'landing "Beta"', async () => true);
      announcedFirst = f.announced.length === 1;
    });

    await updateAndInstall(project(), 'Alpha', f.deps);

    expect(lockFree).toBe(true);
    expect(announcedFirst).toBe(true);
  });

  it('installs nothing when the lockfile did not change and the install is complete', async () => {
    await installedTrack();
    commitFile(repo, 'src/main.ts', 'x\n', 'code on main');
    const f = fakes();

    const result = await updateAndInstall(project(), 'Alpha', f.deps);

    expect(result.mergeSha).not.toBeNull();
    expect(f.installs).toEqual([]);
    expect(result.install).toBeNull();
    expect(result.detail).not.toContain('lockfile');
  });

  it('keeps the merge when the install fails, and says what to do', async () => {
    const t = await installedTrack();
    commitFile(repo, 'package-lock.json', '{"v":2}\n', 'main adds a package');
    const f = fakes({ ran: true, ok: false, detail: 'npm ci failed: EBUSY' });

    const result = await updateAndInstall(project(), 'Alpha', f.deps);

    expect(result.mergeSha).toBe(git(t.worktreePath, 'rev-parse', 'HEAD'));
    expect(read(t.worktreePath, 'package-lock.json')).toBe('{"v":2}\n');
    expect(result.detail).toContain('reinstalling them failed: npm ci failed: EBUSY. The merge is kept.');
    expect(result.detail).toContain('dev server');
    expect(result.detail).toContain('Update again');
  });

  it('retries a missing or incomplete install even when there is nothing left to merge', async () => {
    const t = await installedTrack();
    await tracks.updateTrackFromMain(project(), 'Alpha'); // takes in the move commit
    rmSync(join(t.worktreePath, 'node_modules'), { recursive: true }); // what a failed install leaves
    const f = fakes();

    const result = await updateAndInstall(project(), 'Alpha', f.deps);

    expect(result.mergeSha).toBeNull();
    expect(f.installs).toEqual([t.worktreePath]);
    expect(result.detail).toMatch(/^Already up to date with main\. The worktree’s dependencies were missing or incomplete, so they were reinstalled/);
    expect(f.announced).toEqual([]);
  });

  it('treats an install that throws as a failed one', async () => {
    await installedTrack();
    commitFile(repo, 'package-lock.json', '{"v":2}\n', 'main adds a package');
    const result = await updateAndInstall(project(), 'Alpha', fakes(new Error('spawn failed')).deps);
    expect(result.install).toMatchObject({ ran: true, ok: false, detail: 'spawn failed' });
  });

  it('announces nothing when already up to date', async () => {
    await branchedTrack(project(), 'Alpha');
    await tracks.updateTrackFromMain(project(), 'Alpha'); // takes in the move commit
    const f = fakes();
    expect((await updateAndInstall(project(), 'Alpha', f.deps)).mergeSha).toBeNull();
    expect(f.announced).toEqual([]);
  });
});

describe('POST /api/projects/track/abort-merge', () => {
  const registryPath = join(dataDir, 'projects.json');
  let app: ReturnType<typeof Fastify>;
  let running: { id: string; name: string; cwd: string }[];

  beforeAll(async () => {
    app = Fastify();
    registerProjectRoutes(app);
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    getDatabase().exec('DELETE FROM factory_merges; DELETE FROM factory_items');
    writeFileSync(registryPath, JSON.stringify({ projects: [{ cwd: repo }] }));
    running = [];
    vi.spyOn(sessionManager, 'getRunningSessions').mockImplementation(() => running as never);
  });

  afterEach(() => {
    queue.resetMergeQueue();
    vi.restoreAllMocks();
    rmSync(registryPath, { force: true });
  });

  const abort = (track = 'Alpha') =>
    app.inject({ method: 'POST', url: '/api/projects/track/abort-merge', payload: { cwd: repo, track } });
  const merging = (cwd: string) => spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd }).status === 0;
  const onBoard = async (branch: string, worktreePath: string) => {
    const board = [
      { cwd: repo, tracks: [{ name: 'Alpha', branch: { name: branch, worktreePath }, worktreeMissing: false }] },
    ] as unknown as Parameters<typeof tracks.addBehindMain>[0];
    return (await tracks.addBehindMain(board))[0].tracks[0].mergeInProgress;
  };

  /** A track whose Update conflicted on shared.ts and was left for its session. */
  async function midMerge() {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'shared.ts', 'track side\n', 'track edit');
    commitFile(repo, 'shared.ts', 'main side\n', 'main edit');
    const head = git(t.worktreePath, 'rev-parse', 'HEAD');
    const doc = read(t.worktreePath, 'PROJECT.md');
    await tracks.updateTrackFromMain(project(), 'Alpha', { keepConflict: true });
    expect(merging(t.worktreePath)).toBe(true);
    return { t, wt: t.worktreePath, head, doc };
  }

  it('aborts: the pre-merge commit, plan and specs are back, and the board drops the badge', async () => {
    const { t, wt, head, doc } = await midMerge();
    writeFileSync(join(wt, 'shared.ts'), 'resolved\n');
    git(wt, 'add', 'shared.ts');
    expect(await onBoard(t.branch, wt)).toBe(true);

    const res = await abort();

    expect(res.statusCode).toBe(200);
    expect(res.json().detail).toContain('Alpha');
    expect(merging(wt)).toBe(false);
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(wt, 'status', '--porcelain')).toBe('');
    expect(read(wt, 'shared.ts')).toBe('track side\n');
    expect(read(wt, 'PROJECT.md')).toBe(doc);
    expect(read(wt, 'project/alpha.md')).toBe('# Alpha\n\nPlanned on main.\n');
    expect(read(wt, 'project/alpha-notes.md')).toBe('# Alpha notes\n\nNever touched.\n');
    expect(await onBoard(t.branch, wt)).toBe(false);
  });

  it('answers 404 for a track with no branch and 409 with no merge in progress', async () => {
    expect((await abort('Beta')).statusCode).toBe(404);
    await branchedTrack(project(), 'Alpha');
    const res = await abort();
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('no merge in progress');
  });

  it('refuses while a session, a factory agent or the lock holds it, leaving the merge', async () => {
    const { wt } = await midMerge();
    const refused = async (why: string) => {
      const res = await abort();
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain(why);
      expect(merging(wt)).toBe(true);
    };

    running = [{ id: 's1', name: 's1', cwd: join(wt, 'project') }];
    await refused('session is running');
    running = [];

    store.createItem({ projectCwd: repo, featureId: 'f-aaaaaa', trackName: 'Alpha', workflow: 'track' });
    expect(store.claimItem(repo, 'f-aaaaaa', { owner: 'run:1', kind: 'run' }).ok).toBe(true);
    await refused('factory agent is running');

    // The review of a laned track runs in the track worktree too.
    getDatabase().exec('DELETE FROM factory_items');
    store.createItem({ projectCwd: repo, featureId: 'f-cccccc', trackName: 'Alpha', workflow: 'track-review' });
    expect(store.claimItem(repo, 'f-cccccc', { owner: 'run:3', kind: 'run' }).ok).toBe(true);
    await refused('factory agent is running');

    // An agent in a worktree of its own (a single item) doesn't count.
    getDatabase().exec('DELETE FROM factory_items');
    store.createItem({ projectCwd: repo, featureId: 'f-bbbbbb', trackName: 'Alpha', workflow: 'build' });
    expect(store.claimItem(repo, 'f-bbbbbb', { owner: 'run:2', kind: 'run' }).ok).toBe(true);
    let release = () => {};
    const holding = withProjectLock(repo, 'a test', () => new Promise<void>((done) => (release = done)));
    await refused('busy');
    release();
    await holding;

    expect((await abort()).statusCode).toBe(200);
    expect(merging(wt)).toBe(false);
  });

  it('says the worktree is still mid-merge when git cannot abort', async () => {
    const { wt } = await midMerge();
    writeFileSync(join(wt, 'shared.ts'), 'resolved\n');
    git(wt, 'add', 'shared.ts');
    writeFileSync(join(wt, 'shared.ts'), 'edited again\n');

    const res = await abort();

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('still mid-merge');
    expect(merging(wt)).toBe(true);
    expect(read(wt, 'shared.ts')).toBe('edited again\n');
  });

  /** A factory item waiting to merge into the track, which holds on the merge in progress. */
  async function holdingEntry(branch: string, wt: string) {
    const itemPath = join(mkdtempSync(join(tmpdir(), 'cr-update-item-')), 'item');
    git(repo, 'worktree', 'add', '-q', '-b', 'factory/item', itemPath, branch);
    commitFile(itemPath, 'item.ts', 'item\n', 'item');
    queue.configureMergeQueue({
      verify: async () => ({ ok: true, detail: 'ok' }),
      project: (cwd) => ({ cwd }),
      sessionsIn: () => [],
      // Long: only a kick wakes a holding entry within the test.
      holdPollMs: 600_000,
      busyRetryMs: 50,
    });
    const ticket = queue.enqueueMerge({
      projectCwd: repo,
      kind: 'item',
      branch: 'factory/item',
      worktreePath: itemPath,
      baseBranch: branch,
      featureIds: ['f-aaaaaa'],
      trackName: 'Alpha',
    });
    await vi.waitFor(() => expect(getMerge(ticket.id)?.status).toBe('holding'), { timeout: 20_000 });
    expect(getMerge(ticket.id)?.detail).toContain('Abort merge button');
    return { ticket, wt, itemPath };
  }

  it('is not refused by a holding merge entry, and wakes it', async () => {
    const { t, wt } = await midMerge();
    const { ticket, itemPath } = await holdingEntry(t.branch, wt);

    expect((await abort()).statusCode).toBe(200);

    expect((await ticket.done).status).toBe('merged');
    expect(read(wt, 'item.ts')).toBe('item\n');
    rmSync(join(itemPath, '..'), { recursive: true, force: true });
  });

  it('nor is `update --continue`, which the entry waits for', async () => {
    const { t, wt } = await midMerge();
    const { ticket, itemPath } = await holdingEntry(t.branch, wt);
    writeFileSync(join(wt, 'shared.ts'), 'resolved\n');
    git(wt, 'add', 'shared.ts');

    await tracks.continueTrackUpdate(project(), 'Alpha');
    queue.kickMergeQueue(repo);

    expect((await ticket.done).status).toBe('merged');
    rmSync(join(itemPath, '..'), { recursive: true, force: true });
  });
});
