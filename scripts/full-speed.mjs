// Windows runs a process with no visible window in efficiency mode: on this kind of CPU, on
// the few slow cores at a low clock, measured 16 times slower. claude-remote's server runs
// hidden, so everything started under it is such a process: sessions, the factory, the
// checks they run. A process may opt out, but its children don't inherit that. So this puts
// the process in a job object, is told of each process started under it, and opts each one
// out. Their priority stays normal: the user's own programs are not held back.
//
// Used by the server for all it starts (src/server/utils/full-speed.ts), by scripts/verify.mjs
// and by every vitest run (vitest.shared.ts), which may run elsewhere. Best effort, and a no-op
// off Windows and on a Node without `node:ffi` (before 26): everything only runs slower.

import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const SELF = fileURLToPath(import.meta.url);
/** Set for what is started under an opted-out process: that one already looks after it. */
export const MARK = 'CR_FULL_SPEED';

/** Opts this process, and every process started under it from now on, out of efficiency mode. */
export async function fullSpeed() {
  if (process.platform !== 'win32' || process.env[MARK]) return;
  const error = await cover();
  if (error) console.warn(`full-speed: staying in Windows' efficiency mode (${error})`);
  else process.env[MARK] = '1';
}

/** The work itself, with no mark read or set: resolves with what went wrong, or null. */
export async function cover() {
  // A thread of its own: it waits inside a Windows call.
  const worker = new Worker(SELF, { workerData: { fullSpeed: true }, execArgv: ['--disable-warning=ExperimentalWarning'] });
  worker.unref();
  return new Promise((resolve) => {
    worker.once('message', resolve);
    // Stays for the worker's life: an unhandled 'error' later on would end the server.
    worker.on('error', (e) => resolve(e.message));
  });
}

/** vitest's globalSetup: runs in its main process, before the workers start. */
export default fullSpeed;

async function watch() {
  const ffi = await import('node:ffi').catch(() => null);
  if (!ffi) return parentPort.postMessage(`no node:ffi in Node ${process.version}`);
  const { functions: win } = ffi.dlopen('kernel32.dll', {
    GetCurrentProcess: { return: 'pointer', arguments: [] },
    OpenProcess: { return: 'pointer', arguments: ['u32', 'i32', 'u32'] },
    CloseHandle: { return: 'i32', arguments: ['pointer'] },
    SetProcessInformation: { return: 'i32', arguments: ['pointer', 'i32', 'pointer', 'u32'] },
    CreateJobObjectW: { return: 'pointer', arguments: ['pointer', 'pointer'] },
    SetInformationJobObject: { return: 'i32', arguments: ['pointer', 'i32', 'pointer', 'u32'] },
    AssignProcessToJobObject: { return: 'i32', arguments: ['pointer', 'pointer'] },
    CreateIoCompletionPort: { return: 'pointer', arguments: ['pointer', 'pointer', 'u64', 'u32'] },
    GetQueuedCompletionStatus: { return: 'i32', arguments: ['pointer', 'pointer', 'pointer', 'pointer', 'u32'] },
  });

  // PROCESS_POWER_THROTTLING_STATE: version 1, the execution-speed policy (1) controlled, and off.
  const state = Buffer.from(new Uint32Array([1, 1, 0]).buffer);
  const PROCESS_POWER_THROTTLING = 4;
  const optOut = (handle) => win.SetProcessInformation(handle, PROCESS_POWER_THROTTLING, state, state.length);
  const self = win.GetCurrentProcess();
  if (!optOut(self)) return parentPort.postMessage('SetProcessInformation failed');

  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (144 bytes, 64-bit): only LimitFlags, at 16, set to
  // JOB_OBJECT_LIMIT_BREAKAWAY_OK, so a process that asks to leave its job still may. No
  // kill-on-close: what outlives this process goes on.
  const limits = Buffer.alloc(144);
  limits.writeUInt32LE(0x0800, 16);
  const port = win.CreateIoCompletionPort(0xffffffffffffffffn, 0n, 0n, 1);
  const job = win.CreateJobObjectW(0n, 0n);
  // JOBOBJECT_ASSOCIATE_COMPLETION_PORT: a key, then the port.
  const associate = Buffer.alloc(16);
  associate.writeBigUInt64LE(BigInt(port ?? 0), 8);
  const ready =
    port &&
    job &&
    win.SetInformationJobObject(job, 9, limits, limits.length) &&
    win.SetInformationJobObject(job, 7, associate, associate.length) &&
    win.AssignProcessToJobObject(job, self);
  parentPort.postMessage(ready ? null : 'the job object was refused');
  if (!ready) return;

  const message = Buffer.alloc(4);
  const key = Buffer.alloc(8);
  const pid = Buffer.alloc(8);
  const JOB_OBJECT_MSG_NEW_PROCESS = 6;
  const PROCESS_SET_INFORMATION = 0x0200;
  for (;;) {
    // 100 ms at a time: the process can only exit between two waits.
    if (win.GetQueuedCompletionStatus(port, message, key, pid, 100)) {
      if (message.readUInt32LE() !== JOB_OBJECT_MSG_NEW_PROCESS) continue;
      const child = win.OpenProcess(PROCESS_SET_INFORMATION, 0, pid.readUInt32LE());
      if (!child) continue;
      optOut(child);
      win.CloseHandle(child);
    }
    // Lets a terminate() in, which waits for the event loop.
    else await new Promise((resolve) => setImmediate(resolve));
  }
}

if (!isMainThread && workerData?.fullSpeed) await watch();
