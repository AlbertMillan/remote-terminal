import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInThisContext } from 'node:vm';
import { describe, it, expect } from 'vitest';

// The child leaves by its own timer, as rmSync blocks this process while it retries.
const FOR_A_MOMENT = 'setTimeout(() => {}, 300)';
// The child stays until the test ends its stdin (or this process dies).
const UNTIL_RELEASED = 'process.stdin.resume()';

/** A folder another process holds: Windows refuses to delete a process's working directory. */
async function heldFolder(hold: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cr-held-'));
  mkdirSync(join(dir, 'sub'));
  const child = spawn(process.execPath, ['-e', `console.log('up'); ${hold}`], {
    cwd: join(dir, 'sub'),
  });
  await new Promise((up) => child.stdout.once('data', up));
  return { dir, child };
}

// Elsewhere a held folder can be deleted, so there is nothing to see.
describe.runIf(process.platform === 'win32')('a test’s cleanup of a held folder (f-uie5j1)', () => {
  it('succeeds with a plain recursive rmSync', async () => {
    const { dir } = await heldFolder(FOR_A_MOMENT);

    rmSync(dir, { recursive: true, force: true });

    expect(existsSync(dir)).toBe(false);
  });

  it('leaves a call from outside tests/ to fail as in production', async () => {
    const { dir, child } = await heldFolder(UNTIL_RELEASED);
    try {
      const outside = runInThisContext('(remove, dir) => remove(dir, { recursive: true, force: true })', {
        filename: join(tmpdir(), 'not-a-test.js'),
      }) as (remove: typeof rmSync, dir: string) => void;

      expect(() => outside(rmSync, dir)).toThrow(/EPERM|EBUSY/);
    } finally {
      const exited = once(child, 'exit');
      child.stdin.end();
      await exited;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
