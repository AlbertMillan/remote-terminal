// `npm run verify`: everything project/QA.md declares, side by side — the type-checks, lint,
// the esbuild bundles and the fast test set. In order they took the sum of their times, with
// the type-check run twice (once in `npm test`, once in `npm run build`).
//
//   npm run verify                     all of it
//   npm run verify -- <test files…>    those test files only: the merge queue's re-run of
//                                      failures outside the diff (src/server/qa/test-progress.ts)
//
// vitest prints as it goes, since the merge queue counts tests from its output. The others
// print when they end, and failures last: a caller that keeps only the end of the output
// must see them. Plain Node, one process per tool with no npm or shell in between.

import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fullSpeed } from './full-speed.mjs';

// Refused rather than run: an older Node has no `node:ffi`, so full-speed.mjs could not leave
// Windows' efficiency mode and the tests would take ~10x longer and time out as if broken.
if (Number(process.versions.node.split('.')[0]) < 26) {
  console.error(`verify: needs Node 26 or newer, this is ${process.version} (${process.execPath}). Try: nvm use 26.13.0`);
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = (...path) => join(root, 'node_modules', ...path);

/** Runs one command; resolves with its exit code and, unless streamed, its output. */
function start(args, { stream = false } = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', stream ? 'inherit' : 'pipe', stream ? 'inherit' : 'pipe'] });
    let output = '';
    for (const pipe of [child.stdout, child.stderr]) {
      pipe?.setEncoding('utf8');
      pipe?.on('data', (text) => (output += text));
    }
    child.on('error', (error) => done({ code: 1, output: error.message }));
    child.on('close', (code) => done({ code: code ?? 1, output }));
  });
}

/** One after the other, stopping at the first failure. */
async function inOrder(commands) {
  let output = '';
  for (const args of commands) {
    const ran = await start(args);
    output += ran.output;
    if (ran.code !== 0) return { code: ran.code, output };
  }
  return { code: 0, output };
}

const tsc = bin('typescript-native', 'bin', 'tsc');
const vitest = [bin('vitest', 'vitest.mjs'), 'run'];
const files = process.argv.slice(2);

const steps = files.length
  ? [['tests', () => start([...vitest, ...files], { stream: true })]]
  : [
      ['tests', () => start(vitest, { stream: true })],
      ['typecheck server', () => start([tsc, '-p', 'tsconfig.server.json'])],
      ['typecheck client', () => start([tsc, '-p', 'tsconfig.client.json'])],
      ['lint', () => start([bin('eslint', 'bin', 'eslint.js'), '--concurrency', '2', 'src'])],
      ['bundle', () => inOrder([['scripts/bundle.mjs'], ['scripts/copy-client-assets.mjs'], ['scripts/write-build-info.mjs']])],
    ];

// The slowest test files, written by tests/helpers/test-cost-report.ts when the tests pass.
const costFile = join(tmpdir(), `cr-verify-${process.pid}.txt`);
process.env.CR_TEST_COST_FILE = costFile;

await fullSpeed();
const results = await Promise.all(
  steps.map(async ([name, run]) => {
    const started = Date.now();
    const { code, output } = await run();
    return { name, code, output, seconds: ((Date.now() - started) / 1000).toFixed(1) };
  })
);

const failed = results.filter((r) => r.code !== 0);
// Only when all passed: a lint warning after vitest's report would push it out of that end.
if (!failed.length) for (const r of results) if (r.output.trim()) console.log(`\n--- ${r.name}\n${r.output.trim()}`);
for (const r of failed) if (r.output.trim()) console.log(`\n--- ${r.name} FAILED (exit ${r.code})\n${r.output.trim()}`);
try {
  // After a failure its output comes last, for a caller that keeps only the end.
  if (!failed.length) console.log(`\n${readFileSync(costFile, 'utf8')}`);
} catch {
  // None: a run of one file has no list.
}
rmSync(costFile, { force: true });
console.log(`\nverify: ${results.map((r) => `${r.name} ${r.code === 0 ? 'ok' : 'FAILED'} ${r.seconds}s`).join(', ')}`);
process.exitCode = failed.length ? 1 : 0;
