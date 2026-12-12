/**
 * Test counts read from a verify command's output while it runs
 * (project/factory-verify-retries.md). Two runners are understood:
 *
 *  - `cargo test`: `Running <target> (<binary>)` per test binary (cargo's own
 *    status, on stderr), `running N tests`, then one `test <name> ... ok |
 *    FAILED | ignored` line per test.
 *  - vitest: one line per finished file, `✓ <file> (N tests | M failed | K skipped)`
 *    (`❯` when one failed), its failed tests as `× <name>` under it, `FAIL  <file> >
 *    <suite> > <test>` in the failure report, and the `Tests  … (N)` summary. Run under
 *    an AI agent (vitest's `agent` reporter) it prints only the failing files, so the
 *    count stays at what the summary says when it ends.
 *
 * Anything else is an unknown runner: no counts, never guessed. The samples the
 * tests read are real output (tests/fixtures/test-output/).
 */

export type TestRunner = 'vitest' | 'cargo';

export interface TestFailure {
  /** The test file (vitest), or the test target's source (cargo, `tests/sidecar.rs`); null when unknown. */
  file: string | null;
  name: string;
  /**
   * A cargo unit-test target (`unittests src/lib.rs`): its tests live in any
   * source file of the crate, not in `file` alone.
   */
  crate?: boolean;
}

export interface TestCounts {
  runner: TestRunner | null;
  passed: number;
  failed: number;
  skipped: number;
  /** What runs now (cargo's current test binary), or null. */
  running: string | null;
  failures: TestFailure[];
  /** The runner's own end-of-run summary was read: the counts are its totals. */
  final: boolean;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

const slash = (p: string) => p.replace(/\\/g, '/');

const VITEST_RUN = /^\s*RUN\s+v\d+\.\d+/;
// ` ✓ tests/a.test.ts (3 tests | 1 skipped) 3ms`, ` ❯ … (2 tests | 1 failed) 8ms`, ` ↓ … (2 tests | 2 skipped)`
const VITEST_FILE = /^\s?([✓❯↓×✗])\s+(.+?)\s+\((\d+) tests?((?:\s*\|\s*\d+ (?:failed|skipped|todo))*)\)/;
// `     × restarts the sidecar after a crash 6ms`
const VITEST_FAILED_TEST = /^\s{2,}[×✗]\s+(.+?)(?:\s+\d+(?:\.\d+)?m?s)?\s*$/;
// ` FAIL  tests/server/sidecar.test.ts > sidecar > restarts the sidecar after a crash`
const VITEST_FAIL = /^\s*FAIL\s+(\S.*?)(?:\s+>\s+(.+?))?\s*$/;
// `      Tests  1 failed | 4 passed | 1 skipped (6)`
const VITEST_TESTS = /^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/;

// `     Running unittests src\lib.rs (target\debug\deps\cs-dd47….exe)`, `     Running tests\sidecar.rs (…)`
const CARGO_RUNNING = /^\s*Running\s+(unittests\s+)?(\S+)\s+\(.*\)\s*$/;
const CARGO_DOC = /^\s*Doc-tests\s+(\S+)/;
const CARGO_COUNT = /^running \d+ tests?$/;
// `test tests::adds ... ok`, `test restarts_the_sidecar_after_a_crash ... FAILED`, `test x ... ignored, reason`
const CARGO_TEST = /^test (.+?) \.\.\. (ok|FAILED|ignored)\b/;

/** Reads a command's output line by line and keeps its test counts. */
export class TestOutputParser {
  private state: TestCounts = { runner: null, passed: 0, failed: 0, skipped: 0, running: null, failures: [], final: false };
  /** vitest: the file whose failed tests (`×`) follow. */
  private failingFile: string | null = null;
  /** cargo: the binary running now, as a source path. */
  private target: { file: string; crate: boolean } | null = null;

  get counts(): TestCounts {
    return { ...this.state, failures: [...this.state.failures] };
  }

  push(raw: string): void {
    const line = raw.replace(ANSI, '').replace(/\r$/, '');
    if (this.state.runner !== 'cargo' && this.vitest(line)) return;
    if (this.state.runner !== 'vitest') this.cargo(line);
  }

