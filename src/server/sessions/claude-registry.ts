/**
 * Claude's own name for each running Claude session, read from its live registry
 * (`<account configDir>/sessions/<pid>.json`: `{ pid, sessionId, name, … }`). `name` is what
 * `ListAgents` shows and what other agents address with `SendMessage`, so the sidebar
 * shows it beside a session whose claude-remote name differs (docs/session-orchestration.md).
 * `status` is `busy` while it works on a turn, with `statusUpdatedAt` (epoch ms) saying since
 * when: the sidebar's working dot. The alerts (alerts/waits.ts) read every status, `waiting`
 * and its `waitingFor` included.
 *
 * The registry is Claude Code's internal format: every read degrades to "no name" and "not
 * working", never throws. A killed Claude leaves its file behind, so an entry counts only while its pid is
 * alive. The only writes are the cross-account copies (registry-mirror.ts), and reads skip
 * them: a stale copy must never name a session.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { createLogger } from '../utils/logger.js';
import { allSessionsDirs } from '../accounts.js';
import { getConfig } from '../config.js';
import {
  isMirrorTarget,
  loadMirrorManifest,
  mirrorTargets,
  saveMirrorManifest,
  syncRegistryMirrors,
  type MirrorManifest,
} from './registry-mirror.js';

const logger = createLogger('claude-registry');

/** Every account's live registry: each session's `claude` writes to its own account's. */
export function claudeRegistryDirs(): string[] {
  return allSessionsDirs();
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but isn't ours to signal.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** One live entry's status as Claude wrote it: alerts/waits.ts gives it a meaning. */
export interface ClaudeReading {
  pid: number;
  /** `busy`, `idle`, `waiting` (a dialog is open), `shell` (turn over, a background command still runs)… */
  status: string;
  /** What a `waiting` one waits for: `input needed`, `permission prompt`… */
  waitingFor: string | null;
  /** Since when (epoch ms). */
  since: number;
}

/** What the registry says of the running Claudes, each map keyed by Claude session id. */
export interface ClaudeRegistryState {
  /** Claude's name for the conversation. */
  names: Map<string, string>;
  /** Since when it has been working (ISO); idle ones are absent. */
  working: Map<string, string>;
  /** Since when it has said `idle` (epoch ms). Absent: working, or anything it didn't say. */
  idle: Map<string, number>;
  /** The status itself, whatever it is. */
  readings: Map<string, ClaudeReading>;
}

/** Names and working states of every live entry in `dirs`. */
export function readClaudeRegistry(
  dirs: string | string[] = claudeRegistryDirs(),
  isAlive: (pid: number) => boolean = pidAlive,
  skip: Set<string> = new Set()
): ClaudeRegistryState {
  const state: ClaudeRegistryState = { names: new Map(), working: new Map(), idle: new Map(), readings: new Map() };
  for (const dir of Array.isArray(dirs) ? dirs : [dirs]) readRegistryDir(dir, isAlive, state, skip);
  return state;
}

/** Claude session id → Claude's name, for every live entry in `dirs`. */
export function readClaudeNames(
  dirs?: string | string[],
  isAlive?: (pid: number) => boolean,
  skip?: Set<string>
): Map<string, string> {
  return readClaudeRegistry(dirs, isAlive, skip).names;
}

function readRegistryDir(
  dir: string,
  isAlive: (pid: number) => boolean,
  state: ClaudeRegistryState,
  skip: Set<string>
): void {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return;
  }
  for (const file of files) {
    if (isMirrorTarget(skip, join(dir, file))) continue;
    try {
      const entry = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>;
      const { pid, sessionId, name, status, statusUpdatedAt, waitingFor } = entry;
      if (typeof pid !== 'number' || typeof sessionId !== 'string' || !isAlive(pid)) continue;
      if (typeof name === 'string' && name) state.names.set(sessionId, name);
      if (typeof status === 'string' && typeof statusUpdatedAt === 'number' && !Number.isNaN(new Date(statusUpdatedAt).getTime())) {
        state.readings.set(sessionId, {
          pid,
          status,
          waitingFor: typeof waitingFor === 'string' ? waitingFor : null,
          since: statusUpdatedAt,
        });
      }
      if (status === 'busy' && typeof statusUpdatedAt === 'number') {
        // Throws on a number no date holds, which leaves the entry as not working.
        state.working.set(sessionId, new Date(statusUpdatedAt).toISOString());
      }
      if (status === 'idle' && typeof statusUpdatedAt === 'number') state.idle.set(sessionId, statusUpdatedAt);
    } catch {
      // Mid-write or not ours to understand: skip it.
    }
  }
}

