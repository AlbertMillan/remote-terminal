import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { unlinkSync } from 'fs';
import { join } from 'path';
import { getConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';
import { recordRunEnd, recordRunStart, type RunTag } from '../usage/store.js';
import { emitRunSettled } from './run-events.js';
import { accountEnv, assertAccountReady, defaultAccount, projectAccount } from '../accounts.js';
import { git, gitStatusEntries, type GitStatusEntry } from '../utils/git.js';
import { pathKey } from '../utils/paths.js';
import { factorySeatSettings } from '../factory/seats.js';

export type { RunTag } from '../usage/store.js';

const logger = createLogger('claude-run');

/**
 * The one hardened path for headless `claude -p` runs: session-log generation,
 * PROJECT.md migration and every pipeline stage.
 *
 * A prompt's "only modify X" is ADVISORY — `--permission-mode acceptEdits`
 * auto-approves writes and the CLI cannot path-restrict them. Enforcement is
 * the working-tree diff taken around every run, which reverts anything touched
 * outside the allowed globs. Keep both halves.
 */

/**
 * Rejection raised when a run is aborted by its caller rather than failing.
 *
 * Distinct from a generic Error so callers can tell "the user stopped this" from
 * "this broke", and log it as the former. The job runner relies on the
 * distinction to avoid reporting a deliberate cancellation as a stage failure.
 */
export class RunAbortedError extends Error {
  constructor(message = 'run aborted') {
    super(message);
    this.name = 'RunAbortedError';
  }
}

/**
 * A run killed at its time limit. Its session is intact up to the kill, so the
 * factory continues it at once rather than parking it until the cache is cold
 * (project/factory-context-controls.md, f-14iwci).
 */
export class RunTimedOutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`run timed out after ${formatDuration(timeoutMs)}`);
    this.name = 'RunTimedOutError';
  }
}

/**
 * A `claude` that exited non-zero. The message is the one every caller already
 * logs; the code and how long the process lived let the factory tell a launch
 * that never started, or a process killed at logoff, from a run that failed
 * (factory/parks.ts `classifyRunFailure()`).
 */
export class RunExitError extends Error {
  constructor(
    readonly exitCode: number | null,
    /** Milliseconds from spawn to exit. */
    readonly ranMs: number,
    stderr: string
  ) {
    super(`claude exited with code ${exitCode}: ${stderr.slice(0, 500)}`);
    this.name = 'RunExitError';
  }
}

/** "1200000ms" is not a number anyone reads as 20 minutes on a failed job row. */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return `${minutes}m`;
}

// ---------------------------------------------------------------------------
// Concurrency queue — caps simultaneous `claude -p` runs, per lane.
// ---------------------------------------------------------------------------

/**
 * Runs queue per LANE, not globally — otherwise one project's stage waits on
 * another's, invisibly. See `docs/code-factory.md`.
 *
 * The lane is the project, passed by the factory runner. Runs without one (the
 * session-log generator, PROJECT.md migration) share the default lane: they are
 * background work and should not multiply.
 */
const DEFAULT_LANE = '';

interface Lane {
  active: number;
  pending: (() => void)[];
}

const lanes = new Map<string, Lane>();

function laneFor(key: string): Lane {
  let lane = lanes.get(key);
  if (!lane) {
    lane = { active: 0, pending: [] };
    lanes.set(key, lane);
  }
  return lane;
}

/** Runs one lane may have going at once (Settings → Sessions, `projectLog.maxConcurrent`). */
function laneDepth(): number {
  return Math.max(1, getConfig().projectLog.maxConcurrent);
}

/**
 * Start a lane's queued runs while it has room. Read against the depth in force
 * now, not when they queued, so a raised limit starts every run it makes room
 * for rather than one per finished run.
 */
function fill(laneKey: string, lane: Lane): void {
  while (lane.pending.length > 0 && lane.active < laneDepth()) lane.pending.shift()!();
  // An idle lane is dropped so a long-lived server does not accumulate one per
  // project it has ever touched.
  if (lane.active === 0 && lane.pending.length === 0 && lanes.get(laneKey) === lane) lanes.delete(laneKey);
}

