import { execFile, spawn, type ChildProcess } from 'child_process';
import { closeSync, existsSync, openSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'fs';
import http from 'http';
import { createServer, type AddressInfo } from 'net';
import { join } from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { promisify } from 'util';
import { isWindows } from '../utils/platform.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('alerts');
const execFileAsync = promisify(execFile);

/**
 * `tunnel-client`, which lets ChatGPT reach the alert listener without opening a port
 * (docs/alerts.md). It runs while the alerts are on and is restarted when it ends or stops
 * answering. The setup script (scripts/setup-alerts.mjs), run by the user, puts its files in
 * `<dataDir>/alerts/`; every secret reaches it as a `file:` reference, never on its command line.
 */

export const TUNNEL_FILES = {
  exe: join('bin', isWindows() ? 'tunnel-client.exe' : 'tunnel-client'),
  key: 'tunnel.key',
  config: 'tunnel.json',
  pid: 'tunnel-pid.json',
  log: 'tunnel.log',
};
export const TUNNEL_ID = /^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/;

const MAX_LOG_BYTES = 5 * 1024 * 1024;

export interface TunnelTimes {
  /** The first restart's wait, doubled up to `backoffMaxMs`. */
  backoffMs: number;
  backoffMaxMs: number;
  /** Between two looks at its health. */
  probeMs: number;
  /** Between two looks for the files of a tunnel that isn't set up. */
  recheckMs: number;
}
const TIMES: TunnelTimes = { backoffMs: 5000, backoffMaxMs: 300_000, probeMs: 5000, recheckMs: 30_000 };
/** Probes in a row without an answer before it is restarted; more while it starts. */
const MAX_SILENT = 4;
const MAX_SILENT_STARTING = 12;
const KILL_WAIT_MS = 5000;

export interface TunnelOptions {
  /** `<dataDir>/alerts`. */
  dir: string;
  /** The file holding `Bearer <token>` (service.ts authorizationFile). */
  authorizationFile: string;
  /** The main server's port, which the tunnel must never lead to: loopback callers get a shell there. */
  forbiddenPort: number;
  times?: Partial<TunnelTimes>;
  /** Tests run a stand-in: `node fake.mjs`. */
  command?: { file: string; args: string[] };
}

export interface TunnelStatus {
  state: 'off' | 'not-set-up' | 'starting' | 'ready' | 'restarting';
  /** Why it isn't ready, for Settings; never a secret. */
  detail: string | null;
}

/** The arguments, with every secret as a reference to its file. */
export function tunnelArgs(options: { dir: string; authorizationFile: string; forbiddenPort: number }, tunnelId: string, port: number, healthPort: number): string[] {
  if (port === options.forbiddenPort) throw new Error('The tunnel must not lead to the main server');
  const ref = (path: string) => `file:${path.replace(/\\/g, '/')}`;
  return [
    'run',
    '--control-plane.tunnel-id', tunnelId,
    '--control-plane.api-key', ref(join(options.dir, TUNNEL_FILES.key)),
    '--mcp.server-url', `http://127.0.0.1:${port}/mcp`,
    '--mcp.extra-headers', `Authorization: ${ref(options.authorizationFile)}`,
    '--health.listen-addr', `127.0.0.1:${healthPort}`,
  ];
}

/** Only what a network program needs: the server's own environment can hold API keys, and
 *  tunnel-client reads settings from its own variables. */
const ENV_KEPT =
  /^(PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_.*|HTTPS?_PROXY|NO_PROXY|SSL_CERT_(FILE|DIR))$/i;
export function tunnelEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => ENV_KEPT.test(key)));
}

export class Tunnel {
  private readonly times: TunnelTimes;
  private readonly command: { file: string; args: string[] };
  private current: TunnelStatus = { state: 'off', detail: null };
  /** One per start(): what an earlier one still had pending does nothing. */
  private run: { port: number; timer: NodeJS.Timeout | null; child: ChildProcess | null; failures: number } | null = null;
  /** The last child's exit, awaited before the next starts. */
  private ending: Promise<void> = Promise.resolve();

