import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Global setup of every run (vitest.shared.ts): the run's temp folder. Everything a test, or
 * a process it starts, makes under the OS temp dir lands in one folder of this run's, removed
 * when the run ends.
 *
 * Tests remove their own folders, but a run that is killed can't, and Windows refuses to
 * delete a file another process holds for a moment: over 1,000 folders piled up that way
 * (docs/verify-speed.md). A killed run's folder goes at the start of the next one.
 */
const VARS = ['TEMP', 'TMP', 'TMPDIR'];
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 } as const;

export default function setup(): () => void {
  const runs = join(tmpdir(), 'cr-v1-runs');
  const mine = join(runs, String(process.pid));
  mkdirSync(runs, { recursive: true });
  for (const name of readdirSync(runs)) if (!running(Number(name))) removeTemp(join(runs, name));
  removeTemp(mine); // a dead run's with this pid
  mkdirSync(mine, { recursive: true });

  // Set before the workers start: they, and all they start, inherit it.
  const before = VARS.map((name) => [name, process.env[name]] as const);
  for (const name of VARS) process.env[name] = mine;
  return () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    removeTemp(mine);
  };
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0); // asks only whether it exists
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Never throws: a folder still held is left behind, and fails no test. For a test's own cleanup
 * too: what it leaves is in the run's folder, which goes when the run ends or the next one starts.
 */
export function removeTemp(dir: string): void {
  try {
    rmSync(dir, REMOVE);
  } catch {
    /* next run */
  }
}