/** Start the queued runs a raised `projectLog.maxConcurrent` now has room for. */
export function refillLanes(): void {
  for (const [key, lane] of [...lanes]) fill(key, lane);
}

export function runQueued<T>(task: () => Promise<T>, laneKey = DEFAULT_LANE): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const lane = laneFor(laneKey);
    const start = () => {
      lane.active++;
      task()
        .then(resolve, reject)
        .finally(() => {
          lane.active--;
          fill(laneKey, lane);
        });
    };
    lane.pending.push(start);
    fill(laneKey, lane);
  });
}

/** Number of runs currently executing, seat and lane alike (tests check a slot is released). */
export function activeRunCount(): number {
  let total = seatHeld.length;
  for (const lane of lanes.values()) total += lane.active;
  return total;
}

// ---------------------------------------------------------------------------
// Seats — admission of factory agent runs (project/factory-seats.md).
// ---------------------------------------------------------------------------

/**
 * A factory step's run takes a SEAT instead of a lane slot: Settings → Factory →
 * Seats agents run at once across every project, and a unit holds one only for
 * as long as its agent runs. Verify, merge and the time between steps hold none,
 * which is what lets two units of one project overlap (with lane depth 1 they
 * queued behind each other for hours, and resumed cold).
 *
 * Seat runs are still serialised per run folder (the worktree): two agents in
 * one checkout would trip over each other's git state. Distinct worktrees, even
 * of one project, run side by side. Non-factory runs (session log, migration,
 * intake, the merge resolver) never take a seat; they keep their lanes and
 * `projectLog.maxConcurrent`.
 */
export interface SeatRequest {
  /** Who holds the seat while the run is admitted: the board's unit key (`<pathKey>|<unitId>`). */
  holder: string;
  /**
   * Back-to-back (Settings → Factory): this unit's previous agent call, in the same
   * claim, just finished, so its prompt cache is warm. With the setting on it is
   * admitted ahead of every waiter that is not; the runner sets it only within one
   * step chain, so the priority ends when the unit parks, requeues or hands off.
   */
  warm?: boolean;
}

interface SeatHeld {
  holder: string;
  folder: string;
}

interface SeatWaiter extends SeatHeld {
  warm: boolean;
  start: () => void;
}

const seatHeld: SeatHeld[] = [];
const seatQueue: SeatWaiter[] = [];

/** Seats in force, read on every admission so a Settings change applies to the next free seat. */
function seatTotal(): number {
  return Math.max(1, factorySeatSettings().total);
}

/**
 * The waiters in the order they are admitted: arrival order, except that with
 * Back-to-back on a warm unit goes ahead of the cold ones (each group keeps its
 * arrival order). Read per admission, so switching it applies to the next seat.
 */
function seatOrder(): SeatWaiter[] {
  if (!factorySeatSettings().backToBack) return [...seatQueue];
  return [...seatQueue.filter((w) => w.warm), ...seatQueue.filter((w) => !w.warm)];
}

/** Admit waiters while a seat is free, skipping one whose folder already has a run in it. */
function fillSeats(): void {
  for (;;) {
    if (seatHeld.length >= seatTotal()) return;
    const busy = new Set(seatHeld.map((h) => h.folder));
    const next = seatOrder().find((w) => !busy.has(w.folder));
    if (!next) return;
    seatQueue.splice(seatQueue.indexOf(next), 1);
    next.start();
  }
}

const seatFreed = new Set<() => void>();
const seatsChanged = new Set<() => void>();

/**
 * Called after every seat run ends (its seat given back, waiters admitted): the
 * dispatcher claims new work then, rather than at its next interval, since a
 * unit between steps (verify) leaves its seat free. Returns the unsubscribe.
 */
export function onSeatFreed(listener: () => void): () => void {
  seatFreed.add(listener);
  return () => seatFreed.delete(listener);
}

/**
 * Called whenever who holds or waits for a seat changes (a run queued, admitted,
 * dropped or ended). factory-boot.ts turns it into a factory change, so the
 * board's runState/queuePos are pushed: no store write marks an admission.
 */
export function onSeatsChanged(listener: () => void): () => void {
  seatsChanged.add(listener);
  return () => seatsChanged.delete(listener);
}

