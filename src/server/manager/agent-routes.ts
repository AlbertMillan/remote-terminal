import type { FastifyInstance, FastifyReply } from 'fastify';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';
import { replyWithError, type StatusError } from '../utils/http-errors.js';
import { AgentSessionError, authenticate, projectForCwd } from '../agent/agent-common.js';
import { sessionForToken } from '../sessions/session-env.js';
import { getSession as getSessionFromDb } from '../db/queries.js';
import type { SessionMetadata } from '../sessions/types.js';
import type { RegistryProject } from '../projects/registry.js';
import { unitStop, unitActions } from '../factory/unit-actions.js';
import { getItem } from '../factory/store.js';
import { callerProject, isManager, knownProjects, projectName } from './caller.js';
import { listManagerEvents, markManagerEventsHandled, type ManagerEvent } from './events.js';
import { reportManagerActivity } from './activity.js';
import { managerSettings } from './settings.js';
import { escalate } from './limits.js';
import { dayBefore, managerSpendDays, MAX_SPEND_DAYS, parseDay } from './spend.js';
import type { Decision } from './decisions.js';
import { ClaimError, resolveTarget } from '../factory/takeover.js';
import { pushEscalation } from '../push/wire.js';

const logger = createLogger('manager');

/**
 * The manager's own agent routes (project/factory-manager.md, feature 3):
 * - GET  /api/agent/factory/events: unhandled events, with what each needs now. The manager
 *   sees every project's; any other session its own project's (read only).
 * - POST /api/agent/factory/events/handled `{ ids }`: marks them; the manager only.
 * - POST /api/agent/manager/activity `{ state }`: its hooks say idle or busy; the manager only.
 * - GET  /api/agent/factory/spend?from&to: the manager's spend per local day (default the last
 *   7); read only, open to every session as `factory status` is, so any agent asked "what did
 *   the manager spend last week?" can answer.
 * - POST /api/agent/factory/escalate `{ target, question, suggest?, project }`: one question to
 *   the user (feature 5); the manager only, never capped, allowed while paused (it is talking,
 *   not acting).
 */

export interface ManagerAgentDeps {
  sessionForToken(token: string): string | null;
  getSession(id: string): SessionMetadata | null;
  projectForCwd(cwd: string): RegistryProject | null;
  knownProjects(): RegistryProject[];
  /** The escalation's push (push/wire.ts); never throws. */
  pushEscalation(escalation: Decision): void;
}

export const defaultManagerAgentDeps: ManagerAgentDeps = {
  sessionForToken,
  getSession: getSessionFromDb,
  projectForCwd,
  knownProjects,
  pushEscalation,
};

export interface EventView {
  id: number;
  project: string;
  projectCwd: string;
  unit: string | null;
  featureIds: string[];
  kind: ManagerEvent['kind'];
  detail: string | null;
  at: string;
  /** What it needs now: the commands its unit takes, or that someone already acted. */
  needs: string;
}

const TRIAGE_NEEDS = 'triage: factory accept, backlog, dismiss or merge (or resolve when it is already done)';

/** What an event needs now, read from the factory as it stands, never from the event. */
export function eventNeeds(event: ManagerEvent): string {
  const featureId = event.featureIds[0];
  if (event.kind === 'merged') return 'nothing: note it (a merged item may unblock others)';
  if (event.kind === 'answered') return 'the user answered your escalation: act on their answer';
  if (!featureId) return 'look at factory status for the project';
  try {
    if (event.kind === 'triage') {
      const item = getItem(event.projectCwd, featureId);
      return item?.status === 'triage' ? TRIAGE_NEEDS : `nothing now: it is ${item?.status ?? 'gone'} (someone settled it)`;
    }
    const stop = unitStop(event.projectCwd, featureId);
    if (!stop || !stop.parked) return `nothing now: it is no longer parked (someone acted)`;
    if (stop.holder) return 'nothing: a terminal session holds it';
    const actions = unitActions(stop);
    return actions.length > 0 ? `one of: ${actions.join(', ')} (factory status ${featureId} for the detail)` : 'escalate: no command applies to it';
  } catch {
    return 'look at factory status for the project';
  }
}

function isKnownError(error: unknown): error is StatusError {
  return error instanceof AgentSessionError || error instanceof ClaimError;
}

function sendError(reply: FastifyReply, error: unknown): unknown {
  return replyWithError(reply, error, { known: isKnownError, logger, message: 'manager agent route failed' });
}

