import childProcess, { ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { afterAll, inject } from 'vitest';

declare module 'vitest' {
  interface ProvidedContext {
    /** The most processes one test file may start; unset (the integration suites) is no limit. */
    processLimit?: number;
  }
  interface TaskMeta {
    /** Processes the file started (tests/helpers/test-cost-report.ts prints it). */
    processes?: number;
  }
}

/**
 * Setup file of every test (vitest.shared.ts): counts the processes a test file starts, and
 * in the fast set fails a file that starts more than its limit (vitest.config.ts).
 *
 * Why a count and not a time: process starts are what makes a suite slow on Windows
 * (docs/verify-speed.md), and the count is the same on a busy machine, where times double.
 *
 * It counts each start the file or the code it tests asks Node for. Not counted: what those
 * processes start themselves (git's own children), and node-pty.
 */
let processes = 0;

// Where spawn, execFile and exec (and their promisified forms) start a process.
const proto = ChildProcess.prototype as unknown as { spawn(options: object): unknown };
const spawn = proto.spawn;
proto.spawn = function (options) {
  processes++;
  return spawn.call(this, options);
};

// The sync ones don't pass there, nor call each other through these exports.
const sync = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
  const start = sync[name];
  sync[name] = (...args) => {
    processes++;
    return start(...args);
  };
}
// Without it `import { execFileSync } from 'child_process'` keeps the uncounted one.
syncBuiltinESMExports();

// Registered before the file's own hooks, so it runs after them and counts their processes too.
// vitest accepts only a destructured first argument (its fixtures), and here none is wanted.
// eslint-disable-next-line no-empty-pattern
afterAll(({}, suite) => {
  suite.file!.meta.processes = processes;
  const limit = inject('processLimit');
  if (limit === undefined || processes <= limit) return;
  throw new Error(
    `${suite.file!.name} started ${processes} processes; a fast test file may start ${limit}. ` +
      'Test the logic without git or a child process, build repositories with tests/helpers/test-repo.ts, ' +
      'or add the file to INTEGRATION_TESTS (vitest.shared.ts). Why: docs/verify-speed.md'
  );
});
