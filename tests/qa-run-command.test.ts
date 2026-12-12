import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCommand } from '../src/server/qa/run-command.js';

/**
 * The merge queue's verify commands take Settings → Factory's timeout: a
 * command past it fails, and 0 means no time limit (never "kill at once").
 */
const SLOW = 'node -e "setTimeout(() => {}, 1500)"';

// Side by side: each mostly waits, on a timer or a process.
describe.concurrent('runCommand timeout', () => {
  it('fails a command that outlives its timeout', async () => {
    const check = await runCommand(tmpdir(), SLOW, 200);
    expect(check.status).toBe('failed');
    expect(check.detail).toMatch(/Timed out/);
  });

  it('lets a command run to the end with a timeout of 0', async () => {
    expect((await runCommand(tmpdir(), SLOW, 0)).status).toBe('passed');
  });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.concurrent('runCommand and processes the command starts', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cr-run-command-'));
    // Starts a process that outlives it holding its stdout/stderr, as a Gradle daemon does, then exits 0.
    writeFileSync(
      join(dir, 'leaves-daemon.cjs'),
      `const { spawn } = require('child_process');
const d = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit', detached: true });
require('fs').writeFileSync(${JSON.stringify(join(dir, 'daemon.pid'))}, String(d.pid));
d.unref();
console.log('built');`
    );
    // Starts a child that sleeps, and sleeps itself: a hung build.
    writeFileSync(
      join(dir, 'hangs.cjs'),
      `const { spawn } = require('child_process');
const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit' });
require('fs').writeFileSync(${JSON.stringify(join(dir, 'child.pid'))}, String(c.pid));
setTimeout(() => {}, 15000);`
    );
  });
  afterAll(() => {
    for (const f of ['daemon.pid', 'child.pid']) {
      const file = join(dir, f);
      if (existsSync(file)) {
        try {
          process.kill(Number(readFileSync(file, 'utf-8')));
        } catch {
          /* already gone */
        }
      }
    }
    // A process just killed can hold the folder for a moment on Windows.
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it('finishes when the command exits, though a process it left holds the output', async () => {
    const started = Date.now();
    const check = await runCommand(dir, 'node leaves-daemon.cjs', 60_000);
    expect(check.status).toBe('passed');
    expect(check.detail).toMatch(/built/);
    // The leftover lives 15s: waiting on the output closing would take that long.
    expect(Date.now() - started).toBeLessThan(8000);
  }, 20_000);

  // killTree walks the tree with taskkill on Windows; elsewhere it kills the shell only.
  it.runIf(process.platform === 'win32')('kills the command’s whole tree on timeout', async () => {
    // Longer only if needed: on a loaded machine the timeout can fire before the script starts its child.
    const pidFile = join(dir, 'child.pid');
    for (const timeoutMs of [1500, 10_000]) {
      const check = await runCommand(dir, 'node hangs.cjs', timeoutMs);
      expect(check.detail).toMatch(/Timed out/);
      if (existsSync(pidFile)) break;
    }
    expect(existsSync(pidFile), 'the child had not started when the timeout fired').toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf-8'));
    const deadline = Date.now() + 10_000;
    while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);
  }, 30_000);
});

describe.concurrent('runCommand streams its output', () => {
  it('hands each line to onLine as it arrives, both streams, and reports the time and a timeout', async () => {
    const script = 'process.stdout.write("one\\ntw"); setTimeout(() => { process.stdout.write("o\\n✓ three"); console.error("err"); }, 200);';
    const lines: string[] = [];
    const check = await runCommand(tmpdir(), `node -e "${script.replace(/"/g, '\\"')}"`, { timeoutMs: 20_000, onLine: (l) => lines.push(l.trim()) });
    expect(check.status).toBe('passed');
    expect(lines).toEqual(expect.arrayContaining(['one', 'two', '✓ three', 'err']));
    expect(lines.indexOf('one')).toBeLessThan(lines.indexOf('two'));
    expect(check.durationMs).toBeGreaterThanOrEqual(150);
    const slow = await runCommand(tmpdir(), SLOW, { timeoutMs: 200, onLine: () => undefined });
    expect(slow).toMatchObject({ status: 'failed', timedOut: true });
  }, 20_000);
});
