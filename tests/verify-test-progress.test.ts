import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  LineSplitter,
  TestOutputParser,
  failureInsideDiff,
  parseTestOutput,
  rerunCommand,
  retryDecision,
  verifyTimeout,
  type TestCounts,
} from '../src/server/qa/test-progress.js';

/**
 * Live test counts and the merge queue's retry rules (project/factory-verify-retries.md).
 * The samples are real output, captured from `cargo test` (Windows, cargo 1.7x) and
 * vitest 4.1 with its default reporter and with the agent reporter it picks under
 * an AI agent: tests/fixtures/test-output/.
 */

const sample = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', 'test-output', name), 'utf-8');

describe('cargo test output', () => {
  it('counts each test line, names the failure with its target, and knows the binary running', () => {
    const counts = parseTestOutput(sample('cargo-test-failed.txt'));
    expect(counts).toMatchObject({ runner: 'cargo', passed: 4, failed: 1, skipped: 1 });
    expect(counts.failures).toEqual([{ file: 'tests/sidecar.rs', name: 'restarts_the_sidecar_after_a_crash' }]);
    expect(counts.running).toBe('doc-tests cs');
  });

  it('a passing run counts every test, and a unit-test target is marked as the crate', () => {
    const parser = new TestOutputParser();
    const lines = sample('cargo-test-passed.txt').split('\n');
    const runningAt: (string | null)[] = [];
    for (const line of lines) {
      parser.push(line);
      runningAt.push(parser.counts.running);
    }
    expect(parser.counts).toMatchObject({ runner: 'cargo', passed: 5, failed: 0, skipped: 1, failures: [] });
    expect(runningAt).toContain('src/lib.rs');
    expect(runningAt).toContain('tests/sidecar.rs');
  });

  it('a failure in a unit-test target is inside the diff once any Rust source changed', () => {
    const p = new TestOutputParser();
    for (const line of ['     Running unittests src\\lib.rs (target\\debug\\deps\\cs-1.exe)', 'running 1 test', 'test tests::adds ... FAILED']) p.push(line);
    const [f] = p.counts.failures;
    expect(f).toEqual({ file: 'src/lib.rs', name: 'tests::adds', crate: true });
    expect(failureInsideDiff(f, ['crates/daemon/src/queue.rs'])).toBe(true);
    expect(failureInsideDiff(f, ['README.md'])).toBe(false);
  });
});

describe('vitest output', () => {
  it('default reporter: counts per finished file, and names the failure with its suites', () => {
    const counts = parseTestOutput(sample('vitest-default-failed.txt'));
    expect(counts).toMatchObject({ runner: 'vitest', passed: 4, failed: 1, skipped: 1, final: true });
    expect(counts.failures).toEqual([{ file: 'tests/server/sidecar.test.ts', name: 'sidecar > restarts the sidecar after a crash' }]);
  });

  it('counts climb as each file line arrives, before the summary', () => {
    const p = new TestOutputParser();
    const seen: number[] = [];
    for (const line of sample('vitest-default-failed.txt').split('\n')) {
      p.push(line);
      seen.push(p.counts.passed + p.counts.failed);
    }
    // a.test.ts (2 passed, 1 skipped), b.test.ts (1), sidecar (1 passed, 1 failed).
    expect([...new Set(seen)]).toEqual([0, 2, 3, 5]);
  });

  it('agent reporter (only failing files are printed): the failure is named and the summary gives the totals', () => {
    const counts = parseTestOutput(sample('vitest-agent-failed.txt'));
    expect(counts).toMatchObject({ runner: 'vitest', passed: 4, failed: 1, skipped: 1, final: true });
    expect(counts.failures).toEqual([{ file: 'tests/server/sidecar.test.ts', name: 'sidecar > restarts the sidecar after a crash' }]);
  });

  it('reads colored output and lines split across chunks, ✓ included', () => {
    const p = new TestOutputParser();
    const split = new LineSplitter((l) => p.push(l));
    const text = '\u001b[32m ✓\u001b[39m tests/a.test.ts \u001b[2m(3 tests\u001b[22m\u001b[2m | \u001b[22m\u001b[33m1 skipped\u001b[39m\u001b[2m)\u001b[22m 3ms\n';
    for (const ch of text.slice(0, 20)) split.write(ch);
    split.write(text.slice(20));
    split.end();
    expect(p.counts).toMatchObject({ runner: 'vitest', passed: 2, skipped: 1 });
  });

  it('a file that fails to load is a failure of that file', () => {
    const counts = parseTestOutput(' RUN  v4.1.12 /x\n\n FAIL  tests/broken.test.ts [ tests/broken.test.ts ]\nError: Cannot find module\n');
    expect(counts.failures).toEqual([{ file: 'tests/broken.test.ts', name: 'the file failed' }]);
  });
});

