import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeTemp } from './helpers/run-temp.js';
import { testRepo } from './helpers/test-repo.js';
import { gitStatusEntries, requireStatus } from '../src/server/utils/git.js';

let root: string;
let repo: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cr-git-status-'));
  repo = join(root, 'repo');
  testRepo(repo, { 'a.ts': 'a\n' });
});
afterAll(() => removeTemp(root));

describe('gitStatusEntries', () => {
  it('never writes the index, or another git opening it at that moment fails on Windows', async () => {
    // Same content, new time: what makes a plain `git status` refresh the index and write it back.
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(repo, 'a.ts'), old, old);
    writeFileSync(join(repo, 'new.ts'), 'n\n');
    const before = readFileSync(join(repo, '.git', 'index'));

    expect(await gitStatusEntries(repo)).toEqual([{ path: 'new.ts', staged: '?', untracked: true }]);
    expect(readFileSync(join(repo, '.git', 'index')).equals(before)).toBe(true);
  });

  it('tells "could not be read" from "nothing uncommitted"', async () => {
    const bare = join(root, 'no-repo');
    mkdirSync(bare);
    const entries = await gitStatusEntries(bare);
    expect(entries).toBeNull();
    expect(() => requireStatus(entries, bare)).toThrow(/could not be read/);
    expect(requireStatus([], bare)).toEqual([]);
  });
});