/**
 * Never throws. These fire inside a run's `finally`, whose promise nobody
 * awaits: a listener's throw there would be an unhandled rejection, which
 * shuts the server down (index.ts).
 */
function notifySeats(listeners: Set<() => void>): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      logger.warn({ error: (error as Error).message }, 'claude-run: seat listener failed');
    }
  }
}

/** Admit the waiters a raised Seats now has room for. */
export function refillSeats(): void {
  fillSeats();
  notifySeats(seatsChanged);
}

export interface SeatState {
  total: number;
  used: number;
  /** Units running an agent now. */
  holders: string[];
  /** Units whose agent waits for a seat, in the order they will get one. */
  waiting: string[];
}

export function seatState(): SeatState {
  return {
    total: seatTotal(),
    used: seatHeld.length,
    holders: seatHeld.map((h) => h.holder),
    waiting: seatOrder().map((w) => w.holder),
  };
}

/**
 * Run `task` once a seat is free. A run aborted while it waits leaves the queue
 * at once (RunAbortedError), so a cancelled unit never shows as waiting.
 */
export function runSeated<T>(task: () => Promise<T>, seat: SeatRequest, folder: string, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RunAbortedError());
      return;
    }
    const held: SeatHeld = { holder: seat.holder, folder: pathKey(folder) };
    const onAbort = () => {
      const at = seatQueue.indexOf(waiter);
      if (at < 0) return; // already running: spawnClaude's own listener kills it
      seatQueue.splice(at, 1);
      reject(new RunAbortedError());
      notifySeats(seatsChanged);
    };
    const waiter: SeatWaiter = {
      ...held,
      warm: seat.warm === true,
      start: () => {
        signal?.removeEventListener('abort', onAbort);
        seatHeld.push(held);
        task()
          .then(resolve, reject)
          .finally(() => {
            seatHeld.splice(seatHeld.indexOf(held), 1);
            fillSeats();
            notifySeats(seatFreed);
            notifySeats(seatsChanged);
          });
      },
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    seatQueue.push(waiter);
    fillSeats();
    // Queued or admitted at once: either way the board's view of it changed.
    notifySeats(seatsChanged);
  });
}

// ---------------------------------------------------------------------------
// Headless generation
// ---------------------------------------------------------------------------

/**
 * Kill the spawned process tree. With shell:true the direct child is the shell
 * (cmd.exe on Windows); a plain kill() would leave the real `claude` grandchild
 * orphaned (and still burning quota), so on Windows we taskkill the whole tree.
 * Settles once taskkill has exited, for a caller that must not touch the
 * folder while a grandchild is still writing to it.
 */
export function killTree(child: ReturnType<typeof spawn>): Promise<void> {
  if (process.platform === 'win32' && child.pid) {
    return new Promise((done) => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      killer.on('error', () => {
        child.kill();
        done();
      });
      killer.on('close', () => done());
    });
  }
  child.kill();
  return Promise.resolve();
}

export interface ClaudeRunResult {
  isError: boolean; // claude's own `is_error` flag
  result: string; // claude's final result text
  permissionDenials: number; // count of denied tool calls (out-of-scope attempts)
  /**
   * The Claude session id of this run, when the envelope reports one. Lets a
   * background pass be resumed interactively later ("take over"), which is the
   * escape hatch when a run needs a human decision.
   */
  sessionId: string | null;
}

/**
 * Parse the `--output-format json` envelope; tolerant of unexpected shapes.
 *
 * Usage is deliberately NOT read from here. The envelope arrives only when a
 * run completes (a killed run prints none), and on `--resume` it reports the
 * whole session's running total rather than this run's — so every figure
 * comes from the transcript ledger instead. See `docs/token-usage-feature.md`.
 */
export function parseClaudeResult(stdout: string): ClaudeRunResult {
  const empty: ClaudeRunResult = { isError: false, result: '', permissionDenials: 0, sessionId: null };
  if (!stdout.trim()) return empty;
  try {
    const j = JSON.parse(stdout) as {
      is_error?: unknown;
      result?: unknown;
      permission_denials?: unknown;
      session_id?: unknown;
    };
    return {
      isError: j.is_error === true,
      result: typeof j.result === 'string' ? j.result : '',
      permissionDenials: Array.isArray(j.permission_denials) ? j.permission_denials.length : 0,
      sessionId: typeof j.session_id === 'string' && j.session_id ? j.session_id : null,
    };
  } catch {
    return empty;
  }
}

