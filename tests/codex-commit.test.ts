import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';
import { testRepo } from './helpers/test-repo.js';
import { commitForCodex, worktreeLinkIntact, type CommitDeps } from '../src/server/codex/commit.js';
import type { SessionMetadata } from '../src/server/sessions/types.js';

/** The commit of a started Codex session (docs/codex-sessions.md, "Commits"), in a real worktree. */

let main: string;
let wt: string;
let caller: Partial<SessionMetadata>;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const deps: CommitDeps = {
  getSession: () => caller as SessionMetadata,
  trackBranchFor: (cwd) => (cwd === wt ? { worktreePath: wt, projectCwd: main, trackName: 'T' } : null),
};
const commit = (files: unknown, message: unknown = 'msg') => commitForCodex(deps, 's', { files, message });

beforeEach(() => {
  const dir = makeTmpDataDir('codex-commit');
  main = join(dir, 'main');
  wt = join(dir, 'wt');
  testRepo(main, { 'a.txt': 'a\n', 'dir/b.txt': 'b\n' });
  git(main, 'worktree', 'add', '-q', '-b', 'track/t', wt);
  caller = { agentKind: 'codex', spawnedBy: 'parent', cwd: wt, access: null };
});
afterEach(() => rmSync(join(main, '..'), { recursive: true, force: true }));

describe('commitForCodex', () => {
  it('commits the files named, new, changed and deleted, and nothing else', async () => {
    writeFileSync(join(wt, 'a.txt'), 'changed\n');
    writeFileSync(join(wt, '[a].txt'), 'a name that is a glob\n');
    unlinkSync(join(wt, 'dir', 'b.txt'));
    writeFileSync(join(wt, 'left.txt'), 'not named\n');
    const result = await commit(['./a.txt', '[a].txt', 'dir\\b.txt'], 'Subject "quoted" $HOME\n\nBody');
    expect(result.files).toEqual(['a.txt', '[a].txt', 'dir/b.txt']);
    expect(git(wt, 'log', '-1', '--format=%h %B')).toBe(`${result.sha} Subject "quoted" $HOME\n\nBody`);
    expect(git(wt, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort()).toEqual(['A\t[a].txt', 'D\tdir/b.txt', 'M\ta.txt']);
    expect(git(wt, 'status', '--porcelain')).toBe('?? left.txt');
  });

  it('refuses a path outside, in .git, a folder, an option and a file nobody has', async () => {
    writeFileSync(join(wt, 'a.txt'), 'changed\n');
    for (const bad of ['../main/a.txt', join(main, 'a.txt'), '.git', '.git/config', '.', 'dir', '--all', 'gone.txt', '*.txt']) {
      await expect(commit([bad]), bad).rejects.toMatchObject({ status: 400 });
    }
    for (const bad of [undefined, [], 'a.txt', [1]]) await expect(commit(bad)).rejects.toMatchObject({ status: 400 });
    await expect(commit(['a.txt'], ' \n')).rejects.toMatchObject({ status: 400 });
    expect(git(wt, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('is only for a started Codex builder in a track worktree', async () => {
    const as = (over: Partial<SessionMetadata>) => {
      caller = { agentKind: 'codex', spawnedBy: 'parent', cwd: wt, access: null, ...over };
      return commit(['a.txt']);
    };
    await expect(as({ agentKind: 'claude' })).rejects.toMatchObject({ status: 403 });
    await expect(as({ spawnedBy: null })).rejects.toMatchObject({ status: 403 });
    await expect(as({ access: 'read' })).rejects.toMatchObject({ status: 403 });
    await expect(as({ cwd: main })).rejects.toMatchObject({ status: 400 });
  });

  it('refuses while a commit hook exists, wherever the hooks are, and runs none', async () => {
    writeFileSync(join(wt, 'a.txt'), 'changed\n');
    const hook = join(main, '.git', 'hooks', 'pre-commit');
    mkdirSync(join(main, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\ntouch ran\n', { mode: 0o755 });
    await expect(commit(['a.txt'])).rejects.toThrow(/git hook \(pre-commit\).*ask the session that started you/);
    unlinkSync(hook);
    mkdirSync(join(wt, '.husky'));
    writeFileSync(join(wt, '.husky', 'commit-msg'), '#!/bin/sh\ntouch ran\n', { mode: 0o755 });
    git(main, 'config', 'core.hooksPath', '.husky');
    await expect(commit(['a.txt'])).rejects.toThrow(/git hook \(commit-msg\)/);
    expect(existsSync(join(wt, 'ran'))).toBe(false);
  });

  it('refuses a .git file that no longer points where git put it, before running git', async () => {
    writeFileSync(join(wt, 'a.txt'), 'changed\n');
    const link = readFileSync(join(wt, '.git'), 'utf-8');
    expect(worktreeLinkIntact(wt, main)).toBe(true);
    // Its own folder, whose config would choose what git runs.
    mkdirSync(join(wt, 'fake'));
    // Gone first: git marks the file hidden on Windows, where writing over one fails.
    unlinkSync(join(wt, '.git'));
    writeFileSync(join(wt, '.git'), `gitdir: ${join(wt, 'fake')}\n`);
    await expect(commit(['a.txt'])).rejects.toMatchObject({ status: 409 });
    writeFileSync(join(wt, '.git'), link);
    const admin = /^gitdir: (.+)$/m.exec(link)![1].trim();
    writeFileSync(join(admin, 'commondir'), `${join(wt, 'fake')}\n`);
    expect(worktreeLinkIntact(wt, main)).toBe(false);
  });

  it('stops a commit that waits for a signing passphrase, commits nothing, and leaves the worktree usable', async () => {
    writeFileSync(join(wt, 'a.txt'), 'changed\n');
    const gpg = join(main, '..', 'gpg.sh');
    writeFileSync(gpg, '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
    git(main, 'config', 'gpg.program', gpg.replace(/\\/g, '/'));
    git(main, 'config', 'commit.gpgsign', 'true');
    await expect(commitForCodex({ ...deps, timeoutMs: 1500 }, 's', { files: ['a.txt'], message: 'm' })).rejects.toThrow(/Nothing was committed.*passphrase/);
    expect(git(wt, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(git(wt, 'diff', '--cached', '--name-only')).toBe('');
    git(main, 'config', 'commit.gpgsign', 'false');
    expect((await commit(['a.txt'])).files).toEqual(['a.txt']);
  });

  it('refuses during a merge, and leaves nothing staged when git refuses', async () => {
    await expect(commit(['a.txt'])).rejects.toMatchObject({ status: 409 }); // nothing changed
    const admin = /^gitdir: (.+)$/m.exec(readFileSync(join(wt, '.git'), 'utf-8'))![1].trim();
    writeFileSync(join(admin, 'MERGE_HEAD'), `${git(wt, 'rev-parse', 'HEAD')}\n`);
    writeFileSync(join(wt, 'a.txt'), 'changed\n');
    await expect(commit(['a.txt'])).rejects.toThrow(/merge in progress/);
    unlinkSync(join(admin, 'MERGE_HEAD'));
    writeFileSync(join(wt, '.gitignore'), 'ignored.txt\n');
    writeFileSync(join(wt, 'ignored.txt'), 'x');
    await expect(commit(['a.txt', 'ignored.txt'])).rejects.toMatchObject({ status: 409 });
    expect(git(wt, 'diff', '--cached', '--name-only')).toBe('');
  });
});
