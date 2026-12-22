import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { removeTemp } from './helpers/run-temp.js';

// A folder that stays held past every retry: really holding one costs the test those seconds.
const held = vi.hoisted(() => ({ path: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (args[0] === held.path) throw Object.assign(new Error('EPERM, Permission denied'), { code: 'EPERM' });
      actual.rmSync(...args);
    },
  };
});

describe('removeTemp (f-q527p1)', () => {
  const folder = () => mkdtempSync(join(tmpdir(), 'cr-remove-'));

  it('removes a folder another process holds for a moment', async () => {
    const dir = folder();
    mkdirSync(join(dir, 'sub'));
    // Windows refuses to delete a process's working directory. The child leaves by its own
    // timer: removeTemp blocks this process while it retries.
    const child = spawn(process.execPath, ['-e', "console.log('up'); setTimeout(() => {}, 300)"], {
      cwd: join(dir, 'sub'),
    });
    await new Promise((up) => child.stdout.once('data', up));

    removeTemp(dir);

    expect(existsSync(dir)).toBe(false);
  });

  it('does not throw when the folder stays held', () => {
    const dir = folder();
    held.path = dir;
    try {
      expect(() => removeTemp(dir)).not.toThrow();
      expect(existsSync(dir)).toBe(true);
    } finally {
      held.path = '';
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
