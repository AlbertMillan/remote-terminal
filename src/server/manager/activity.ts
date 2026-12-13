/**
 * What the wake-up needs to know before it types into the manager (project/factory-manager.md,
 * feature 3): whether its Claude is idle, and when the user last typed into it.
 *
 * Idle comes from its own hooks (launch.ts writes them): `SessionStart` (startup, resume,
 * clear) and `Stop` say idle, `UserPromptSubmit` busy, `SessionEnd` unknown (its Claude exited:
 * the terminal is a bare shell, so nothing handles the factory), posted to
 * `/api/agent/manager/activity`. Only idle or busy is a live Claude.
 * The notification state can't serve: it is cleared whenever the user opens the session.
 * A leaf module: no imports, so the websocket handler and the routes can both reach it.
 */

export type ManagerActivityState = 'idle' | 'busy' | 'unknown';

let activity: { state: ManagerActivityState; since: number } = { state: 'unknown', since: 0 };
/** Hook reports so far, a repeat of the same state included: the wake-up's "did my line submit". */
let reports = 0;
let listener: ((state: ManagerActivityState, previous: ManagerActivityState) => void) | null = null;
const keystrokes = new Map<string, number>();

/** The wake-up listens (wake.ts): an idle manager may have events waiting; unknown → idle is a Claude starting. */
export function onManagerActivity(fn: ((state: ManagerActivityState, previous: ManagerActivityState) => void) | null): void {
  listener = fn;
}

export function setManagerActivity(state: ManagerActivityState, now = Date.now()): void {
  if (activity.state === state) return;
  const previous = activity.state;
  activity = { state, since: now };
  listener?.(state, previous);
}

/** One of its hooks said so (the activity route): counted even when the state is unchanged. */
export function reportManagerActivity(state: ManagerActivityState, now = Date.now()): void {
  reports += 1;
  setManagerActivity(state, now);
}

export function managerActivity(): { state: ManagerActivityState; since: number } {
  return activity;
}

export function activityReports(): number {
  return reports;
}

/**
 * What a terminal answers on its own, never a person typing: focus in/out, and the replies to
 * the terminal's queries (device attributes, cursor position, status, window size).
 */
// eslint-disable-next-line no-control-regex -- ESC is what these replies start with
const NOT_TYPED = /^(?:\x1b\[[IO]|\x1b\[[?>]?[\d;]*[cnRt])+$/;

/** A browser sent input to a session (websocket handlers/sessions.ts handleTerminalData). */
export function noteKeystroke(sessionId: string, data: string, now = Date.now()): void {
  if (!data || NOT_TYPED.test(data)) return;
  keystrokes.set(sessionId, now);
}

export function lastKeystroke(sessionId: string): number | null {
  return keystrokes.get(sessionId) ?? null;
}

/** A session stopped or went away (wire.ts, on every live change): its entry goes, so the map stays as small as the live sessions. */
export function forgetKeystrokes(sessionId: string): void {
  keystrokes.delete(sessionId);
}

/** Tests only. */
export function resetManagerActivity(): void {
  activity = { state: 'unknown', since: 0 };
  reports = 0;
  keystrokes.clear();
  listener = null;
}