describe('an unknown runner', () => {
  it('gives no counts at all, never invented ones', () => {
    const counts = parseTestOutput('Compiling…\nBUILD SUCCESSFUL in 4s\n12 checks passed\nok\n');
    expect(counts.runner).toBeNull();
    expect(counts.failures).toEqual([]);
  });
});

const vitestFail = (file: string): TestCounts => ({
  runner: 'vitest',
  passed: 10,
  failed: 1,
  skipped: 0,
  running: null,
  failures: [{ file, name: 'suite > it' }],
  final: true,
  complete: true,
});

describe('the retry decision', () => {
  const base = { enabled: true, command: 'npm test', timedOut: false };

  it('re-runs a failure outside the diff, only its file', () => {
    const d = retryDecision({ ...base, counts: vitestFail('tests/sidecar.test.ts'), changed: ['src/server/a.ts', 'tests/a.test.ts'] });
    expect(d).toEqual({ retry: true, files: ['tests/sidecar.test.ts'], command: 'npm test -- tests/sidecar.test.ts' });
  });

  it('parks at once on a failure inside the diff', () => {
    const d = retryDecision({ ...base, counts: vitestFail('tests/a.test.ts'), changed: ['src/server/a.ts', 'tests/a.test.ts'] });
    expect(d).toEqual({ retry: false, reason: expect.stringContaining('tests/a.test.ts') });
  });

  it('parks when one of several failures is inside the diff', () => {
    const counts = vitestFail('tests/sidecar.test.ts');
    counts.failed = 2;
    counts.failures.push({ file: 'tests/a.test.ts', name: 'x' });
    expect(retryDecision({ ...base, counts, changed: ['tests/a.test.ts'] }).retry).toBe(false);
  });

  it('never re-runs a timeout, an unnamed failure, an unreadable diff, or with the setting off', () => {
    const counts = vitestFail('tests/sidecar.test.ts');
    expect(retryDecision({ ...base, timedOut: true, counts, changed: [] }).retry).toBe(false);
    expect(retryDecision({ ...base, counts: { ...counts, failures: [] }, changed: [] }).retry).toBe(false);
    expect(retryDecision({ ...base, counts: { ...counts, failed: 3 }, changed: [] }).retry).toBe(false);
    expect(retryDecision({ ...base, counts, changed: null }).retry).toBe(false);
    expect(retryDecision({ ...base, enabled: false, counts, changed: [] }).retry).toBe(false);
  });

  it('parks a command it cannot point at the failed tests', () => {
    const d = retryDecision({ ...base, command: 'make check', counts: vitestFail('tests/sidecar.test.ts'), changed: [] });
    expect(d).toEqual({ retry: false, reason: expect.stringContaining("can't be pointed") });
  });

  it('compares paths by their tail and either slash', () => {
    expect(failureInsideDiff({ file: 'tests\\sidecar.rs', name: 'x' }, ['crates/daemon/tests/sidecar.rs'])).toBe(true);
    expect(failureInsideDiff({ file: 'tests/sidecar.rs', name: 'x' }, ['crates/daemon/tests/other.rs'])).toBe(false);
  });
});

describe('the re-run command', () => {
  it('vitest: after -- for an npm script, as they are for npx and vitest', () => {
    const counts = vitestFail('tests/a b.test.ts');
    expect(rerunCommand('npm test', counts)).toBe('npm test -- "tests/a b.test.ts"');
    expect(rerunCommand('npm run test:fast -- --bail 1', counts)).toBe('npm run test:fast -- --bail 1 "tests/a b.test.ts"');
    expect(rerunCommand('npx vitest run', counts)).toBe('npx vitest run "tests/a b.test.ts"');
  });

  it('cargo test: the failed tests by exact name', () => {
    const counts = parseTestOutput(sample('cargo-test-failed.txt'));
    expect(rerunCommand('cargo test --workspace', counts)).toBe('cargo test --workspace -- restarts_the_sidecar_after_a_crash --exact');
    expect(rerunCommand('cargo xtask ci', counts)).toBeNull();
  });
});