  constructor(private readonly options: TunnelOptions) {
    this.times = { ...TIMES, ...options.times };
    this.command = options.command ?? { file: join(options.dir, TUNNEL_FILES.exe), args: [] };
  }

  status(): TunnelStatus {
    return { ...this.current };
  }

  /** Lead the tunnel to the alert listener on `port`, which must already be ours. */
  start(port: number): void {
    if (this.run) return;
    const run = { port, timer: null, child: null, failures: 0 };
    this.run = run;
    this.current = { state: 'starting', detail: null };
    void this.ending.then(() => this.stopLeftover()).then(() => this.launch(run), (error: Error) => {
      logger.warn({ error: error.message }, 'Could not check for a tunnel left running');
      return this.launch(run);
    });
  }

  async stop(): Promise<void> {
    const { run } = this;
    this.run = null;
    this.current = { state: 'off', detail: null };
    if (run?.timer) clearTimeout(run.timer);
    run?.child?.kill();
    // Bounded: a tunnel slow to die must not hold the server's shutdown.
    await Promise.race([this.ending, sleep(KILL_WAIT_MS, undefined, { ref: false })]);
  }

  private file(name: keyof typeof TUNNEL_FILES): string {
    return join(this.options.dir, TUNNEL_FILES[name]);
  }

  private later(run: NonNullable<Tunnel['run']>, ms: number, work: () => void): void {
    run.timer = setTimeout(work, ms);
    run.timer.unref?.();
  }

  private async launch(run: NonNullable<Tunnel['run']>): Promise<void> {
    if (this.run !== run) return;
    const tunnelId = this.tunnelId();
    const missing = [
      ...(existsSync(this.command.file) ? [] : ['the tunnel-client program']),
      ...(existsSync(this.file('key')) ? [] : ['its key']),
      ...(tunnelId ? [] : ['the tunnel id']),
    ];
    if (!tunnelId || missing.length > 0) {
      this.current = { state: 'not-set-up', detail: `Missing: ${missing.join(', ')}. Run node scripts/setup-alerts.mjs.` };
      // Picked up once the user has run it, with nothing to switch off and on.
      this.later(run, this.times.recheckMs, () => void this.launch(run));
      return;
    }

    try {
      const healthPort = await freePort();
      if (this.run !== run) return;
      const args = tunnelArgs(this.options, tunnelId, run.port, healthPort);
      this.spawn(run, args, healthPort);
    } catch (error) {
      this.restart(run, (error as Error).message, 0);
    }
  }

  private spawn(run: NonNullable<Tunnel['run']>, args: string[], healthPort: number): void {
    // Its own log, not the server's: what it prints is not ours to vouch for.
    writeFileSync(this.file('log'), '', { mode: 0o600 });
    const log = openSync(this.file('log'), 'a');
    let child: ChildProcess;
    try {
      child = spawn(this.command.file, [...this.command.args, ...args], {
        cwd: this.options.dir,
        env: tunnelEnv(),
        stdio: ['ignore', log, log],
        windowsHide: true,
      });
    } finally {
      closeSync(log);
    }
    const started = Date.now();
    run.child = child;
    // A server restart is a hard kill, which leaves the tunnel running: the next boot stops it.
    if (child.pid) writeFileSync(this.file('pid'), JSON.stringify({ pid: child.pid }));
    logger.info({ pid: child.pid, port: run.port }, 'Tunnel started');

    this.ending = new Promise((done) => {
      const ended = (reason: string) => {
        if (run.child === child) run.child = null;
        rmSync(this.file('pid'), { force: true });
        done();
        if (this.run !== run) return;
        if (run.timer) clearTimeout(run.timer);
        this.restart(run, reason, Date.now() - started);
      };
      child.once('exit', (code, signal) => ended(`tunnel-client ended (${signal ?? `code ${code}`}); its output is in alerts/${TUNNEL_FILES.log}`));
      // No `exit` follows a program that could not be started.
      child.once('error', (error) => {
        if (child.pid === undefined) ended(`tunnel-client could not start (${(error as NodeJS.ErrnoException).code ?? error.message})`);
      });
    });
    this.watch(run, child, healthPort, { silent: 0, answered: false });
  }