export interface SpawnOptions {
  /** Tools the run may use. Defaults to the read + scoped-write set. */
  allowedTools?: string[];
  /** Override the run timeout; defaults to projectLog.timeoutMs. 0 means no time limit. */
  timeoutMs?: number;
  /**
   * Called once the process actually starts, which is NOT when the run was
   * requested: it may have waited in its lane first. The timeout below is
   * armed here too, so queue time never counts against a stage's budget.
   */
  onSpawn?: () => void;
  /**
   * Continue this Claude session instead of starting a new one.
   *
   * The session is resolved from `cwd`, so it must be a session that ran in
   * this same worktree — which every stage of a job does.
   */
  resumeSessionId?: string;
  /**
   * Start a NEW session under this id (`--session-id`), so its transcript is
   * known before the process writes a line of it. Ignored with
   * `resumeSessionId`, which keeps the resumed session's id.
   */
  sessionId?: string;
  /**
   * Abort the run. Kills the child process tree if one is already running, and
   * skips spawning entirely if the run is still queued behind maxConcurrent —
   * which a registry of live child processes would miss.
   */
  signal?: AbortSignal;
  /**
   * The Claude login it runs under (accounts.ts): its `CLAUDE_CONFIG_DIR` and the
   * stripped auth/telemetry env. runClaude resolves it from the tag's project
   * when unset; a bare spawnClaude uses the default account.
   */
  account?: string;
  /**
   * `--model` for this run; unset keeps the CLI's default. Passed through a
   * shell (`shell: true`), so anything but a plain model name is ignored.
   */
  model?: string;
  /** `--effort` for this run; unset keeps the CLI's default. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * `--add-dir` folders: outside `cwd`, yet the run may edit in them (acceptEdits
   * covers them). Absolute paths only, passed quoted through the shell, so one
   * holding a quote or a shell metacharacter refuses the run rather than being
   * dropped (the step would then write nowhere) or interpreted.
   */
  addDirs?: string[];
  /**
   * `--autocompact <tokens>`: compact the conversation once its context reaches
   * this many tokens (the CLI refuses under 100k). Unset or 0 keeps the CLI's
   * default. The factory's cap (project/factory-context-controls.md).
   */
  autocompactTokens?: number;
  /**
   * `--settings <file>`: one more settings file for this run only (the factory's
   * compaction hooks, factory/context-cap.ts). Absolute, checked like `addDirs`.
   */
  settingsFile?: string;
}

/** The CLI's floor for `--autocompact`; a smaller value would fail the run. */
const MIN_AUTOCOMPACT = 100_000;

/** `--autocompact` and `--settings` for a run; throws for a settings path that could not be passed safely. */
export function contextArgs(options: Pick<SpawnOptions, 'autocompactTokens' | 'settingsFile'>): string[] {
  const out: string[] = [];
  const cap = options.autocompactTokens;
  if (typeof cap === 'number' && Number.isInteger(cap) && cap >= MIN_AUTOCOMPACT) out.push('--autocompact', String(cap));
  if (options.settingsFile) {
    if (!SAFE_ADD_DIR.test(options.settingsFile)) {
      throw new Error(`Refusing --settings ${JSON.stringify(options.settingsFile)}: not a plain absolute path`);
    }
    out.push('--settings', `"${options.settingsFile}"`);
  }
  return out;
}

