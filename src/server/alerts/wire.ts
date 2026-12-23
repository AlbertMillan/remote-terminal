import { join } from 'path';
import { getConfig } from '../config.js';
import { lastKeystroke } from '../manager/activity.js';
import { claudeReadings } from '../sessions/claude-registry.js';
import { sessionManager } from '../sessions/manager.js';
import { alertsBlockedReason } from './eligible.js';
import { AlertService, authorizationFile, type AlertSession } from './service.js';
import { alertInstance, alertSettings } from './settings.js';
import { Tunnel } from './tunnel.js';

/** The alerts of the running server (docs/alerts.md): service.ts over the real sessions. */

type SessionRow = ReturnType<typeof sessionManager.getSessionList>[number];

/** The ones to watch: live, opted in, and opened by the user. */
export function watchedSessions(rows: SessionRow[]): AlertSession[] {
  return rows
    .filter((s) => s.alerts && s.attachable && s.status !== 'terminated' && alertsBlockedReason(s) === null)
    .map((s) => ({ id: s.id, name: s.name, claudeSessionId: s.claudeSessionId }));
}

let service: AlertService | null = null;

/** Made on first use, once the config is loaded. */
export function alertService(): AlertService {
  if (service) return service;
  const config = getConfig();
  const dir = join(config.persistence.dataDir, 'alerts');
  const { port, tunnel, testTarget } = alertInstance();
  service = new AlertService({
    dir,
    settings: () => alertSettings(),
    sessions: () => watchedSessions(sessionManager.getSessionList()),
    readings: claudeReadings,
    lastKeystroke,
    port,
    callback: { testTarget },
    tunnel: tunnel
      ? new Tunnel({ dir, authorizationFile: authorizationFile(dir), forbiddenPort: config.server.port })
      : undefined,
  });
  return service;
}

/** At boot, after leaveEfficiencyMode() (index.ts). Never throws: a failure shows in Settings. */
export function startAlerts(): void {
  void alertService().apply();
}

export async function stopAlerts(): Promise<void> {
  await service?.stop();
}
