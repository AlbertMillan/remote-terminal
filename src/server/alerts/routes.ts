import { randomUUID } from 'crypto';
import type { FastifyInstance } from 'fastify';
import { getSession, setSessionAlerts } from '../db/queries.js';
import { createLogger } from '../utils/logger.js';
import { broadcastSessionRow } from '../websocket/connections.js';
import { alertsBlockedReason } from './eligible.js';
import { alertEvent } from './event.js';
import type { AlertService } from './service.js';
import { IDLE_SECONDS_RANGE, alertInstance, alertSettings, saveAlertSettings, validIdleSeconds, type AlertSettings } from './settings.js';
import { WAIT_TYPES } from './waits.js';

const logger = createLogger('alerts');

/** Settings → Alerts and each session's switch. No answer holds a token, key, secret or URL. */
export function registerAlertRoutes(app: FastifyInstance, { service }: { service: () => AlertService }): void {
  const view = () => ({
    settings: alertSettings(),
    idleSecondsRange: IDLE_SECONDS_RANGE,
    /** False on an isolated boot with no port of its own: switching on does nothing there. */
    available: alertInstance().port !== null,
    status: service().status(),
  });

  const save = (patch: Partial<AlertSettings>): string | null => {
    try {
      saveAlertSettings(patch);
      return null;
    } catch (error) {
      logger.error({ error: (error as Error).message }, 'Could not save the alert settings');
      return 'Could not save the alert settings; the server log has the reason.';
    }
  };

  app.get('/api/alerts', async () => view());

  app.put<{ Body?: Record<string, unknown> }>('/api/alerts', async (request, reply) => {
    const { enabled, kinds, idleSeconds, ...rest } = request.body ?? {};
    // Every key is checked before any is written: a refusal changes nothing.
    if (Object.keys(rest).length > 0) return reply.status(400).send({ error: `Unknown setting: ${Object.keys(rest)[0]}` });
    const patch: Partial<AlertSettings> = {};
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') return reply.status(400).send({ error: 'Alerts must be on or off' });
      patch.enabled = enabled;
    }
    if (kinds !== undefined) {
      const given = kinds !== null && typeof kinds === 'object' ? Object.entries(kinds) : [];
      if (given.length === 0 || given.some(([k, on]) => !WAIT_TYPES.some((t) => t === k) || typeof on !== 'boolean')) {
        return reply.status(400).send({ error: `Kinds are ${WAIT_TYPES.join(', ')}, each on or off` });
      }
      patch.kinds = { ...alertSettings().kinds, ...Object.fromEntries(given) };
    }
    if (idleSeconds !== undefined) {
      if (!validIdleSeconds(idleSeconds)) {
        const { min, max } = IDLE_SECONDS_RANGE;
        return reply.status(400).send({ error: `Idle seconds must be a whole number from ${min} to ${max}` });
      }
      patch.idleSeconds = idleSeconds;
    }
    if (Object.keys(patch).length === 0) return reply.status(400).send({ error: 'Nothing to change' });
    const failed = save(patch);
    if (failed) return reply.status(500).send({ error: failed });
    await service().apply();
    return view();
  });

  // Only a host ChatGPT was just refused for can be allowed: the user confirms one, never types one.
  app.post<{ Body?: { host?: unknown; allow?: unknown } }>('/api/alerts/hosts', async (request, reply) => {
    const { host, allow } = request.body ?? {};
    const { allowedHosts } = alertSettings();
    if (typeof host !== 'string' || typeof allow !== 'boolean') return reply.status(400).send({ error: 'host and allow required' });
    if (allow && !service().status().refusedHosts.includes(host)) {
      return reply.status(409).send({ error: 'That host has not asked for alerts since the server started' });
    }
    const others = allowedHosts.filter((h) => h !== host);
    const failed = save({ allowedHosts: allow ? [...others, host] : others });
    if (failed) return reply.status(500).send({ error: failed });
    if (allow) service().forgetRefusedHost(host);
    return view();
  });

  app.post('/api/alerts/test', async (_request, reply) => {
    const sent = await service().sendTest();
    if (!sent) return reply.status(409).send({ error: 'Alerts are off' });
    return { ...view(), sent };
  });

  /** What one session would send, built by the code that sends it. The wait itself is an example. */
  const sessionView = (session: NonNullable<ReturnType<typeof getSession>>) => ({
    on: session.alerts === true,
    blocked: alertsBlockedReason(session),
    enabled: alertSettings().enabled,
    payload: alertEvent({ sessionId: session.id, type: 'question', since: Date.now(), requestId: randomUUID() }, session.name).data,
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id/alerts', async (request, reply) => {
    const session = getSession(request.params.id);
    return session ? sessionView(session) : reply.status(404).send({ error: 'Session not found' });
  });

  app.put<{ Params: { id: string }; Body?: { on?: unknown } }>('/api/sessions/:id/alerts', async (request, reply) => {
    const session = getSession(request.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const on = request.body?.on;
    if (typeof on !== 'boolean') return reply.status(400).send({ error: 'on must be true or false' });
    const blocked = alertsBlockedReason(session);
    if (on && blocked) return reply.status(409).send({ error: blocked });
    setSessionAlerts(session.id, on);
    if (on && !session.alerts) service().watch(session.id);
    broadcastSessionRow(session.id);
    return sessionView({ ...session, alerts: on });
  });
}
