import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { branchedTrack } from './helpers/branched-track.js';
import { testRepo } from './helpers/test-repo.js';

// Real repositories: every git spawn costs ~50-100ms on Windows, and the
// suites run in parallel, so the 5s default is too tight under load.
vi.setConfig({ testTimeout: 30_000 });

/**
 * Delete track against a real repository and database.
 *
 * What has to hold is a property of git: the revert commit's tree, a conflict
 * leaving HEAD, index and working tree exactly as they were, a worktree and
 * branch actually gone. The job verbs are stubbed to their effect on the
 * table — the runner has its own tests.
 */

// What a `git status` that failed reads as. A real one can: two at once in one checkout
// (docs/track-branches.md), too rarely to wait for here.
const status = vi.hoisted(() => ({ fails: false }));
vi.mock('../src/server/utils/git.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/server/utils/git.js')>();
  return {
    ...actual,
    gitStatusEntries: async (...args: Parameters<typeof actual.gitStatusEntries>) =>
      status.fails ? null : actual.gitStatusEntries(...args),
  };
});

const dataDir = mkdtempSync(join(tmpdir(), 'cr-tdel-data-'));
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
/** Land with no running sessions anywhere. */
const NO_SESSIONS = { sessions: [], terminateSession: async () => true, removeSessions: async () => undefined };
const { planTrackDelete, executeTrackDelete, TrackDeleteError } = await import('../src/server/projects/track-delete.js');
const factory = await import('../src/server/factory/store.js');
const { peerNotesDirFor } = await import('../src/server/sessions/prompt-file.js');
const { jobMergeMessageArgs, multiFeatureMergeMessageArgs } = await import('../src/server/projects/merge-trailers.js');

const DOC = `## Track: Alpha
- [ ] \`f-aaaaaa\` First step → project/alpha.md
- [ ] \`f-bbbbbb\` Second step → project/alpha.md

## Track: Beta
- [ ] \`f-cccccc\` Unrelated
`;

let repo: string;
const project = () => ({ cwd: repo });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function commitFile(cwd: string, rel: string, content: string, message: string): void {
  mkdirSync(join(cwd, rel, '..'), { recursive: true });
  writeFileSync(join(cwd, rel), content);
  git(cwd, 'add', '--', rel);
  git(cwd, 'commit', '-q', '-m', message);
}

/**
 * An old job-style merge straight into main: a branch, one commit, `merge --no-ff`.
 * With `ids`, the message is the old merge stage's own, trailers included; without,
 * it is a merge from before trailers existed.
 */
function mergeLikeAJob(
  title: string,
  file: string,
  ids?: { jobId: string; featureId: string | null },
  cwd = repo
): string {
  const branch = `job/${Math.random().toString(36).slice(2, 8)}`;
  const base = git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(cwd, 'checkout', '-q', '-b', branch);
  commitFile(cwd, file, `export const x = '${title}';\n`, `implement ${title}`);
  git(cwd, 'checkout', '-q', base);
  const message = ids ? jobMergeMessageArgs(title, ids) : ['-m', `Merge job: ${title}`];
  git(cwd, 'merge', '-q', '--no-ff', branch, ...message);
  git(cwd, 'branch', '-q', '-D', branch);
  return git(cwd, 'rev-parse', 'HEAD');
}

/**
 * A row the retired job pipeline left behind (projects/job-history.ts reads them,
 * read-only): written straight into the kept `jobs` / `job_stages` tables.
 */
function oldJob(row: { id: string; featureId: string | null; title: string; mergeSha?: string | null }): void {
  const at = new Date().toISOString();
  getDatabase()
    .prepare(
      `INSERT INTO jobs (id, project_cwd, feature_id, title, status, base_branch, merge_sha, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'done', 'main', ?, ?, ?)`
    )
    .run(row.id, repo, row.featureId, row.title, row.mergeSha ?? null, at, at);
  getDatabase().prepare(`INSERT INTO job_stages (job_id, name, status) VALUES (?, 'merge', 'passed')`).run(row.id);
}

