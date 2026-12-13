import { sessionManager } from '../sessions/manager.js';
import { injectCommand } from '../sessions/session-open.js';
import { getSession as getSessionFromDb } from '../db/queries.js';
import { broadcastSessionAdded, broadcastSessionRow, detachViewers, sessionToInfo } from '../websocket/connections.js';
import { factoryEvents } from '../factory/events.js';
import type { FactoryManagerInfo } from '../../shared/protocol.js';
import { managerRow, reviveManagerAtBoot, type ManagerLifecycleDeps } from './lifecycle.js';
import { managerSettings } from './settings.js';
import { setManagerInfoProvider, setManagerPoke } from './state.js';
import { listManagerEvents, onManagerEvent } from './events.js';
import { onDecision, openEscalations } from './decisions.js';
import { forgetKeystrokes, managerActivity, onManagerActivity, setManagerActivity } from './activity.js';
import { ManagerWaker, awakeId } from './wake.js';
import { managerWorkingOn } from './spend.js';

/**
 * The manager wired to the live session manager and the browsers (app.ts). Kept out of
 * lifecycle.ts so its tests drive the lifecycle with fakes.
 */

export function liveManagerDeps(instructionsSource: string): ManagerLifecycleDeps {
  return {
    instructionsSource,
    createSession: (options) => sessionManager.createSession(options),
    reviveSession: (id) => sessionManager.reviveSession({ id }),
    isRunning: (id) => sessionManager.isRunning(id),
    async stopSession(id) {
      try {
        await sessionManager.stopSession(id, { beforeKill: (sid) => detachViewers([sid]) });
      } finally {
        broadcastSessionRow(id);
      }
    },
    type(session, line) {
      // A fresh launch (no PTY revive to see): what is waiting wakes it once it goes idle.
      waker.relaunched();
      injectCommand(session, line);
    },
    announce(id, added) {
      if (!added) {
        broadcastSessionRow(id);
        return;
      }
      const row = getSessionFromDb(id);
      if (row) broadcastSessionAdded(sessionToInfo({ ...row, attachable: true }));
    },
    changeAccount: (id, account) => sessionManager.changeSessionAccount(id, account, { beforeKill: (sid) => detachViewers([sid]) }),
  };
}

/** The manager's id while it is on, running and not paused (wake.ts awakeId). */
function awakeManager(): string | null {
  return awakeId(managerRow(), managerSettings(), (id) => sessionManager.isRunning(id), managerActivity().state);
}

const waker = new ManagerWaker({
  awakeManager,
  unhandled: () => listManagerEvents(),
  write: (id, data) => sessionManager.writeToSession(id, data),
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
});

/** What the sidebar and the factory header show of it. Null when there is no manager at all. */
export function currentManagerInfo(): FactoryManagerInfo | null {
  const row = managerRow();
  const settings = managerSettings();
  if (!row && !settings.enabled) return null;
  const running = !!row && sessionManager.isRunning(row.id);
  // Its Claude exited (or has not started): off, whatever the PTY, since nothing handles the factory.
  const activity = managerActivity().state;
  const state = !running || !settings.enabled || activity === 'unknown' ? 'off' : settings.paused ? 'paused' : activity === 'busy' ? 'acting' : 'watching';
  return { sessionId: row?.id ?? null, state, escalations: openEscalationUnits(), workingOn: managerWorkingOn() };
}

/** Units with an open escalation: the sidebar's and the chip's badge. */
function openEscalationUnits(): number {
  try {
    return new Set(openEscalations().map((d) => `${d.projectCwd}|${d.unitId}`)).size;
  } catch {
    return 0;
  }
}

/** For push/wire.ts: the manager handles what stops (on, running, not paused). */
export const managerHandling = (): boolean => awakeManager() !== null;
export const isManagerSessionId = (id: string): boolean => managerRow()?.id === id;

/**
 * At boot, after configureSessionEnv() and the Build & restart revive: the feed learns of the
 * manager, its state follows its PTY, and it comes back when it is on.
 */
export async function installManager(instructionsSource: string): Promise<void> {
  setManagerInfoProvider(currentManagerInfo);
  setManagerPoke(() => waker.poke());
  onManagerEvent(() => waker.poke());
  // Escalations and the user's answers change the board's needs-you and the badge.
  onDecision(() => factoryEvents.emitChange());
  onManagerActivity((state, previous) => {
    waker.activityChanged(state, previous);
    factoryEvents.emitChange();
  });
  sessionManager.onAnyLiveChange((id) => {
    if (!sessionManager.isRunning(id)) forgetKeystrokes(id);
    if (managerRow()?.id !== id) return;
    // Parked or exited: its Claude says nothing more until its next SessionStart.
    if (!sessionManager.isRunning(id)) setManagerActivity('unknown');
    // (Re)launched: what queued meanwhile wakes it once, when it first goes idle.
    else if (managerActivity().state === 'unknown') waker.relaunched();
    factoryEvents.emitChange();
  });
  await reviveManagerAtBoot(liveManagerDeps(instructionsSource));
}
