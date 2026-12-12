import { tmpdir } from 'node:os';
import { describe, it, expect } from 'vitest';
import { leaveEfficiencyMode } from '../src/server/utils/full-speed.js';

/**
 * scripts/full-speed.mjs, vitest's globalSetup: this worker was started under the main
 * process after it ran, so Windows' efficiency mode must be off here (16x slower with it).
 */
const ffi = process.platform === 'win32' ? await import('node:ffi' as string).catch(() => null) : null;

describe('full speed', () => {
  it.runIf(ffi)('a process started under an opted-out one is opted out too', () => {
    const { functions: win } = ffi.dlopen('kernel32.dll', {
      GetCurrentProcess: { return: 'pointer', arguments: [] },
      GetProcessInformation: { return: 'i32', arguments: ['pointer', 'i32', 'pointer', 'u32'] },
    });
    // PROCESS_POWER_THROTTLING_STATE: version, control mask, state mask.
    const state = Buffer.from(new Uint32Array([1, 0, 9]).buffer);
    expect(win.GetProcessInformation(win.GetCurrentProcess(), 4, state, state.length)).not.toBe(0);
    expect([state.readUInt32LE(4), state.readUInt32LE(8)]).toEqual([1, 0]);
  });

  it.runIf(ffi)('the server takes what it starts along, whatever mark it inherited', async () => {
    const mark = process.env.CR_FULL_SPEED;
    process.env.CR_FULL_SPEED = '1';
    try {
      expect(await leaveEfficiencyMode()).toBe(true);
      expect(process.env.CR_FULL_SPEED).toBeUndefined();
    } finally {
      if (mark !== undefined) process.env.CR_FULL_SPEED = mark;
    }
  });

  it('the server boots without it when it cannot', async () => {
    expect(await leaveEfficiencyMode(tmpdir())).toBe(false);
  });
});