const deps = (refusal: string | null = null) => ({
  liveSessions: () => [] as { id: string; cwd: string }[],
  terminateSession: vi.fn(async () => true),
  removeSessions: vi.fn(async () => undefined),
  factoryCancelRefusal: vi.fn((_cwd: string, _featureId: string) => refusal),
  cancelFactoryUnit: vi.fn(async (cwd: string, featureId: string) => {
    const track = factory.getItem(cwd, featureId)?.trackName;
    for (const i of factory.listItems({ projectCwd: cwd }).filter((x) => x.trackName === track)) {
      factory.updateItem(cwd, i.featureId, { status: 'cancelled' });
    }
  }),
});

async function planAndRun(choices: { revert?: string[]; deleteSpecs?: string[] } = {}, d = deps()) {
  const plan = await planTrackDelete(project(), 'Alpha', []);
  const result = await executeTrackDelete(
    project(),
    'Alpha',
    {
      token: plan.token,
      revert: choices.revert ?? plan.merges.map((m) => m.sha),
      deleteSpecs: choices.deleteSpecs ?? plan.specs.filter((s) => s.defaultDelete).map((s) => s.path),
    },
    d
  );
  return { plan, result, deps: d };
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
  getDatabase().exec('DELETE FROM track_branches; DELETE FROM job_stages; DELETE FROM jobs; DELETE FROM factory_items;');
  repo = mkdtempSync(join(tmpdir(), 'cr-tdel-repo-'));
  testRepo(repo, { 'PROJECT.md': DOC, 'project/alpha.md': '# Alpha\n', 'shared.ts': 'line 1\nline 2\nline 3\n' });
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe('a track that was branched but never landed', () => {
  it('removes the branch, worktree and uncommitted edits, and leaves main untouched', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'src/a.ts', 'export const a = 1;\n', 'work');
    writeFileSync(join(t.worktreePath, 'wip.ts'), 'unsaved\n');
    const headBefore = git(repo, 'rev-parse', 'HEAD');

    const { plan, result } = await planAndRun({ deleteSpecs: [] });

    expect(plan.branch).toMatchObject({ name: t.branch, uncommittedFiles: 1 });
    expect(plan.merges).toEqual([]);
    expect(existsSync(t.worktreePath)).toBe(false);
    expect(git(repo, 'branch', '--list', t.branch)).toBe('');
    expect(tracks.listTrackBranches(repo)).toEqual([]);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(result.committed).toBeNull();
    expect(readFileSync(join(repo, 'PROJECT.md'), 'utf-8')).not.toContain('Alpha');
    expect(readFileSync(join(repo, 'PROJECT.md'), 'utf-8')).toContain('## Track: Beta');
  });

  it("removes the track's peer notes folder with it", async () => {
    const t = await branchedTrack(project(), 'Alpha');
    const notes = peerNotesDirFor(t.id);
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, 'ledger.md'), 'F1 open\n');
    await planAndRun({ deleteSpecs: [] });
    expect(existsSync(notes)).toBe(false);
  });

  it('refuses while the track worktree has a merge in progress (a session resolving an update), touching nothing', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(repo, 'src/main.ts', 'x\n', 'code on main');
    git(t.worktreePath, 'merge', '--no-ff', '--no-commit', 'main');

    await expect(planAndRun({ deleteSpecs: [] })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('merge in progress'),
    });
    expect(existsSync(t.worktreePath)).toBe(true);
    expect(git(t.worktreePath, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).not.toBe('');
  });
});