/** An `--add-dir` folder fit to go through `shell: true` in double quotes: absolute, local, no metacharacters. */
const SAFE_ADD_DIR = /^(?:[A-Za-z]:[\\/]|\/(?!\/))[^"%!^&|<>`$\r\n]*$/;

/** The `--add-dir` arguments, quoted; throws for a folder that could not be passed safely. */
export function addDirArgs(dirs: string[] | undefined): string[] {
  return (dirs ?? []).flatMap((dir) => {
    // A trailing `\` would escape the closing quote in Windows' argument parsing.
    const clean = dir.replace(/[\\/]+$/, '');
    if (!SAFE_ADD_DIR.test(dir) || !clean) throw new Error(`Refusing --add-dir ${JSON.stringify(dir)}: not a plain absolute folder`);
    return ['--add-dir', `"${clean}"`];
  });
}

/** The `--effort` levels the CLI takes; anything else is never passed to the shell. */
const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface RunOptions extends SpawnOptions {
  /**
   * Treat any denied tool call as a hard failure. Default true.
   *
   * For the session-log generator a denial signals an attempted out-of-scope
   * WRITE, which is exactly the thing worth aborting over. For a read-only
   * pipeline stage it usually means the model reached for a shell command that
   * simply isn't in its allowlist, was refused, and carried on — the sandbox
   * working as designed. Stages that verify their own output contract set this
   * false and rely on the scope-revert below for file safety.
   */
  failOnDenial?: boolean;
  /**
   * What this run is for — its project, and job/stage for a pipeline stage.
   * The run is recorded under its session id BEFORE it spawns, which is what
   * lets the usage ledger attribute its transcript, a killed run's included.
   * Every caller passes one; an untagged run's spend reads as an interactive
   * session's.
   */
  tag?: RunTag;
  /**
   * The queue lane this run belongs to — the project, for a pipeline stage.
   * Runs in different lanes never wait for each other. Ignored with `seat`.
   */
  laneKey?: string;
  /**
   * A factory step's run: admitted by seat (Settings → Factory → Seats), not by
   * lane, serialised only against runs in the same folder. See runSeated.
   */
  seat?: SeatRequest;
}

const DEFAULT_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write'];

/**
 * The built-in tools a run is given, derived from what it already allows.
 *
 * `--allowedTools` is a PERMISSION list: it decides what may be called, and
 * changes not a single token of the prompt. `--tools` decides which definitions
 * exist at all, and the difference is most of the prompt — the full built-in set
 * costs ~22.7k tokens per turn against ~4.5k for the six a stage uses, and a
 * stage re-reads that on every turn. The tools nobody here can call are the
 * expensive ones: Workflow alone is ~8.6k, PowerShell ~4k, Agent ~2.5k.
 *
 * Permission patterns (`Bash(git *)`) reduce to their tool name, and MCP tool
 * names are dropped: `--tools` names built-ins only.
 *
 * NOTE for whoever enables MCP for a stage (browser-driven QA is the likely
 * one): dropping `--strict-mcp-config` while `--tools` omits `ToolSearch` makes
 * every MCP tool load EAGERLY rather than deferred — measured at 134k prompt
 * tokens against 28k. Scope it with `--mcp-config` to the single server needed,
 * or keep `ToolSearch` in the set.
 */
export function builtinToolsFor(allowed: string[]): string[] {
  const names = allowed
    .map((t) => t.split('(')[0].trim())
    .filter((t) => t && !t.includes('__'));
  return [...new Set(names)];
}

/**
 * `--allowedTools` (what may be called) and `--tools` (which definitions exist at all, the
 * largest term in a run's prompt: builtinToolsFor). For a run with no tools the empty
 * `--tools` is quoted: run through a shell, a bare empty argument vanishes and the flag
 * swallows the next one.
 */
export function toolArgs(allowed: string[]): string[] {
  if (allowed.length === 0) return ['--tools', '""'];
  return ['--allowedTools', allowed.join(','), '--tools', builtinToolsFor(allowed).join(',')];
}

/**
 * One headless `claude -p` invocation (no queue, no scope checks). Resolves with
 * the parsed result on a clean exit; rejects on non-zero exit / spawn error /
 * timeout.
 */
// A model name or alias (`sonnet`, `claude-sonnet-5-5`, `opus[1m]`): nothing a shell would act on.
const SAFE_MODEL = /^[A-Za-z0-9._\-[\]]+$/;

export function spawnClaude(
  cwd: string,
  prompt: string,
  options: SpawnOptions = {}
): Promise<ClaudeRunResult> {
  const cfg = getConfig().projectLog;
  const timeoutMs = options.timeoutMs ?? cfg.timeoutMs;
  const allowed = options.allowedTools ?? DEFAULT_TOOLS;
  let addDirs: string[];
  let context: string[];
  try {
    addDirs = addDirArgs(options.addDirs);
    context = contextArgs(options);
  } catch (error) {
    return Promise.reject(error);
  }
  const env = accountEnv(process.env, options.account ?? defaultAccount()) as NodeJS.ProcessEnv;
  // The env var beats `--autocompact` in the CLI's precedence: one inherited from
  // the server's shell would silently replace the run's cap.
  if (context.includes('--autocompact')) delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;

  return new Promise<ClaudeRunResult>((resolve, reject) => {
    // Nothing to kill yet, so an already-aborted signal must short-circuit before
    // the spawn rather than racing it.
    if (options.signal?.aborted) {
      reject(new RunAbortedError());
      return;
    }

    // Prompt is delivered via stdin (not argv) so shell quoting can't mangle it;
    // the static flag args are space-free, safe under shell:true (needed to
    // resolve `claude`/`claude.cmd` from PATH on Windows).
    const child = spawn(
      cfg.claudeCommand,
      [
        '-p',
        '--permission-mode',
        'acceptEdits',
        ...toolArgs(allowed),
        // Do not load the user's MCP servers. A stage's allowlist is file tools
        // only, so no MCP tool is callable from one — but without this every run
        // still starts every configured server and carries all of their tool
        // definitions in its prompt. Measured at ~7.3k tokens per run on this
        // machine, on top of the startup cost of each server process.
        '--strict-mcp-config',
        // Same argument for skills: a stage cannot invoke one, and the listing
        // is ~2.4k tokens of every prompt. Both flags pay off per TURN, because
        // the prefix is re-read on each one.
        '--disable-slash-commands',
        // Continuing the conversation that asked the question, rather than
        // starting one that has to rediscover the repository. See design.ts.
        ...(options.resumeSessionId ? ['--resume', options.resumeSessionId] : []),
        // A new session named up front, so the usage ledger can attribute its
        // transcript from the first line — before any envelope exists.
        ...(!options.resumeSessionId && options.sessionId ? ['--session-id', options.sessionId] : []),
        ...(options.model && SAFE_MODEL.test(options.model) ? ['--model', options.model] : []),
        ...(options.effort && EFFORTS.includes(options.effort) ? ['--effort', options.effort] : []),
        // Variadic in the CLI: always followed by another flag here, never by the prompt.
        ...addDirs,
        ...context,
        '--output-format',
        'json',
      ],
      {
        cwd,
        shell: true,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      }
    );

    // The run is now a real process. Until this point it was queued, and a
    // stage that reports itself as running while it waits is the reason a job
    // looks hung when it is merely behind something else.
    options.onSpawn?.();
    const spawnedAt = Date.now();

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    // Same teardown as the timeout path — the only difference is who asked.
    const onAbort = () => {
      killTree(child);
      finish(() => reject(new RunAbortedError()));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    // 0 (or less) is "no time limit" (Settings → Factory's step timeout): a 0 ms
    // timer would kill the run the moment it spawned.
    // Settles only once the tree is dead: the factory continues a timed-out run in the
    // same session and worktree at once, and a `claude` still dying would write beside it.
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            void killTree(child).then(() => finish(() => reject(new RunTimedOutError(timeoutMs))));
          }, timeoutMs)
        : undefined;

    child.stdout?.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr?.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', (err) => finish(() => reject(err)));
    child.on('close', (code) => {
      // Killed at the timeout: the timer's kill settles it, as a timeout, not as an exit code.
      if (timedOut) return;
      if (code === 0) return finish(() => resolve(parseClaudeResult(stdout)));
      finish(() => reject(new RunExitError(code, Date.now() - spawnedAt, stderr)));
    });

    // claude may close stdin before we finish writing (fast failure / auth
    // prompt). Without this listener the resulting EPIPE becomes an
    // uncaughtException, which the server's handler turns into process.exit.
    child.stdin?.on('error', () => {});
    child.stdin?.end(prompt);
  });
}