  private vitest(line: string): boolean {
    if (VITEST_RUN.test(line)) {
      this.state.runner = 'vitest';
      return true;
    }
    const file = VITEST_FILE.exec(line);
    if (file) {
      this.state.runner = 'vitest';
      const tests = Number(file[3]);
      const part = (what: string) => Number(new RegExp(`(\\d+) ${what}`).exec(file[4])?.[1] ?? 0);
      const failed = part('failed');
      const skipped = part('skipped') + part('todo');
      if (!this.state.final) {
        this.state.passed += Math.max(0, tests - failed - skipped);
        this.state.failed += failed;
        this.state.skipped += skipped;
      }
      this.failingFile = failed > 0 ? slash(file[2]) : null;
      return true;
    }
    if (this.state.runner !== 'vitest') return false;
    const failedTest = VITEST_FAILED_TEST.exec(line);
    if (failedTest && this.failingFile) {
      this.addFailure({ file: this.failingFile, name: failedTest[1] });
      return true;
    }
    const fail = VITEST_FAIL.exec(line);
    if (fail) {
      // `FAIL  file [ file ]` is a file that failed as a whole (it would not load).
      const name = fail[2] ?? 'the file failed';
      this.addFailure({ file: slash(fail[1].replace(/\s*\[.*\]$/, '')), name });
      return true;
    }
    const summary = VITEST_TESTS.exec(line);
    if (summary) {
      const part = (what: string) => Number(new RegExp(`(\\d+) ${what}`).exec(summary[1])?.[1] ?? 0);
      this.state.passed = part('passed');
      this.state.failed = part('failed');
      this.state.skipped = part('skipped') + part('todo');
      this.state.final = true;
      // A failure the per-file lines did not name (the agent reporter) is still a failure.
      return true;
    }
    if (line.trim() === '') this.failingFile = null;
    return false;
  }

  private cargo(line: string): void {
    const running = CARGO_RUNNING.exec(line);
    if (running) {
      this.state.runner = 'cargo';
      this.target = { file: slash(running[2]), crate: Boolean(running[1]) };
      this.state.running = this.target.file;
      return;
    }
    const doc = CARGO_DOC.exec(line);
    if (doc) {
      this.state.runner = 'cargo';
      this.target = null;
      this.state.running = `doc-tests ${doc[1]}`;
      return;
    }
    if (CARGO_COUNT.test(line)) {
      this.state.runner = 'cargo';
      return;
    }
    const test = CARGO_TEST.exec(line);
    if (!test) return;
    this.state.runner = 'cargo';
    if (test[2] === 'ok') this.state.passed++;
    else if (test[2] === 'ignored') this.state.skipped++;
    else {
      this.state.failed++;
      // A doc-test is named after its file: `src/lib.rs - add (line 3)`.
      const docFile = this.target ? null : /^(\S+) - /.exec(test[1])?.[1];
      this.addFailure(
        this.target
          ? { file: this.target.file, name: test[1], ...(this.target.crate ? { crate: true } : {}) }
          : { file: docFile ? slash(docFile) : null, name: test[1] }
      );
    }
  }