describe('a landed track', () => {
  it('reverts the land in one commit and keeps later unrelated work', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'src/a.ts', 'export const a = 1;\n', 'work');
    const landed = await tracks.landTrack(project(), 'Alpha', NO_SESSIONS);
    commitFile(repo, 'later.ts', 'unrelated\n', 'later work');
    const beforeDelete = git(repo, 'rev-parse', 'HEAD');

    const { plan, result } = await planAndRun();

    expect(plan.merges.map((m) => [m.sha, m.via])).toEqual([[landed.mergeSha, 'track']]);
    expect(result.committed).not.toBeNull();
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('Delete track: Alpha');
    expect(git(repo, 'rev-parse', 'HEAD~1')).toBe(beforeDelete);
    expect(existsSync(join(repo, 'src', 'a.ts'))).toBe(false);
    expect(existsSync(join(repo, 'later.ts'))).toBe(true);
    expect(existsSync(join(repo, 'project', 'alpha.md'))).toBe(false);
    expect(readFileSync(join(repo, 'PROJECT.md'), 'utf-8')).not.toContain('Alpha');
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('reverts only the land, not a job merged into the track branch before it', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    mergeLikeAJob('First step', 'src/first.ts', { jobId: 'job-in-track', featureId: 'f-aaaaaa' }, t.worktreePath);
    const landed = await tracks.landTrack(project(), 'Alpha', NO_SESSIONS);

    const { plan, result } = await planAndRun();

    expect(plan.merges.map((m) => [m.sha, m.via])).toEqual([[landed.mergeSha, 'track']]);
    expect(existsSync(join(repo, 'src', 'first.ts'))).toBe(false);
    expect(result.reverted).toEqual([landed.mergeSha]);
  });

  it('changes nothing when the revert conflicts, and names the file', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'shared.ts', 'line 1\nline 2 by the track\nline 3\n', 'work');
    await tracks.landTrack(project(), 'Alpha', NO_SESSIONS);
    commitFile(repo, 'shared.ts', 'line 1\nline 2 rewritten later\nline 3\n', 'later edit');
    const head = git(repo, 'rev-parse', 'HEAD');
    const docBefore = readFileSync(join(repo, 'PROJECT.md'), 'utf-8');
    const d = deps();

    await expect(planAndRun({}, d)).rejects.toMatchObject({
      status: 409,
      conflicts: ['shared.ts'],
      message: expect.stringMatching(/conflicts with later work\. Nothing was changed\./),
    });

    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(repo, 'PROJECT.md'), 'utf-8')).toBe(docBefore);
    expect(tracks.listTrackBranches(repo)).toHaveLength(1);
  });

  it('names the factory units it had already cancelled when the revert conflicts', async () => {
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'shared.ts', 'line 1\nline 2 by the track\nline 3\n', 'work');
    await tracks.landTrack(project(), 'Alpha', NO_SESSIONS);
    commitFile(repo, 'shared.ts', 'line 1\nline 2 rewritten later\nline 3\n', 'later edit');
    factory.createItem({ projectCwd: repo, featureId: 'f-aaaaaa', trackName: 'Alpha', workflow: 'track' });
    factory.createItem({ projectCwd: repo, featureId: 'f-bbbbbb', trackName: 'Alpha', workflow: 'feature' });
    const d = deps();

    const error = await planAndRun({}, d).then(
      () => null,
      (e: Error) => e
    );

    expect(d.cancelFactoryUnit).toHaveBeenCalledTimes(2);
    expect(error?.message).toContain('stays cancelled');
    expect(error?.message).toContain('"Alpha" (f-aaaaaa)');
    expect(error?.message).toContain('"Second step" (f-bbbbbb)');
    expect(error?.message).not.toContain('Nothing was changed');
  });

  it('refuses while the uncommitted files cannot be read, and keeps them', async () => {
    // Read as "none", they pass the clean-checkout check, and a revert that conflicts resets over them.
    const t = await branchedTrack(project(), 'Alpha');
    commitFile(t.worktreePath, 'shared.ts', 'line 1\nline 2 by the track\nline 3\n', 'work');
    await tracks.landTrack(project(), 'Alpha', NO_SESSIONS);
    commitFile(repo, 'shared.ts', 'line 1\nline 2 rewritten later\nline 3\n', 'later edit');
    commitFile(repo, 'mine.ts', 'committed\n', 'mine');
    writeFileSync(join(repo, 'mine.ts'), 'not committed yet\n');

    status.fails = true;
    try {
      await expect(planAndRun()).rejects.toMatchObject({ status: 503, message: expect.stringContaining('could not be read') });
    } finally {
      status.fails = false;
    }
    expect(readFileSync(join(repo, 'mine.ts'), 'utf-8')).toBe('not committed yet\n');
  });
});

