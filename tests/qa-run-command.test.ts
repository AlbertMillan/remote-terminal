import { describe, it, expect } from 'vitest';
import { tmpdir } from 'os';
import { runCommand } from '../src/server/qa/run-command.js';

/**
 * The merge queue's verify commands take Settings → Factory's timeout: a
 * command past it fails, and 0 means no time limit (never "kill at once").
 */
const SLOW = 'node -e "setTimeout(() => {}, 1500)"';

describe('runCommand timeout', () => {
  it('fails a command that outlives its timeout', async () => {
    const check = await runCommand(tmpdir(), SLOW, 200);
    expect(check.status).toBe('failed');
    expect(check.detail).toMatch(/Timed out/);
  });

  it('lets a command run to the end with a timeout of 0', async () => {
    expect((await runCommand(tmpdir(), SLOW, 0)).status).toBe('passed');
  });
});