describe('the verify timeout', () => {
  it('is the last pass times the multiplier, rounded up to a minute', () => {
    // The mockup's "20m = last pass (9m 40s) ×2".
    expect(verifyTimeout(5 * 60_000, 2, 9 * 60_000 + 40_000)).toEqual({ timeoutMs: 20 * 60_000, lastPassMs: 580_000, multiplier: 2 });
  });

  it('is the fixed setting with no history, or when set to Fixed', () => {
    expect(verifyTimeout(5 * 60_000, 2, null)).toEqual({ timeoutMs: 5 * 60_000, lastPassMs: null, multiplier: null });
    expect(verifyTimeout(30 * 60_000, 0, 580_000)).toEqual({ timeoutMs: 30 * 60_000, lastPassMs: null, multiplier: null });
  });
});

describe('a run that stopped early is never re-run in part', () => {
  const base = { enabled: true, timedOut: false, changed: ['src/lib.rs', 'tests/b.rs', 'tests/d.test.ts'] };

  it('cargo test without --no-fail-fast stops at the first failing binary: tests/b.rs never ran', () => {
    const counts = parseTestOutput(sample('cargo-test-fail-fast.txt'));
    expect(counts).toMatchObject({ failed: 1, complete: false });
    expect(counts.failures).toEqual([{ file: 'tests/a.rs', name: 'flaky_one' }]);
    const d = retryDecision({ ...base, command: 'cargo test', counts });
    expect(d).toEqual({ retry: false, reason: expect.stringMatching(/stopped early.*--no-fail-fast/) });
  });

  it('cargo test --no-fail-fast names every failing binary, so it is', () => {
    const counts = parseTestOutput(sample('cargo-test-failed.txt'));
    expect(counts.complete).toBe(true);
    expect(retryDecision({ ...base, command: 'cargo test --no-fail-fast', counts }).retry).toBe(true);
    // One more binary failed than ended with a result: it crashed, and named no test.
    const crashed = parseTestOutput(sample('cargo-test-failed.txt').replace('error: 1 target failed:', 'error: 2 targets failed:'));
    expect(retryDecision({ ...base, command: 'cargo test --no-fail-fast', counts: crashed }).retry).toBe(false);
  });

  it('vitest: not after a bail, an unhandled error, or with no summary at all', () => {
    for (const name of ['vitest-bail.txt', 'vitest-unhandled.txt']) {
      const counts = parseTestOutput(sample(name));
      expect(counts.failures).toHaveLength(1);
      expect(counts.complete, name).toBe(false);
      expect(retryDecision({ ...base, command: 'npm test', counts })).toEqual({ retry: false, reason: expect.stringContaining('stopped early') });
    }
    const died = parseTestOutput(sample('vitest-default-failed.txt').split(/^ Test Files/m)[0]);
    expect(died.failures).toHaveLength(1);
    expect(retryDecision({ ...base, command: 'npm test', counts: died }).retry).toBe(false);
  });

  it('vitest: a run that reported every file is, under either reporter', () => {
    for (const name of ['vitest-default-failed.txt', 'vitest-agent-failed.txt']) {
      const counts = parseTestOutput(sample(name));
      expect(counts.complete, name).toBe(true);
      expect(retryDecision({ ...base, command: 'npm test', counts }).retry).toBe(true);
    }
  });

  it('never a chain: the names reach only its last part', () => {
    const counts = parseTestOutput(sample('cargo-test-failed.txt'));
    for (const command of ['cargo test -p a && cargo test -p b', 'cargo test; cargo test', 'cargo test | tee log']) {
      expect(rerunCommand(command, counts)).toBeNull();
    }
  });
});

describe('the verify timeout never undercuts the setting', () => {
  it('a quick cached pass leaves the fixed limit, and no limit stays none', () => {
    expect(verifyTimeout(30 * 60_000, 2, 20_000)).toEqual({ timeoutMs: 30 * 60_000, lastPassMs: null, multiplier: null });
    expect(verifyTimeout(0, 2, 20_000)).toEqual({ timeoutMs: 0, lastPassMs: null, multiplier: null });
  });
});
