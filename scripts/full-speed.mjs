// Windows runs a process with no visible window in efficiency mode: on this kind of CPU, on
// the few slow cores at a low clock, measured 16 times slower. claude-remote's server runs
// hidden, so everything started under it is such a process: sessions, the factory, the
// checks they run. A process may opt out, but its children don't inherit that. So this puts
// the process in a job object, is told of each process started under it, and opts each one
// out. Their priority stays normal: the user's own programs are not held back.
// Some leave the job, so nothing reports them: Git Bash starts every Windows program outside
// it, and a Store app (pwsh) has a job of its own. Those are looked for twice a second.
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
    CreateToolhelp32Snapshot: { return: 'pointer', arguments: ['u32', 'u32'] },
    Process32FirstW: { return: 'i32', arguments: ['pointer', 'pointer'] },
    Process32NextW: { return: 'i32', arguments: ['pointer', 'pointer'] },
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
  /** Puts a process in a job of its own, which reports what it starts. One job each: a new job
   *  fits under whatever job the process is in. The job is its own key, to close it when empty. */
  const take = (process) => {
    const job = win.CreateJobObjectW(0n, 0n);
    if (!job) return false;
    // JOBOBJECT_ASSOCIATE_COMPLETION_PORT: a key, then the port.
    const associate = Buffer.alloc(16);
    associate.writeBigUInt64LE(BigInt(job), 0);
    associate.writeBigUInt64LE(BigInt(port), 8);
    const taken =
      win.SetInformationJobObject(job, 9, limits, limits.length) &&
      win.SetInformationJobObject(job, 7, associate, associate.length) &&
      win.AssignProcessToJobObject(job, process);
    if (!taken) win.CloseHandle(job);
    return Boolean(taken);
  };
  const ready = port && take(self);
  parentPort.postMessage(ready ? null : 'the job object was refused');
  if (!ready) return;

  const message = Buffer.alloc(4);
  const key = Buffer.alloc(8);
  const pid = Buffer.alloc(8);
  const JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO = 4;
  const JOB_OBJECT_MSG_NEW_PROCESS = 6;
  const PROCESS_SET_INFORMATION = 0x0200;
  const PROCESS_SET_QUOTA = 0x0100;
  const PROCESS_TERMINATE = 0x0001;
  const withProcess = (id, access, use) => {
    const handle = win.OpenProcess(access, 0, id);
    if (!handle) return; // it ended meanwhile
    use(handle);
    win.CloseHandle(handle);
  };

  /** The processes under this one, from one snapshot. */
  const entry = Buffer.alloc(568); // PROCESSENTRY32W: its size, the pid at 8, the parent at 32
  const under = () => {
    const children = new Map();
    const snapshot = win.CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
    if (!snapshot || BigInt(snapshot) === 0xffffffffffffffffn) return null;
    entry.writeUInt32LE(entry.length, 0);
    for (let more = win.Process32FirstW(snapshot, entry); more; more = win.Process32NextW(snapshot, entry)) {
      const parent = entry.readUInt32LE(32);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(entry.readUInt32LE(8));
    }
    win.CloseHandle(snapshot);
    const found = new Set([process.pid]);
    for (const id of found) for (const child of children.get(id) ?? []) if (child) found.add(child);
    found.delete(process.pid);
    return found;
  };

  /** A build or a test run outlasts this many times; what ends sooner had little to gain. */
  const LOOK_MS = 500;
  let known = new Set();
  let looked = performance.now();
  for (;;) {
    // 100 ms at a time: the process can only exit between two waits.
    const got = win.GetQueuedCompletionStatus(port, message, key, pid, 100);
    if (got && message.readUInt32LE() === JOB_OBJECT_MSG_NEW_PROCESS) {
      const id = pid.readUInt32LE();
      withProcess(id, PROCESS_SET_INFORMATION, optOut);
      known.add(id);
    } else if (got && message.readUInt32LE() === JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) {
      win.CloseHandle(key.readBigUInt64LE());
    }
    if (performance.now() - looked >= LOOK_MS) {
      const now = under();
      for (const id of now ?? []) {
        if (known.has(id)) continue;
        // It left the job. With one of its own, what it starts from here on is reported at once.
        withProcess(id, PROCESS_SET_INFORMATION | PROCESS_SET_QUOTA | PROCESS_TERMINATE, (handle) => {
          optOut(handle);
          take(handle);
        });
      }
      if (now) known = now;
      looked = performance.now();
    }
    // Lets a terminate() in, which waits for the event loop.
    if (!got) await new Promise((resolve) => setImmediate(resolve));
  }
}

if (!isMainThread && workerData?.fullSpeed) await watch();
