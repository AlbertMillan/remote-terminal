import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeTemp } from './helpers/run-temp.js';
import { slowestFiles } from './helpers/test-cost-report.js';
import { testRepo } from './helpers/test-repo.js';

/** What keeps the test suites fast (docs/verify-speed.md, "Keeping it so"). */

describe('slowestFiles', () => {
  it('lists the five slowest, slowest first, and counts the processes of all', () => {
    const files = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ name: `t${n}.test.ts`, ms: n * 1000, tests: n, processes: 10 }));
    const [head, ...lines] = slowestFiles(files).split('\n');
    expect(head).toBe('Slowest test files, of 7 that started 70 processes:');
    expect(lines.map((l) => /t\d/.exec(l)?.[0])).toEqual(['t7', 't6', 't5', 't4', 't3']);
    expect(lines[0]).toBe('    7.0s  t7.test.ts  (7 tests, 10 processes)');
  });
});

describe('testRepo', () => {
  const root = mkdtempSync(join(tmpdir(), 'cr-test-repo-'));
  afterAll(() => removeTemp(root));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();

  it('gives each caller a clean repository of its own', () => {
    const [a, b] = [join(root, 'a'), join(root, 'b')];
    for (const dir of [a, b]) testRepo(dir, { 'PROJECT.md': 'plan\n', 'src/x.ts': 'x\n' });
    expect(git(a, 'status', '--porcelain')).toBe('');
    expect(git(a, 'log', '--format=%s %an', 'main')).toBe('plan Test');
    writeFileSync(join(a, 'src', 'x.ts'), 'changed\n');
    git(a, 'commit', '-q', '-am', 'only here');
    expect(git(b, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(git(b, 'status', '--porcelain')).toBe('');
  });
});