describe('factory units of the track', () => {
  it('cancels the track unit before the revert, and leaves other tracks alone', async () => {
    factory.createItem({ projectCwd: repo, featureId: 'f-aaaaaa', trackName: 'Alpha', workflow: 'track' });
    factory.createItem({ projectCwd: repo, featureId: 'f-bbbbbb', trackName: 'Alpha', workflow: 'track' });
    factory.createItem({ projectCwd: repo, featureId: 'f-cccccc', trackName: 'Beta', workflow: 'track' });

    const { plan, result, deps: d } = await planAndRun();

    expect(plan.cancel.map((u) => u.unitId)).toEqual(['track:Alpha']);
    expect(d.cancelFactoryUnit).toHaveBeenCalledTimes(1);
    expect(result.cancelled).toBe(1);
    expect(factory.getItem(repo, 'f-bbbbbb')?.status).toBe('cancelled');
    expect(factory.getItem(repo, 'f-cccccc')?.status).toBe('open');
  });

  it('refuses before cancelling or reverting anything when a unit cannot be cancelled', async () => {
    const sha = mergeLikeAJob('First step', 'src/first.ts', { jobId: 'job-1', featureId: 'f-aaaaaa' });
    factory.createItem({ projectCwd: repo, featureId: 'f-bbbbbb', trackName: 'Alpha', workflow: 'track' });
    const d = deps('the terminal session "x" (s-1) holds "Alpha"');

    await expect(planAndRun({}, d)).rejects.toMatchObject({ status: 409 });
    expect(d.cancelFactoryUnit).not.toHaveBeenCalled();
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('reverts a factory merge, found by its Feature trailers', async () => {
    git(repo, 'checkout', '-q', '-b', 'factory/alpha');
    commitFile(repo, 'src/alpha.ts', 'export const a = 1;\n', 'feature work');
    git(repo, 'checkout', '-q', 'main');
    git(
      repo,
      'merge',
      '-q',
      '--no-ff',
      'factory/alpha',
      ...multiFeatureMergeMessageArgs('Alpha', { jobId: 'mq-1', featureIds: ['f-aaaaaa', 'f-bbbbbb'] })
    );
    const sha = git(repo, 'rev-parse', 'HEAD');

    const { plan, result } = await planAndRun();

    expect(plan.merges.map((m) => [m.sha, m.via])).toEqual([[sha, 'trailer']]);
    expect(result.reverted).toEqual([sha]);
    expect(existsSync(join(repo, 'src', 'alpha.ts'))).toBe(false);
  });
});

describe('old jobs merged straight into main', () => {
  it('reverts an old job by its recorded merge sha', async () => {
    const sha = mergeLikeAJob('First step', 'src/first.ts');
    oldJob({ id: 'job-done', featureId: 'f-aaaaaa', title: 'First step', mergeSha: sha });

    const { plan, result } = await planAndRun();

    expect(plan.merges).toMatchObject([{ sha, via: 'job' }]);
    expect(existsSync(join(repo, 'src', 'first.ts'))).toBe(false);
    expect(result.reverted).toEqual([sha]);
  });

  it('finds a discarded job’s merge by its exact message, newest first', async () => {
    const first = mergeLikeAJob('First step', 'src/first.ts');
    const second = mergeLikeAJob('Second step', 'src/second.ts');

    const plan = await planTrackDelete(project(), 'Alpha', []);

    expect(plan.merges.map((m) => [m.sha, m.via])).toEqual([
      [second, 'message'],
      [first, 'message'],
    ]);
  });

  it('refuses to guess when two merges share a message', async () => {
    mergeLikeAJob('First step', 'src/one.ts');
    mergeLikeAJob('First step', 'src/two.ts');

    const plan = await planTrackDelete(project(), 'Alpha', []);

    expect(plan.merges).toEqual([]);
    expect(plan.unresolved).toMatchObject([{ title: 'First step' }]);
  });

  it('finds a discarded job’s merge by its feature trailer, even when another track’s job shares the title', async () => {
    const ours = mergeLikeAJob('First step', 'src/ours.ts', { jobId: 'job-gone', featureId: 'f-aaaaaa' });
    mergeLikeAJob('First step', 'src/theirs.ts', { jobId: 'job-other', featureId: 'f-cccccc' });

    const plan = await planTrackDelete(project(), 'Alpha', []);

    expect(plan.merges.map((m) => [m.sha, m.via])).toEqual([[ours, 'trailer']]);
    expect(plan.unresolved).toEqual([]);
  });

  it('finds an old job whose row has no sha by its job id trailer', async () => {
    oldJob({ id: 'job-nosha', featureId: 'f-aaaaaa', title: 'First step' });
    const sha = mergeLikeAJob('First step', 'src/first.ts', { jobId: 'job-nosha', featureId: 'f-aaaaaa' });

    const plan = await planTrackDelete(project(), 'Alpha', []);

    expect(plan.merges.map((m) => [m.sha, m.via])).toEqual([[sha, 'trailer']]);
  });

  it('never matches a merge that carries a trailer by its message alone', async () => {
    // Beta's feature, same title as Alpha's: its trailer says whose it is.
    mergeLikeAJob('First step', 'src/beta.ts', { jobId: 'job-beta', featureId: 'f-cccccc' });

    const plan = await planTrackDelete(project(), 'Alpha', []);

    expect(plan.merges).toEqual([]);
    expect(plan.unresolved).toEqual([]);
  });

  it('refuses before touching anything when a revert meets a dirty checkout', async () => {
    mergeLikeAJob('First step', 'src/first.ts');
    factory.createItem({ projectCwd: repo, featureId: 'f-bbbbbb', trackName: 'Alpha', workflow: 'track' });
    writeFileSync(join(repo, 'dirty.ts'), 'wip\n');
    const d = deps();

    await expect(planAndRun({}, d)).rejects.toMatchObject({ status: 409 });
    expect(d.cancelFactoryUnit).not.toHaveBeenCalled();
    expect(existsSync(join(repo, 'src', 'first.ts'))).toBe(true);
  });
});

describe('the spec rule', () => {
  const specOf = async () => (await planTrackDelete(project(), 'Alpha', [])).specs[0];

  it('deletes a committed, clean spec by default', async () => {
    expect(await specOf()).toMatchObject({ state: 'committed', defaultDelete: true, offered: true });
  });

  it('keeps a committed spec with local edits, offered unticked', async () => {
    writeFileSync(join(repo, 'project', 'alpha.md'), '# Alpha\n\nedited\n');
    expect(await specOf()).toMatchObject({ state: 'edited', defaultDelete: false, offered: true });
  });

  it('deletes a never-committed spec when the whole plan is a draft', async () => {
    git(repo, 'rm', '-q', '--cached', 'project/alpha.md');
    writeFileSync(join(repo, 'PROJECT.md'), '## Track: Beta\n- [ ] `f-cccccc` Unrelated\n');
    git(repo, 'commit', '-q', '-am', 'plan without Alpha');
    writeFileSync(join(repo, 'PROJECT.md'), DOC);
    expect(await specOf()).toMatchObject({ state: 'draft', defaultDelete: true });
  });

  it('keeps a never-committed spec written after the committed lines', async () => {
    git(repo, 'rm', '-q', '--cached', 'project/alpha.md');
    git(repo, 'commit', '-q', '-m', 'untrack the spec');
    expect(await specOf()).toMatchObject({ state: 'late-draft', defaultDelete: false, offered: true });
  });

  it('never offers a spec another track still references', async () => {
    writeFileSync(
      join(repo, 'PROJECT.md'),
      DOC.replace('- [ ] `f-cccccc` Unrelated', '- [ ] `f-cccccc` Unrelated → project/alpha.md')
    );
    const spec = await specOf();
    expect(spec).toMatchObject({ offered: false, defaultDelete: false });
    expect(spec.referencedBy).toEqual(['f-cccccc in "Beta"']);
  });
});

describe('a spec behind a linked folder', () => {
  let outside: string;
  const link = () => join(repo, 'linked');
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), 'cr-tdel-outside-'));
    writeFileSync(join(outside, 'alpha.md'), 'not the project\n');
    writeFileSync(join(repo, 'PROJECT.md'), DOC.replaceAll('project/alpha.md', 'linked/alpha.md'));
  });
  // The link first, so removing the folders never goes through it.
  afterEach(() => {
    unlinkSync(link());
    rmSync(outside, { recursive: true, force: true });
  });

  it('never offers or deletes a file outside the project', async () => {
    symlinkSync(outside, link(), 'junction');
    const { plan, result } = await planAndRun({ deleteSpecs: ['linked/alpha.md'] });
    expect(plan.specs[0]).toMatchObject({ offered: false, defaultDelete: false });
    expect(plan.specs[0].note).toContain('outside the project');
    expect(result.specsDeleted).toEqual([]);
    expect(readFileSync(join(outside, 'alpha.md'), 'utf-8')).toBe('not the project\n');
  });

  it('deletes one whose link stays inside the project', async () => {
    symlinkSync(join(repo, 'project'), link(), 'junction');
    const { result } = await planAndRun({ deleteSpecs: ['linked/alpha.md'] });
    expect(result.specsDeleted).toEqual(['linked/alpha.md']);
    expect(existsSync(join(repo, 'project', 'alpha.md'))).toBe(false);
  });

  it('checks again at the delete, not only in the plan', async () => {
    symlinkSync(join(repo, 'project'), link(), 'junction');
    factory.createItem({ projectCwd: repo, featureId: 'f-aaaaaa', trackName: 'Alpha', workflow: 'track' });
    // Cancelling runs between the re-plan and the edits: repoint the link there.
    const d = deps();
    d.cancelFactoryUnit.mockImplementation(async () => {
      unlinkSync(link());
      symlinkSync(outside, link(), 'junction');
    });
    const { plan, result } = await planAndRun({ deleteSpecs: ['linked/alpha.md'] }, d);
    expect(plan.specs[0].offered).toBe(true);
    expect(result.specsDeleted).toEqual([]);
    expect(existsSync(join(outside, 'alpha.md'))).toBe(true);
  });
});

