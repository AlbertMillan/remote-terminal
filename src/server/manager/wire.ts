import { sessionManager } from '../sessions/manager.js';
import { injectCommand } from '../sessions/session-open.js';
import { getSession as getSessionFromDb } from '../db/queries.js';
import { broadcastSessionAdded, broadcastSessionRow, detachViewers, sessionToInfo } from '../websocket/connections.js';
import { factoryEvents } from '../factory/events.js';
import type { FactoryManagerInfo } from '../../shared/protocol.js';
import { managerRow, reviveManagerAtBoot, type ManagerLifecycleDeps } from './lifecycle.js';
import { managerSettings } from './settings.js';
import { setManagerInfoProvider } from './state.js';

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
    type: injectCommand,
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

/** What the sidebar and the factory header show of it. Null when there is no manager at all. */
export function currentManagerInfo(): FactoryManagerInfo | null {
  const row = managerRow();
  const settings = managerSettings();
  if (!row && !settings.enabled) return null;
  const running = !!row && sessionManager.isRunning(row.id);
  const state = !running || !settings.enabled ? 'off' : settings.paused ? 'paused' : 'watching';
  return { sessionId: row?.id ?? null, state, escalations: 0, workingOn: 0 };
}

/**
 * At boot, after configureSessionEnv() and the Build & restart revive: the feed learns of the
 * manager, its state follows its PTY, and it comes back when it is on.
 */
export async function installManager(instructionsSource: string): Promise<void> {
  setManagerInfoProvider(currentManagerInfo);
  sessionManager.onAnyLiveChange((id) => {
    if (managerRow()?.id === id) factoryEvents.emitChange();
  });
  await reviveManagerAtBoot(liveManagerDeps(instructionsSource));
}