// --- Post-run edit-scope enforcement --------------------------------------

function globToRegExp(glob: string): RegExp {
  let s = glob.replace(/\\/g, '/').replace(/[.+^${}()|[\]]/g, '\\$&');
  // `**/` => zero or more dir segments; `**` => anything; `*` => within-segment.
  s = s
    .replace(/\*\*\//g, 'GS_SLASH')
    .replace(/\*\*/g, 'GS_ANY')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/GS_SLASH/g, '(?:[^/]+/)*')
    .replace(/GS_ANY/g, '.*');
  return new RegExp(`^${s}$`, 'i');
}

export function isAllowedPath(relPath: string, allowedGlobs: string[]): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return allowedGlobs.some((g) => globToRegExp(g).test(norm));
}

/**
 * Revert files the run changed outside `allowedGlobs`. `preEntries` are the
 * paths already dirty before the run (left untouched — they predate it).
 * Returns the list reverted. No-op for non-git projects (preEntries === null).
 */
export async function revertOutOfScope(
  cwd: string,
  preEntries: GitStatusEntry[] | null,
  allowedGlobs: string[]
): Promise<string[]> {
  if (preEntries === null) return [];
  const prePaths = new Set(preEntries.map((e) => e.path));
  const post = await gitStatusEntries(cwd);
  if (post === null) return [];
  const reverted: string[] = [];
  for (const { path: rel, untracked } of post) {
    if (prePaths.has(rel)) continue; // predates the run
    if (isAllowedPath(rel, allowedGlobs)) continue; // in scope
    try {
      if (untracked) unlinkSync(join(cwd, rel));
      else await git(cwd, ['checkout', '--', rel]);
      reverted.push(rel);
    } catch {
      reverted.push(`${rel} (revert failed)`);
    }
  }
  return reverted;
}

