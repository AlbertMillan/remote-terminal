import fs, { type PathLike, type RmOptions } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Setup file of every test (vitest.shared.ts): a test's own recursive `rmSync` retries.
 *
 * Windows refuses to delete what another process holds for a moment (a file git just wrote,
 * a child's working directory), so a plain cleanup fails its test with EPERM. Done here and
 * not at each call, so a new test can't leave it out.
 *
 * Only calls made from a file under tests/: the server code under test must fail on a held
 * folder here as it does in production.
 */
const RETRY = { maxRetries: 10, retryDelay: 50 } as const;

// Not `new URL(…)`: in a DOM test the global URL is happy-dom's, which fileURLToPath refuses.
const tests = comparable(join(dirname(fileURLToPath(import.meta.url)), '..', sep));

function comparable(text: string): string {
  return text.replaceAll('\\', '/').replaceAll('%20', ' ').toLowerCase();
}

type Remove = ((path: PathLike, options?: RmOptions) => void) & { retrying?: true };

const rm: Remove = fs.rmSync;
// Once per process: a second wrapper would see the first, a file under tests/, as every caller.
if (!rm.retrying) {
  const retrying: Remove = (path, options) => {
    if (!options?.recursive) return rm(path, options);
    const caller: { stack?: string } = {};
    Error.captureStackTrace(caller, retrying);
    const from = comparable(caller.stack?.split('\n')[1] ?? '');
    rm(path, from.includes(tests) ? { ...RETRY, ...options } : options);
  };
  retrying.retrying = true;
  fs.rmSync = retrying;
  // Without it `import { rmSync } from 'node:fs'` keeps the plain one.
  syncBuiltinESMExports();
}