describe('reverting with a linked folder in the checkout (f-qo8ljw)', () => {
  let base: string;
  let outside: string;
  let links: string[];
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'cr-tdel-outside-'));
    outside = join(base, 'target');
    mkdirSync(outside);
    links = [];
  });
  // The links first, so removing the folders never goes through one.
  afterEach(() => {
    for (const l of links) unlinkSync(l);
    rmSync(base, { recursive: true, force: true });
  });
  const linkTo = (target: string, path: string) => {
    symlinkSync(target, path, 'junction');
    links.push(path);
  };
  /** Moves the checkout's folder outside the repository and links to it from where it was. */
  const moveOut = (rel: string) => {
    rmSync(outside, { recursive: true });
    renameSync(join(repo, rel), outside);
    linkTo(outside, join(repo, rel));
  };

  /** Refused, naming `folder`, with the units, the track's branch, main and the files behind the link as they were. */
  async function expectRefused(folder: string): Promise<void> {
    factory.createItem({ projectCwd: repo, featureId: 'f-aaaaaa', trackName: 'Alpha', workflow: 'track' });
    const files = () => readdirSync(outside).map((f) => [f, readFileSync(join(outside, f), 'hex')]);
    const state = () => ({
      outside: files(),
      head: git(repo, 'rev-parse', 'HEAD'),
      status: git(repo, 'status', '--porcelain', '--untracked-files=all'),
      doc: readFileSync(join(repo, 'PROJECT.md'), 'utf-8'),
      branches: git(repo, 'branch', '--format=%(refname:short)'),
      rows: tracks.listTrackBranches(repo),
      worktrees: tracks.listTrackBranches(repo).map((r) => existsSync(r.worktreePath)),
    });
    const before = state();
    const d = deps();

    const error = await planAndRun({}, d).catch((e: Error) => e);

    expect(error).toBeInstanceOf(TrackDeleteError);
    expect(error).toMatchObject({ status: 409, message: expect.stringContaining(`elsewhere: ${folder}.`) });
    expect(d.cancelFactoryUnit).not.toHaveBeenCalled();
    expect(factory.getItem(repo, 'f-aaaaaa')?.status).toBe('open');
    expect(state()).toEqual(before);
  }

  it('refuses when a tracked folder is a link, though the files behind it match HEAD', async () => {
    mergeLikeAJob('First step', 'ñandú/first.ts', { jobId: 'job-1', featureId: 'f-aaaaaa' });
    const t = await branchedTrack(project(), 'Alpha');
    moveOut('ñandú');
    // Elsewhere git sees the link itself, and the checkout is not clean.
    if (process.platform === 'win32') expect(git(repo, 'status', '--porcelain')).toBe('');

    await expectRefused('ñandú');

    expect(existsSync(t.worktreePath)).toBe(true);
  });

  it('refuses for a tracked folder the commits never touched, which the reset would rewrite', async () => {
    commitFile(repo, 'lib/other.ts', 'other\n', 'unrelated');
    mergeLikeAJob('First step', 'src/first.ts', { jobId: 'job-1', featureId: 'f-aaaaaa' });
    moveOut('lib');
    await expectRefused('lib');
  });

  it('refuses for the old folder of a file the commit renamed, which HEAD no longer has', async () => {
    commitFile(repo, 'old/first.ts', 'export const first = 1;\n', 'before');
    git(repo, 'checkout', '-q', '-b', 'job/rename');
    mkdirSync(join(repo, 'new'));
    git(repo, 'mv', 'old/first.ts', 'new/first.ts');
    git(repo, 'commit', '-q', '-m', 'rename');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--no-ff', 'job/rename', ...jobMergeMessageArgs('First step', { jobId: 'job-1', featureId: 'f-aaaaaa' }));
    rmSync(join(repo, 'old'), { recursive: true, force: true });
    // Ignored, so the checkout is clean and only the link can refuse it.
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'old\n');
    linkTo(outside, join(repo, 'old'));
    writeFileSync(join(outside, 'mine.ts'), 'not ours\n');
    expect(git(repo, 'status', '--porcelain')).toBe('');
    await expectRefused('old');
  });

  it('goes ahead when nothing is reverted', async () => {
    mergeLikeAJob('First step', 'src/first.ts', { jobId: 'job-1', featureId: 'f-aaaaaa' });
    moveOut('src');
    const { result } = await planAndRun({ revert: [], deleteSpecs: [] });
    expect(result.reverted).toEqual([]);
    expect(readFileSync(join(repo, 'PROJECT.md'), 'utf-8')).not.toContain('Alpha');
    expect(existsSync(join(outside, 'first.ts'))).toBe(true);
  });

  it('ignores a link that holds nothing tracked, and one on the way to the project', async () => {
    commitFile(repo, '.gitignore', 'node_modules\n', 'ignore');
    mergeLikeAJob('First step', 'src/first.ts', { jobId: 'job-1', featureId: 'f-aaaaaa' });
    writeFileSync(join(outside, 'dep.js'), 'dep\n');
    linkTo(outside, join(repo, 'node_modules'));
    const real = repo;
    const via = join(base, 'via');
    linkTo(real, via);
    repo = via;
    try {
      const { plan, result } = await planAndRun();
      expect(result.reverted).toEqual(plan.merges.map((m) => m.sha));
      expect(result.reverted).toHaveLength(1);
    } finally {
      repo = real;
    }
    expect(existsSync(join(repo, 'src', 'first.ts'))).toBe(false);
    expect(readFileSync(join(outside, 'dep.js'), 'utf-8')).toBe('dep\n');
  });
});