/**
 * Queued `claude -p` run with two safety layers:
 *  - hard-fail if claude reports an error or any denied tool call, and
 *  - revert any file the run touched outside `allowedGlobs` (git projects).
 */
export async function runClaude(
  cwd: string,
  prompt: string,
  allowedGlobs: string[],
  options: RunOptions = {}
): Promise<ClaudeRunResult> {
  const failOnDenial = options.failOnDenial !== false;
  // When the run asked for a seat or a lane slot: agent_runs.queued_at, so the wait is measurable.
  const queuedAt = new Date().toISOString();
  const run = async (): Promise<ClaudeRunResult> => {
    // A run can sit in the queue for as long as the runs ahead of it take, which
    // is exactly when a cancel is most likely to land. Checking here means such a
    // run is dropped without ever touching the working tree.
    if (options.signal?.aborted) throw new RunAbortedError();
    // A run with no session of its own (a job stage, the session log) runs under its
    // project's account; refused, like a session, when that folder holds the wrong login.
    const account = options.account ?? projectAccount(options.tag?.projectCwd ?? cwd);
    assertAccountReady(account);
    const preEntries = await gitStatusEntries(cwd);

    // Name the session and record the run before the process exists: a run
    // killed a second in has already written transcript lines, and they are
    // only attributable if this row is there when the ledger reads them. A
    // resumed run keeps its session's id; the run window tells it apart.
    const sessionId = options.resumeSessionId ?? randomUUID();
    const runId = options.tag
      ? recordRunStart(sessionId, options.tag, { queuedAt, resumed: options.resumeSessionId !== undefined })
      : null;
    let result: ClaudeRunResult;
    try {
      result = await spawnClaude(cwd, prompt, { ...options, sessionId, account });
    } finally {
      recordRunEnd(runId);
      emitRunSettled();
    }
    if (result.isError || (failOnDenial && result.permissionDenials > 0)) {
      throw new Error(
        `claude run rejected (isError=${result.isError}, permissionDenials=${result.permissionDenials})` +
          (result.result ? `: ${result.result.slice(0, 200)}` : '')
      );
    }
    if (result.permissionDenials > 0) {
      // Still worth surfacing: a run repeatedly reaching for a tool it lacks may
      // mean the stage's allowlist is wrong, even when the output was fine.
      logger.warn(
        { cwd, denials: result.permissionDenials },
        'claude-run: tool calls were denied by the allowlist'
      );
    }
    const reverted = await revertOutOfScope(cwd, preEntries, allowedGlobs);
    if (reverted.length > 0) {
      logger.warn({ cwd, reverted }, 'claude-run: reverted out-of-scope edits made by the run');
    }
    return result;
  };
  return options.seat ? runSeated(run, options.seat, cwd, options.signal) : runQueued(run, options.laneKey);
}
