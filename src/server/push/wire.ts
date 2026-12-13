import type { FastifyInstance } from 'fastify';
import { createLogger } from '../utils/logger.js';
import { notificationService } from '../notifications/service.js';
import { factoryEvents } from '../factory/events.js';
import { buildFactorySummary } from '../factory/board.js';
import type { FactoryUnitSummary } from '../../shared/protocol.js';
import type { LandNotificationPayload } from '../websocket/protocol.js';
import {
  initPush,
  factoryWaitMessage,
  escalationMessage,
  landMessage,
  listDevices,
  pushEnabled,
  pushToDevices,
  registerDevice,
  sessionMessage,
  unregisterDevice,
} from './push.js';

/**
 * What the server pushes to the Android app, and when (docs/android-app.md): a session
 * that needs input or finished, a factory unit newly waiting for you, and a Land's result. Each
 * goes to every registered device not in the foreground.
 */

const logger = createLogger('push');

export interface PushDeps {
  /** A device live on the WebSocket in the foreground already shows the event. */
  isForeground: (deviceId: string) => boolean;
  session: (id: string) => { id: string; name: string; claudeName?: string | null } | undefined;
  /**
   * The factory manager (project/factory-manager.md, feature 5). `handling`: on, running and
   * not paused, when it handles what stops and the factory's own waits push nothing; its
   * escalations push instead. `isManager`: its own `completed` would push after every event.
   */
  manager?: { handling(): boolean; isManager(sessionId: string): boolean };
}

let deps: PushDeps | null = null;
let waitingKeys = new Set<string>();

/** A waiting unit's identity for "is this a new wait": the same unit waiting again later, at another step or for another reason, counts. */
function waitKey(unit: FactoryUnitSummary): string {
  return `${unit.key}:${unit.step}:${unit.reason}`;
}

/** Units that wait for you now and did not at the last look; returns the new set too. */
export function newlyWaiting(
  previous: Set<string>,
  units: FactoryUnitSummary[]
): { keys: Set<string>; waiting: FactoryUnitSummary[] } {
  const keys = new Set<string>();
  const waiting: FactoryUnitSummary[] = [];
  for (const unit of units) {
    if (!unit.needsYou) continue;
    // A bug report waits in triage because the user just filed it: no news to them.
    if (unit.triage && unit.filed?.source === 'bug') continue;
    const key = waitKey(unit);
    keys.add(key);
    if (!previous.has(key)) waiting.push(unit);
  }
  return { keys, waiting };
}

/**
 * The factory's own waits to push: none while the manager handles what stops (it pushes its
 * escalations instead), all of them when it is off or paused, as before it existed.
 */
export function waitsToPush(waiting: FactoryUnitSummary[], manager: PushDeps['manager']): FactoryUnitSummary[] {
  return manager?.handling() ? [] : waiting;
}

/** A session's push, but never the manager's own `completed`: it would fire after every event it handles. */
export function sessionPushAllowed(type: 'needs-input' | 'completed', sessionId: string, manager: PushDeps['manager']): boolean {
  return !(type === 'completed' && manager?.isManager(sessionId));
}

function send(message: Parameters<typeof pushToDevices>[0]): void {
  const current = deps;
  if (!current || !pushEnabled()) return;
  void pushToDevices(message, current.isForeground).catch((error) =>
    logger.warn({ error: (error as Error).message }, 'push: send failed')
  );
}

export function startPush(pushDeps: PushDeps): void {
  deps = pushDeps;
  initPush();

  notificationService.onNotification((n) => {
    if (!sessionPushAllowed(n.type, n.sessionId, deps?.manager)) return;
    const session = deps?.session(n.sessionId);
    if (session) send(sessionMessage(session, n.type));
  });

  // Seed with what waits already, so a restart does not re-announce old waits.
  try {
    waitingKeys = newlyWaiting(new Set(), buildFactorySummary().units).keys;
  } catch {
    waitingKeys = new Set();
  }
  let queued = false;
  factoryEvents.onChange(() => {
    // Every heartbeat writes: build nothing when push is off.
    if (!pushEnabled()) return;
    // A transition writes several rows; look once they have settled (as the WS feed does).
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      try {
        const { keys, waiting } = newlyWaiting(waitingKeys, buildFactorySummary().units);
        waitingKeys = keys;
        // Still recorded as seen: turning the manager off does not announce old waits.
        for (const unit of waitsToPush(waiting, deps?.manager)) send(factoryWaitMessage(unit));
      } catch (error) {
        logger.warn({ error: (error as Error).message }, 'push: factory check failed');
      }
    });
  });
}

/** The manager asks you about a unit: pushed whatever the factory's waits do. */
export function pushEscalation(escalation: { projectCwd: string; unitId: string | null; featureIds: string[]; reason: string | null; note: string | null }): void {
  try {
    if (!pushEnabled()) return;
    const unit = buildFactorySummary().units.find((u) => u.projectCwd === escalation.projectCwd && u.unitId === escalation.unitId);
    send(
      escalationMessage({
        key: unit?.key ?? `${escalation.projectCwd}|${escalation.unitId}`,
        projectCwd: escalation.projectCwd,
        projectName: unit?.projectName ?? escalation.projectCwd,
        title: unit?.title ?? escalation.featureIds[0] ?? escalation.unitId ?? 'factory work',
        question: escalation.reason ?? '',
        suggestion: escalation.note,
      })
    );
  } catch (error) {
    logger.warn({ error: (error as Error).message }, 'push: escalation failed');
  }
}

export function pushLandResult(payload: LandNotificationPayload): void {
  send(landMessage(payload));
}

const MAX_TOKEN = 4096;

/**
 * The app registers its FCM token here. Unauthenticated like the rest of /api on the
 * tailnet; the device id is the app's own random install id.
 */
export function registerPushRoutes(app: FastifyInstance): void {
  app.get('/api/push', async () => ({ enabled: pushEnabled(), devices: listDevices().map((d) => ({ name: d.name, updatedAt: d.updatedAt })) }));

  app.post<{ Body?: { deviceId?: unknown; token?: unknown; name?: unknown } }>('/api/push/devices', async (request, reply) => {
    const { deviceId, token, name } = request.body ?? {};
    if (typeof deviceId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(deviceId)) {
      return reply.status(400).send({ error: 'deviceId must be the app install id' });
    }
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN) {
      return reply.status(400).send({ error: 'token must be an FCM registration token' });
    }
    registerDevice(deviceId, token, typeof name === 'string' ? name.slice(0, 100) : null);
    return { enabled: pushEnabled() };
  });

  app.delete<{ Body?: { deviceId?: unknown } }>('/api/push/devices', async (request, reply) => {
    const { deviceId } = request.body ?? {};
    if (typeof deviceId !== 'string') return reply.status(400).send({ error: 'deviceId required' });
    unregisterDevice(deviceId);
    return { ok: true };
  });
}