  /** One entry per (file, test). vitest names a test twice: `×` without its suites, `FAIL` with them. */
  private addFailure(f: TestFailure): void {
    const same = this.state.failures.findIndex(
      (x) => x.file === f.file && (x.name === f.name || f.name.endsWith(` > ${x.name}`) || x.name.endsWith(` > ${f.name}`))
    );
    if (same === -1) this.state.failures.push(f);
    else if (f.name.length > this.state.failures[same].name.length) this.state.failures[same] = f;
  }
}

/** Parse a whole output at once (tests, and a run that ended). */
export function parseTestOutput(text: string): TestCounts {
  const parser = new TestOutputParser();
  for (const line of text.split('\n')) parser.push(line);
  return parser.counts;
}

/** Splits a stream into lines as it arrives; the last partial line waits for its end. */
export class LineSplitter {
  private rest = '';
  constructor(private readonly onLine: (line: string) => void) {}
  write(chunk: string): void {
    const text = this.rest + chunk;
    const lines = text.split('\n');
    this.rest = lines.pop() ?? '';
    for (const line of lines) this.onLine(line);
  }
  end(): void {
    if (this.rest) this.onLine(this.rest);
    this.rest = '';
  }
}

// --- Retry outside the diff ----------------------------------------------------

/** The failing test files, each once, in order; a failure with no file is left out. */
export function failingFiles(counts: TestCounts): string[] {
  return [...new Set(counts.failures.map((f) => f.file).filter((f): f is string => f !== null))];
}

/**
 * Whether a failing test sits in what the merge changes. Paths compare by
 * their tail, since cargo names a target relative to its package and the diff
 * is relative to the repository. A cargo unit-test target is inside when any
 * Rust source changed: its tests live in every file of the crate.
 */
export function failureInsideDiff(f: TestFailure, changed: string[]): boolean {
  if (f.file === null) return true;
  if (f.crate) return changed.some((c) => c.endsWith('.rs'));
  const file = slash(f.file);
  return changed.some((raw) => {
    const c = slash(raw);
    return c === file || c.endsWith(`/${file}`) || file.endsWith(`/${c}`);
  });
}

const quote = (arg: string) => (/^[\w./:@+-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`);

/**
 * The command that runs only the failed tests again, or null when this
 * command can't be pointed at them (a wrapper such as `cargo xtask ci`).
 *  - vitest: the files, after `--` for an npm script (npm hands what follows
 *    to the script's last command), or as they are for npx/pnpm/yarn/vitest.
 *  - `cargo test`: the test names, exact, after `--`.
 */
export function rerunCommand(command: string, counts: TestCounts): string | null {
  const cmd = command.trim();
  if (counts.runner === 'vitest') {
    const files = failingFiles(counts);
    if (files.length === 0) return null;
    const args = files.map(quote).join(' ');
    if (/^npm(\.cmd)?\s+(test|t|run(-script)?\s+\S+)(\s|$)/.test(cmd)) {
      return `${cmd}${/\s--(\s|$)/.test(cmd) ? ' ' : ' -- '}${args}`;
    }
    if (/^(npx|pnpm|yarn)(\.cmd)?\s/.test(cmd) || /^vitest(\s|$)/.test(cmd)) return `${cmd} ${args}`;
    return null;
  }
  if (counts.runner === 'cargo') {
    if (!/^cargo(\.exe)?(\s+\+\S+)?\s+test(\s|$)/.test(cmd)) return null;
    // A doc-test can't be run by name.
    if (counts.failures.some((f) => !f.file || / - /.test(f.name))) return null;
    const names = [...new Set(counts.failures.map((f) => f.name))];
    if (names.length === 0) return null;
    return `${cmd}${/\s--(\s|$)/.test(cmd) ? ' ' : ' -- '}${names.map(quote).join(' ')} --exact`;
  }
  return null;
}

export type RetryDecision = { retry: true; files: string[]; command: string } | { retry: false; reason: string };

/**
 * Re-run a failed verify command's failed tests once, or park now
 * (project/factory-verify-retries.md): only when the retry is on, the command
 * failed on tests (not a timeout, a compile error or a crash), every failing
 * test file is outside the merge's changed files, and the command can be
 * pointed at just those tests.
 */
export function retryDecision(input: {
  enabled: boolean;
  command: string;
  timedOut: boolean;
  counts: TestCounts;
  /** The merge's changed files; null when they could not be read. */
  changed: string[] | null;
}): RetryDecision {
  const { counts, changed } = input;
  if (!input.enabled) return { retry: false, reason: 'the re-run of failures outside the diff is off' };
  if (input.timedOut) return { retry: false, reason: 'it timed out' };
  if (counts.failures.length === 0) return { retry: false, reason: 'no failing test was named' };
  // A failure counted but not named (vitest's agent reporter) could be anywhere.
  if (counts.failed > counts.failures.length) return { retry: false, reason: 'not every failing test was named' };
  if (changed === null) return { retry: false, reason: 'the changed files could not be read' };
  const inside = counts.failures.filter((f) => failureInsideDiff(f, changed));
  if (inside.length > 0) {
    const names = [...new Set(inside.map((f) => f.file ?? f.name))];
    return { retry: false, reason: `a failing test is in this diff (${names.slice(0, 3).join(', ')})` };
  }
  const command = rerunCommand(input.command, counts);
  if (command === null) return { retry: false, reason: `"${input.command}" can't be pointed at the failed tests` };
  return { retry: true, files: failingFiles(counts), command };
}

/**
 * The timeout for one verify command: its last passing run (re-runs left out)
 * times the multiplier, rounded up to a whole minute; the fixed setting when
 * the multiplier is 0 (Fixed) or the command has never passed.
 */
export function verifyTimeout(
  fixedMs: number,
  multiplier: number,
  lastPassMs: number | null
): { timeoutMs: number; lastPassMs: number | null; multiplier: number | null } {
  if (multiplier <= 0 || lastPassMs === null || lastPassMs <= 0) return { timeoutMs: fixedMs, lastPassMs: null, multiplier: null };
  const timeoutMs = Math.ceil((lastPassMs * multiplier) / 60_000) * 60_000;
  return { timeoutMs, lastPassMs, multiplier };
}
