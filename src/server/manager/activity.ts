/**
 * What the wake-up needs to know before it types into the manager (project/factory-manager.md,
 * feature 3): whether its Claude is idle, and when the user last typed into it.
 *
 * Idle comes from its own hooks (launch.ts writes them): `SessionStart` (startup, resume,
 * clear) and `Stop` say idle, `UserPromptSubmit` busy, posted to `/api/agent/manager/activity`.
 * The notification state can't serve: it is cleared whenever the user opens the session.
 * A leaf module: no imports, so the websocket handler and the routes can both reach it.
 */

export type ManagerActivityState = 'idle' | 'busy' | 'unknown';

let activity: { state: ManagerActivityState; since: number } = { state: 'unknown', since: 0 };
let listener: (() => void) | null = null;
const keystrokes = new Map<string, number>();

/** The wake-up listens (wake.ts): an idle manager may have events waiting. */
export function onManagerActivity(fn: (() => void) | null): void {
  listener = fn;
}

export function setManagerActivity(state: ManagerActivityState, now = Date.now()): void {
  if (activity.state === state) return;
  activity = { state, since: now };
  listener?.();
}

export function managerActivity(): { state: ManagerActivityState; since: number } {
  return activity;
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

/** Tests only. */
export function resetManagerActivity(): void {
  activity = { state: 'unknown', since: 0 };
  keystrokes.clear();
  listener = null;
}
