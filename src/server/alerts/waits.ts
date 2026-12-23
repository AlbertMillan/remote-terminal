import { randomUUID } from 'crypto';
import type { ClaudeReading } from '../sessions/claude-registry.js';

/**
 * When a session is waiting for the user, from what Claude's own registry says of it
 * (project/carmille-alerts.md, docs/alerts.md). Pure: readings, keystrokes and the clock come in.
 *
 * The registry is Claude's internal format. A status or `waitingFor` not listed here is no
 * alert, and is reported once per value: a Claude update then shows up in the log instead of
 * as silence nobody can explain.
 */

export const WAIT_TYPES = ['question', 'permission', 'idle'] as const;
export type WaitType = (typeof WAIT_TYPES)[number];

/** What a `waiting` Claude waits for, in the registry's words. */
const WAITING_FOR: Record<string, WaitType | undefined> = {
  'input needed': 'question',
  'permission prompt': 'permission',
};

/** One stretch of waiting: a new one gets a new `requestId`, a retry of its alert doesn't. */
export interface Wait {
  sessionId: string;
  type: WaitType;
  /** Epoch ms, from the registry: for `idle`, when the turn ended. */
  since: number;
  requestId: string;
}

export interface Conditions {
  now: number;
  /** When the user last typed in that session. */
  lastKeystroke: number | null;
  idleMs: number;
  kinds: Record<WaitType, boolean>;
}

type Meaning = WaitType | 'busy' | 'background' | 'unknown';

/** `background`: the turn ended and a command it left running hasn't. Claude goes on by itself
 *  when that ends, so it isn't waiting for anyone. */
export function meaningOf(reading: ClaudeReading): Meaning {
  switch (reading.status) {
    case 'busy':
      return 'busy';
    case 'idle':
      return 'idle';
    case 'shell':
      return 'background';
    case 'waiting':
      return (Object.hasOwn(WAITING_FOR, reading.waitingFor ?? '') && WAITING_FOR[reading.waitingFor ?? '']) || 'unknown';
    default:
      return 'unknown';
  }
}

/** Whether `reading` is still the very wait `wait` is about, and not a later one. */
export function stillWaiting(wait: Wait, reading: ClaudeReading | null | undefined): boolean {
  return !!reading && meaningOf(reading) === wait.type && reading.since === wait.since;
}

interface Tracked {
  /** Watched since: a wait that began earlier counts as seen. */
  from: number;
  /** The Claude process watched; another one starts with no turn behind it. */
  pid: number | null;
  /** It worked since it was last idle, so the next `idle` ends a turn. */
  turn: boolean;
  /** When it last became idle, as far as seen. A later one means it worked in between: a turn
   *  shorter than the time between two looks is never seen as `busy`. */
  idleSince: number | null;
  /** The wait it is in; `done` once alerted, or when it is never to be. */
  current: { key: string; wait: Wait; done: boolean } | null;
}

export class WaitDetector {
  private readonly tracked = new Map<string, Tracked>();
  private readonly reported = new Set<string>();

  constructor(private readonly onUnknown: (value: { status: string; waitingFor: string | null }) => void = () => {}) {}

  /** Watch a session from `now`: what already waits there is old news. */
  watch(sessionId: string, now: number): void {
    this.tracked.set(sessionId, { from: now, pid: null, turn: false, idleSince: null, current: null });
  }

  /** Forget every session but these (stopped, or no longer opted in). */
  keepOnly(sessionIds: Iterable<string>): void {
    const keep = new Set(sessionIds);
    for (const id of this.tracked.keys()) if (!keep.has(id)) this.tracked.delete(id);
  }

  /** One reading of a session; the wait to alert about, at most once each. */
  observe(sessionId: string, reading: ClaudeReading | null, conditions: Conditions): Wait | null {
    const { now, lastKeystroke, idleMs, kinds } = conditions;
    if (!this.tracked.has(sessionId)) this.watch(sessionId, now);
    const t = this.tracked.get(sessionId)!;
    // No Claude there, or its file was being written: nothing is forgotten, or the next read
    // would announce the same wait again.
    if (!reading) return null;
    if (reading.pid !== t.pid) {
      t.pid = reading.pid;
      t.turn = false;
      t.idleSince = null;
    }

    const type = meaningOf(reading);
    if (type === 'unknown') {
      this.reportUnknown(reading);
      // It may be a menu the user opened: the idle after it ends no turn by itself.
      t.idleSince = null;
    }
    if (type === 'busy') t.turn = true;
    if (type === 'busy' || type === 'background' || type === 'unknown') {
      t.current = null;
      return null;
    }

    const key = `${reading.pid}:${type}:${reading.since}`;
    if (t.current?.key !== key) {
      const old = reading.since <= t.from;
      // A Claude that has just started is idle too, and has nothing to say.
      const finished = type !== 'idle' || t.turn || (t.idleSince !== null && reading.since > t.idleSince);
      t.current = {
        key,
        wait: { sessionId, type, since: reading.since, requestId: randomUUID() },
        done: old || !finished,
      };
      t.turn = type !== 'idle';
      if (type === 'idle') t.idleSince = reading.since;
    }
    const { current } = t;
    // A kind switched on later must not announce what was already waiting.
    if (!kinds[type]) current.done = true;
    if (current.done) return null;
    if (type === 'idle' && now - Math.max(reading.since, lastKeystroke ?? 0) < idleMs) return null;
    current.done = true;
    return current.wait;
  }

  private reportUnknown({ status, waitingFor }: ClaudeReading): void {
    const value = `${status}\n${waitingFor ?? ''}`;
    if (this.reported.has(value)) return;
    this.reported.add(value);
    this.onUnknown({ status, waitingFor });
  }
}