  private restart(run: NonNullable<Tunnel['run']>, reason: string, ranFor: number): void {
    // One that ran for long starts over at the shortest wait.
    if (ranFor > this.times.backoffMaxMs) run.failures = 0;
    const wait = Math.min(this.times.backoffMaxMs, this.times.backoffMs * 2 ** run.failures);
    run.failures += 1;
    this.current = { state: 'restarting', detail: reason };
    logger.warn({ reason, seconds: Math.round(wait / 1000) }, 'Tunnel down; starting it again');
    this.later(run, wait, () => void this.launch(run));
  }

  /** `/healthz` says it runs, `/readyz` that ChatGPT can reach us through it. */
  private watch(run: NonNullable<Tunnel['run']>, child: ChildProcess, healthPort: number, seen: { silent: number; answered: boolean }): void {
    this.later(run, this.times.probeMs, () => {
      void (async () => {
        const [healthy, ready] = await Promise.all(['healthz', 'readyz'].map((path) => answers(healthPort, path)));
        if (this.run !== run || run.child !== child) return;
        seen.silent = healthy ? 0 : seen.silent + 1;
        seen.answered ||= healthy;
        this.current = ready
          ? { state: 'ready', detail: null }
          : { state: 'starting', detail: healthy ? 'Running, not connected yet' : seen.answered ? 'Not answering' : null };
        this.capLog();
        if (seen.silent >= (seen.answered ? MAX_SILENT : MAX_SILENT_STARTING)) {
          logger.warn({ pid: child.pid }, 'Tunnel stopped answering');
          child.kill(); // its exit restarts it
          return;
        }
        this.watch(run, child, healthPort, seen);
      })();
    });
  }

  private capLog(): void {
    try {
      if (statSync(this.file('log')).size > MAX_LOG_BYTES) truncateSync(this.file('log'));
    } catch {
      /* Only its size is at stake. */
    }
  }

  private tunnelId(): string | null {
    try {
      const { tunnelId } = JSON.parse(readFileSync(this.file('config'), 'utf8')) as { tunnelId?: unknown };
      return typeof tunnelId === 'string' && TUNNEL_ID.test(tunnelId) ? tunnelId : null;
    } catch {
      return null;
    }
  }

  /** Stop the tunnel a killed server left behind, and only it: its pid may be another program's by now. */
  private async stopLeftover(): Promise<void> {
    let pid: unknown;
    try {
      pid = (JSON.parse(readFileSync(this.file('pid'), 'utf8')) as { pid?: unknown }).pid;
    } catch {
      return;
    }
    if (Number.isSafeInteger(pid) && (pid as number) > 0 && isRunning(pid as number)) {
      if (samePath(await executableOf(pid as number), this.command.file)) {
        logger.info({ pid }, 'Stopping the tunnel the last server left running');
        process.kill(pid as number);
        const deadline = Date.now() + KILL_WAIT_MS;
        while (isRunning(pid as number) && Date.now() < deadline) await sleep(50);
      } else {
        logger.info({ pid }, 'The recorded tunnel pid is another program now; left alone');
      }
    }
    rmSync(this.file('pid'), { force: true });
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The program file a process runs, or null when it can't be told. */
async function executableOf(pid: number): Promise<string | null> {
  try {
    if (isWindows()) {
      const command = `(Get-Process -Id ${pid}).Path`;
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        windowsHide: true,
        timeout: 15_000,
      });
      return stdout.trim() || null;
    }
    if (process.platform === 'linux') return realpathSync(`/proc/${pid}/exe`);
    const { stdout } = await execFileAsync('ps', ['-o', 'comm=', '-p', String(pid)], { timeout: 15_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function samePath(a: string | null, b: string): boolean {
  if (!a) return false;
  try {
    const [left, right] = [a, b].map((path) => realpathSync.native(path));
    return isWindows() ? left.toLowerCase() === right.toLowerCase() : left === right;
  } catch {
    return false;
  }
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });
}

function answers(port: number, path: string): Promise<boolean> {
  return new Promise((done) => {
    const request = http.get({ host: '127.0.0.1', port, path: `/${path}`, timeout: 3000 }, (response) => {
      response.resume();
      done(response.statusCode === 200);
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => done(false));
  });
}
