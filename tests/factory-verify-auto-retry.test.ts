import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { join } from 'path';
import { writeFileSync } from 'fs';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * Which verify-parked merge entries a later merge runs again (merge-queue.ts
 * verifyParksFixedBy), and the failing files it reads for each (verify-runs.ts
 * lastFailedFiles). A real database in a temp folder; no git. The queue doing it
 * end to end is in factory-merge-queue.test.ts.
 */

const dataDir = makeTmpDataDir('verify-auto-retry');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase } = await import('../src/server/db/schema.js');
const { verifyParksFixedBy } = await import('../src/server/factory/merge-queue.js');
const { lastFailedFiles, recordVerifyRun } = await import('../src/server/factory/verify-runs.js');
type MergeRecord = import('../src/server/factory/merge-queue-store.js').MergeRecord;

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => closeDatabase());

const record = (id: string, baseBranch = 'main') => ({ id, baseBranch }) as MergeRecord;

describe('verifyParksFixedBy', () => {
  it('picks the entries on the same base whose failing files the merge changed', () => {
    const parked = [
      { record: record('hit'), failedFiles: ['tests/a.test.ts', 'tests/b.test.ts'] },
      { record: record('other-file'), failedFiles: ['tests/c.test.ts'] },
      { record: record('other-base', 'track/t'), failedFiles: ['tests/a.test.ts'] },
    ];
    expect(verifyParksFixedBy('main', ['src/x.ts', 'tests/b.test.ts'], parked).map((r) => r.id)).toEqual(['hit']);
  });

  it('matches Windows separators and a leading ./ in the failing files', () => {
    const parked = [{ record: record('hit'), failedFiles: ['.\\tests\\a.test.ts'] }];
    expect(verifyParksFixedBy('main', ['tests/a.test.ts\r'], parked).map((r) => r.id)).toEqual(['hit']);
  });

  it('runs nothing again when the merge changed none of them', () => {
    expect(verifyParksFixedBy('main', [], [{ record: record('p'), failedFiles: ['tests/a.test.ts'] }])).toEqual([]);
  });
});

describe('lastFailedFiles', () => {
  const run = (mergeId: string, rerun: boolean, status: 'passed' | 'failed' | 'timeout', files: string[]) =>
    recordVerifyRun({ projectCwd: dataDir, mergeId, command: 'npm test', rerun, status, passed: null, failed: null, files, durationMs: 1, startedAt: new Date().toISOString() });

  it("reads the newest failed full run's files, not a re-run's", () => {
    run('mq-1', false, 'failed', ['tests/old.test.ts']);
    run('mq-1', false, 'failed', ['tests/a.test.ts', 'tests/b.test.ts']);
    run('mq-1', true, 'failed', ['tests/b.test.ts']);
    run('mq-2', false, 'failed', ['tests/other.test.ts']);
    expect(lastFailedFiles('mq-1')).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
  });

  it('is empty with no failed run, or one that named no file', () => {
    run('mq-3', false, 'passed', []);
    expect(lastFailedFiles('mq-3')).toEqual([]);
    run('mq-4', false, 'timeout', []);
    expect(lastFailedFiles('mq-4')).toEqual([]);
    expect(lastFailedFiles('mq-none')).toEqual([]);
  });
});
