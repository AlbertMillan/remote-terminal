import { writeFileSync } from 'node:fs';
import type { Plugin } from 'vitest/config';
import type { Reporter, TestModule } from 'vitest/node';

const SHOWN = 5;

/** The slowest test files, one line each, with the processes each started (process-count.ts). */
export function slowestFiles(files: { name: string; ms: number; tests: number; processes: number }[]): string {
  const lines = [...files]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, SHOWN)
    .map((f) => `  ${(f.ms / 1000).toFixed(1).padStart(5)}s  ${f.name}  (${f.tests} tests, ${f.processes} processes)`);
  const total = files.reduce((sum, f) => sum + f.processes, 0);
  return [`Slowest test files, of ${files.length} that started ${total} processes:`, ...lines].join('\n');
}

const reporter: Reporter = {
  onTestRunEnd(modules: ReadonlyArray<TestModule>, _errors, reason) {
    // Nothing after a failure: the merge queue shows only the end of a failed run's output
    // (src/server/qa/run-command.ts), and these lines would push the failure out of it.
    if (reason !== 'passed' || modules.length < 2) return;
    const files = modules.map((m) => ({
      name: m.relativeModuleId,
      ms: m.diagnostic().duration,
      tests: [...m.children.allTests()].length,
      processes: m.meta().processes ?? 0,
    }));
    // scripts/verify.mjs prints it itself, below the output of lint and the bundles.
    const file = process.env.CR_TEST_COST_FILE;
    if (file) writeFileSync(file, slowestFiles(files));
    else console.log(`\n${slowestFiles(files)}\n`);
  },
};

/**
 * Prints the slowest files after a passing run, so a suite growing slow is seen early.
 * A plugin and not `test.reporters`: setting that replaces vitest's own choice (`agent`
 * under an AI agent, `github-actions` on GitHub).
 */
export const testCostReport: Plugin = {
  name: 'test-cost-report',
  configureVitest({ vitest }) {
    const chosen = vitest.config.reporters as unknown[];
    const names = chosen.map((r) => (Array.isArray(r) ? r[0] : r));
    // Asked for another format, such as json: its output must stay parseable.
    if (names.every((n) => ['default', 'agent', 'github-actions'].includes(n as string))) chosen.push(reporter);
  },
};
