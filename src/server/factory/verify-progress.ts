import type { FactoryVerifyProgress } from '../../shared/protocol.js';
import { factoryEvents } from './events.js';

/**
 * A merge entry's verify as it runs (project/factory-verify-retries.md), in
 * memory and keyed by the entry's id: the board's merge summary reads it
 * (board.ts), and output lines change it many times a second, so a change is
 * pushed (the factory change event, which sends `factory.summary`) at most
 * once per `PUSH_INTERVAL_MS`. A step boundary pushes at once. Kept after a
 * park so the drawer still names the failures; dropped when the entry merges
 * or is retried. A restart forgets it: the row's detail still says why it parked.
 */

export const PUSH_INTERVAL_MS = 2000;

const progress = new Map<string, FactoryVerifyProgress>();
let lastPush = 0;
let pending: NodeJS.Timeout | null = null;

export function verifyProgress(mergeId: string): FactoryVerifyProgress | null {
  return progress.get(mergeId) ?? null;
}

/** Replace an entry's progress; `now` pushes at once (a command started or ended). */
export function setVerifyProgress(mergeId: string, value: FactoryVerifyProgress, opts: { now?: boolean } = {}): void {
  progress.set(mergeId, value);
  if (opts.now) push();
  else schedulePush();
}

export function clearVerifyProgress(mergeId: string): void {
  if (progress.delete(mergeId)) push();
}

/** Every entry forgotten and no push pending (tests). */
export function resetVerifyProgress(): void {
  progress.clear();
  if (pending) clearTimeout(pending);
  pending = null;
  lastPush = 0;
}

function push(): void {
  if (pending) clearTimeout(pending);
  pending = null;
  lastPush = Date.now();
  factoryEvents.emitChange();
}

function schedulePush(): void {
  if (pending) return;
  const wait = Math.max(0, lastPush + PUSH_INTERVAL_MS - Date.now());
  if (wait === 0) return push();
  pending = setTimeout(push, wait);
  pending.unref?.();
}