export function registerManagerAgentRoutes(app: FastifyInstance, deps: ManagerAgentDeps = defaultManagerAgentDeps): void {
  const caller = (request: Parameters<typeof authenticate>[0]) => {
    const id = authenticate(request, deps);
    const session = deps.getSession(id);
    if (!session) throw new AgentSessionError(401, 'The calling session is gone');
    return session;
  };

  app.get<{ Querystring: { cwd?: string; project?: string } }>('/api/agent/factory/events', async (request, reply) => {
    try {
      const session = caller(request);
      const manager = isManager(session);
      // The manager: every project's, or the one it names. Any other session: its own only.
      const scoped = !manager || request.query.project || request.query.cwd ? callerProject(session, request.query, deps) : null;
      const names = new Map(deps.knownProjects().map((p) => [pathKey(p.cwd), projectName(p)]));
      const events = listManagerEvents(scoped ? { projectCwd: scoped.cwd } : {}).map(
        (e): EventView => ({
          id: e.id,
          project: names.get(pathKey(e.projectCwd)) ?? projectName({ cwd: e.projectCwd }),
          projectCwd: e.projectCwd,
          unit: e.unitId,
          featureIds: e.featureIds,
          kind: e.kind,
          detail: e.detail,
          at: e.createdAt,
          needs: eventNeeds(e),
        })
      );
      const s = managerSettings();
      return {
        // What it may decide itself; the rest it escalates (its CLAUDE.md reads these).
        settings: { mockups: s.mockups, questions: s.questions, interventionsPerItem: s.interventionsPerItem, paused: s.paused },
        events,
      };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Body?: unknown }>('/api/agent/factory/events/handled', async (request, reply) => {
    try {
      const session = caller(request);
      if (!isManager(session)) throw new AgentSessionError(403, 'Only the factory manager marks events handled');
      const raw = (request.body as { ids?: unknown } | null)?.ids;
      if (!Array.isArray(raw) || raw.length === 0 || !raw.every((x) => Number.isInteger(x) && (x as number) > 0)) {
        throw new AgentSessionError(400, 'ids must be a list of event ids');
      }
      const result = markManagerEventsHandled([...new Set(raw as number[])]);
      if ('error' in result) throw new AgentSessionError(409, result.error);
      return result;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Querystring: { from?: string; to?: string } }>('/api/agent/factory/spend', async (request, reply) => {
    try {
      caller(request);
      const now = Date.now();
      const to = request.query.to ?? dayBefore(now, 0);
      const toDay = parseDay(to);
      if (!toDay) throw new AgentSessionError(400, 'to must be a day, YYYY-MM-DD');
      const from = request.query.from ?? dayBefore(toDay.start, 6);
      const fromDay = parseDay(from);
      if (!fromDay) throw new AgentSessionError(400, 'from must be a day, YYYY-MM-DD');
      if (fromDay.start > toDay.start) throw new AgentSessionError(400, 'from must not be after to');
      const days = managerSpendDays(from, to, now);
      if (days.length > MAX_SPEND_DAYS) throw new AgentSessionError(400, `At most ${MAX_SPEND_DAYS} days at once`);
      return {
        from,
        to,
        days,
        about: 'The agent runs that followed each factory manager action on a unit, until the unit next stopped, from the usage ledger; costs are estimates at API list price. Recorded only: there is no cap.',
      };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Body?: unknown }>('/api/agent/factory/escalate', async (request, reply) => {
    try {
      const session = caller(request);
      const body = (request.body ?? {}) as { target?: unknown; question?: unknown; suggest?: unknown; project?: unknown; cwd?: unknown };
      if (!isManager(session)) throw new AgentSessionError(403, 'Only the factory manager escalates; a session asks its user in its own terminal');
      const project = callerProject(session, body, deps);
      if (typeof body.target !== 'string' || !body.target.trim()) throw new AgentSessionError(400, 'Name the feature id or track to ask about');
      const featureId = resolveTarget(project, body.target.trim());
      const decision = escalate(session, project.cwd, featureId, body);
      deps.pushEscalation(decision);
      return { ok: true, id: decision.id, unit: decision.unitId, featureIds: decision.featureIds };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Body?: unknown }>('/api/agent/manager/activity', async (request, reply) => {
    try {
      const session = caller(request);
      if (!isManager(session)) throw new AgentSessionError(403, 'Only the factory manager reports its activity');
      const state = (request.body as { state?: unknown } | null)?.state;
      if (state !== 'idle' && state !== 'busy' && state !== 'ended') throw new AgentSessionError(400, 'state must be idle, busy or ended');
      reportManagerActivity(state === 'ended' ? 'unknown' : state);
      return { ok: true };
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