let latest: ClaudeRegistryState = { names: new Map(), working: new Map(), idle: new Map(), readings: new Map() };

/** The last read's name for a Claude session id, or null. */
export function claudeNameFor(claudeSessionId: string | null | undefined): string | null {
  return claudeSessionId ? latest.names.get(claudeSessionId) ?? null : null;
}

/** Since when that conversation has been working, by the last read; null when it isn't. */
export function claudeWorkingSince(claudeSessionId: string | null | undefined): string | null {
  return claudeSessionId ? latest.working.get(claudeSessionId) ?? null : null;
}

/** Since when that conversation's Claude has been idle, read now rather than at the last poll:
 *  whoever asks is about to type into it. Null when it is working, not running or unclear. */
export function claudeIdleSince(claudeSessionId: string): number | null {
  return readNow().idle.get(claudeSessionId) ?? null;
}

/** Every live Claude's status, read now (the alerts poll faster than the sidebar does). */
export function claudeReadings(): Map<string, ClaudeReading> {
  return readNow().readings;
}

function readNow(): ClaudeRegistryState {
  return readClaudeRegistry(claudeRegistryDirs(), pidAlive, manifest ? mirrorTargets(manifest) : undefined);
}

const POLL_MS = 5000;
let timer: NodeJS.Timeout | null = null;

// Cross-account copies (project/cross-account-messaging.md). Never on an isolated boot
// (CLAUDE_REMOTE_CONFIG) or under the tests: both would write into the real config folders,
// and with the setting off would delete the live server's copies.
let manifest: MirrorManifest | null = null;

function manifestPath(): string {
  return join(getConfig().persistence.dataDir, 'registry-mirrors.json');
}

function mirrorsActive(): boolean {
  return !process.env.CLAUDE_REMOTE_CONFIG && !process.env.VITEST;
}

/** One mirror pass; returns the copies to skip when reading the registry. */
function syncMirrors(enabled: boolean): Set<string> {
  if (!mirrorsActive()) return new Set();
  manifest ??= loadMirrorManifest(manifestPath());
  const result = syncRegistryMirrors({ dirs: claudeRegistryDirs(), enabled, isAlive: pidAlive, manifest });
  if (result.changed) saveMirrorManifest(manifestPath(), manifest);
  return mirrorTargets(manifest);
}

/**
 * Re-read the registry every few seconds and call `onChange` with claude-remote session id
 * → Claude name whenever that mapping changes, and `onWorking` with id → working since
 * whenever that one does. Polled: Claude starts, exits and `/rename`s without telling us, and
 * the claude-session hook only says which conversation a session holds, not what Claude
 * calls it or whether it is busy.
 */
export function startClaudeRegistryWatch(
  sessions: () => { id: string; claudeSessionId: string | null }[],
  onChange: (names: Record<string, string>) => void,
  onWorking: (working: Record<string, string>) => void
): void {
  let lastNames = '';
  let lastWorking = '';
  const tick = () => {
    try {
      const copies = syncMirrors(getConfig().sessions.crossAccountMessaging === true);
      latest = readClaudeRegistry(claudeRegistryDirs(), pidAlive, copies);
      const names: Record<string, string> = {};
      const working: Record<string, string> = {};
      for (const s of sessions()) {
        const name = claudeNameFor(s.claudeSessionId);
        if (name) names[s.id] = name;
        const since = claudeWorkingSince(s.claudeSessionId);
        if (since) working[s.id] = since;
      }
      const namesKey = JSON.stringify(names);
      if (namesKey !== lastNames) {
        lastNames = namesKey;
        onChange(names);
      }
      const workingKey = JSON.stringify(working);
      if (workingKey !== lastWorking) {
        lastWorking = workingKey;
        onWorking(working);
      }
    } catch (error) {
      logger.warn({ error }, 'claude-registry: poll failed');
    }
  };
  tick();
  timer = setInterval(tick, POLL_MS);
  timer.unref?.();
}

/** Stops the poll and removes every cross-account copy: none may outlive the server. */
export function stopClaudeRegistryWatch(): void {
  if (timer) clearInterval(timer);
  timer = null;
  try {
    syncMirrors(false);
  } catch (error) {
    logger.warn({ error }, 'claude-registry: could not remove cross-account copies');
  }
}