describe('staleness and the session log', () => {
  it('refuses a stale plan and changes nothing', async () => {
    const plan = await planTrackDelete(project(), 'Alpha', []);
    commitFile(repo, 'moved.ts', 'x\n', 'HEAD moved');

    await expect(
      executeTrackDelete(project(), 'Alpha', { token: plan.token, revert: [], deleteSpecs: [] }, deps())
    ).rejects.toMatchObject({ status: 409 });
    expect(readFileSync(join(repo, 'PROJECT.md'), 'utf-8')).toContain('Alpha');
  });

  it('removes the track’s SESSION-LOG phase group and no other', async () => {
    writeFileSync(
      join(repo, 'SESSION-LOG.md'),
      [
        '# Session Log',
        '',
        '<!-- claude-remote-phases',
        '[',
        '  { "group": "Alpha", "source": "PROJECT.md", "items": [',
        '    { "id": "f-aaaaaa", "title": "First step", "status": "pending", "sessionIds": [] }',
        '  ]},',
        '  { "group": "Beta", "source": "PROJECT.md", "items": [',
        '    { "id": "f-cccccc", "title": "Unrelated", "status": "pending", "sessionIds": [] }',
        '  ]}',
        ']',
        '-->',
        '',
      ].join('\n')
    );

    const { plan } = await planAndRun({ deleteSpecs: [] });

    expect(plan.sessionLogGroup).toBe(true);
    const log = readFileSync(join(repo, 'SESSION-LOG.md'), 'utf-8');
    expect(log).not.toContain('"Alpha"');
    expect(log).toContain('"Beta"');
  });

  it('says code on main is not attributed for a track that never had a branch', async () => {
    writeFileSync(join(repo, 'src.ts'), 'written on main\n');
    const plan = await planTrackDelete(project(), 'Alpha', []);
    expect(plan.unattributed).toEqual({ dirtyFiles: 1 });
  });
});

