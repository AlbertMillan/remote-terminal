import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { linkedFolders, passesThroughLink, resolveInWorktree } from '../src/server/worktrees/resolve.js';

describe('resolveInWorktree', () => {
  let base: string;
  let root: string;
  let outside: string;
  // A junction needs no privilege on Windows; the type is ignored elsewhere.
  const link = (target: string, path: string) => symlinkSync(target, path, 'junction');

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'resolve-')));
    root = join(base, 'wt');
    outside = join(base, 'outside');
    mkdirSync(join(root, 'project'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(root, 'project', 'a.md'), 'a');
  });

  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('resolves existing and not-yet-existing paths inside', () => {
    expect(resolveInWorktree(root, 'project/a.md')).toBe(join(root, 'project', 'a.md'));
    expect(resolveInWorktree(root, 'project/new.md')).toBe(join(root, 'project', 'new.md'));
    expect(resolveInWorktree(root, 'not/yet/new.md')).toBe(join(root, 'not', 'yet', 'new.md'));
    expect(resolveInWorktree(root, 'project/a.md/under-a-file')).toBe(join(root, 'project', 'a.md', 'under-a-file'));
  });

  it('refuses the root and lexical escapes', () => {
    expect(resolveInWorktree(root, '.')).toBeNull();
    expect(resolveInWorktree(root, '../outside/new.md')).toBeNull();
    expect(resolveInWorktree(root, join(outside, 'new.md'))).toBeNull();
  });

  it('refuses anything under a linked folder that leaves the worktree', () => {
    writeFileSync(join(outside, 'there.md'), 'x');
    link(outside, join(root, 'out'));
    expect(resolveInWorktree(root, 'out/there.md')).toBeNull();
    expect(resolveInWorktree(root, 'out/new.md')).toBeNull();
    expect(resolveInWorktree(root, 'out/not/yet/new.md')).toBeNull();
  });

  it('refuses a link whose target does not exist', () => {
    link(join(outside, 'gone'), join(root, 'dangling'));
    expect(resolveInWorktree(root, 'dangling')).toBeNull();
    expect(resolveInWorktree(root, 'dangling/new.md')).toBeNull();
  });

  it('follows a linked folder that stays inside', () => {
    link(join(root, 'project'), join(root, 'alias'));
    expect(resolveInWorktree(root, 'alias/new.md')).toBe(join(root, 'project', 'new.md'));
  });

  it('resolves a new file when the worktree is reached through a link', () => {
    const via = join(base, 'via');
    link(root, via);
    expect(resolveInWorktree(via, 'new.md')).toBe(join(root, 'new.md'));
    expect(resolveInWorktree(via, 'project/new.md')).toBe(join(root, 'project', 'new.md'));
  });

  it('keeps the lexical path when the worktree is not there', () => {
    const missing = join(base, 'missing');
    expect(resolveInWorktree(missing, 'project/new.md')).toBe(join(missing, 'project', 'new.md'));
  });

  it('tells a path reached through a link, wherever the link leads', () => {
    link(outside, join(root, 'out'));
    link(join(root, 'project'), join(root, 'alias'));
    for (const rel of ['out', 'out/there.md', 'alias/a.md', 'alias/new.md']) {
      expect(passesThroughLink(root, rel), rel).toBe(true);
    }
    for (const rel of ['project/a.md', 'project/new.md', 'not/yet/new.md', 'project/a.md/under-a-file']) {
      expect(passesThroughLink(root, rel), rel).toBe(false);
    }
  });

  it('does not count the links on the way to the worktree itself', () => {
    const via = join(base, 'via');
    link(root, via);
    expect(passesThroughLink(via, 'project/a.md')).toBe(false);
    expect(linkedFolders(via, ['project/a.md'])).toEqual([]);
  });

  it('names the outermost linked folders on the way to a list of paths, not a path that is a link', () => {
    link(outside, join(root, 'out'));
    link(outside, join(root, 'project', 'más'));
    link(outside, join(root, 'unasked'));
    const paths = ['out', 'project/a.md', 'project/new/b.md', 'top.md'];
    expect(linkedFolders(root, paths)).toEqual([]);
    expect(linkedFolders(root, [...paths, 'project/más/x.md', 'out/deep/er/y.md', 'out/z.md'])).toEqual([
      'out',
      'project/más',
    ]);
  });
});