describe('a spec reached through a linked folder inside the project', () => {
  const link = () => join(repo, 'linked');
  const specs = async () => (await planTrackDelete(project(), 'Alpha', [])).specs;
  const linkedDoc = DOC.replaceAll('project/alpha.md', 'linked/alpha.md');
  beforeEach(() => {
    writeFileSync(join(repo, 'PROJECT.md'), linkedDoc);
    git(repo, 'commit', '-q', '-am', 'plan through the link');
    // Ignored, or git lists the junction as uncommitted work and no revert runs.
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'linked\n');
    // A junction needs no privilege on Windows; the type is ignored elsewhere.
    symlinkSync(join(repo, 'project'), link(), 'junction');
  });
  // The link first, so removing the repo never goes through it.
  afterEach(() => unlinkSync(link()));

  it('reads a committed spec as committed, and local edits as edits', async () => {
    expect(await specs()).toMatchObject([
      { path: 'linked/alpha.md', file: 'project/alpha.md', state: 'committed', defaultDelete: true },
    ]);
    writeFileSync(join(repo, 'project', 'alpha.md'), 'edited\n');
    expect(await specs()).toMatchObject([{ state: 'edited', defaultDelete: false }]);
  });

  it('keeps one another track lists by its real path', async () => {
    writeFileSync(
      join(repo, 'PROJECT.md'),
      linkedDoc.replace('- [ ] `f-cccccc` Unrelated', '- [ ] `f-cccccc` Unrelated → project/alpha.md')
    );
    expect(await specs()).toMatchObject([{ offered: false, referencedBy: ['f-cccccc in "Beta"'] }]);
  });

  it('keeps one a tracked file names by its real path', async () => {
    commitFile(repo, 'notes.md', 'see project/alpha.md\n', 'notes');
    expect(await specs()).toMatchObject([{ offered: false, referencedBy: ['notes.md'] }]);
  });

  it('lists a file named both ways once', async () => {
    writeFileSync(join(repo, 'PROJECT.md'), DOC.replace('project/alpha.md', 'linked/alpha.md'));
    expect(await specs()).toMatchObject([{ path: 'linked/alpha.md', file: 'project/alpha.md' }]);
  });

  it('commits the deletion of the real file with the reverts', async () => {
    mergeLikeAJob('First step', 'src/first.ts');
    const { result } = await planAndRun();
    expect(result.specsDeleted).toEqual(['linked/alpha.md']);
    expect(existsSync(join(repo, 'project', 'alpha.md'))).toBe(false);
    expect(git(repo, 'show', '--name-status', '--format=', result.committed as string)).toContain('D\tproject/alpha.md');
  });
});
