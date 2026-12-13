import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createLogger } from '../utils/logger.js';
import { accountNames, AccountRefusedError } from '../accounts.js';
import { isAllowedWebSocketOrigin } from '../websocket/origin.js';
import { extractIpFromRequest, verifyTailscaleConnection } from '../auth/tailscale.js';
import { factoryEvents } from '../factory/events.js';
import { managerRow, setManagerAccount, startManager, stopManager, type ManagerLifecycleDeps } from './lifecycle.js';
import { checkManagerPatch, INTERVENTIONS_RANGE, managerSettings, saveManagerSettings, type ManagerSettings } from './settings.js';
import { managerInfo, pokeManager } from './state.js';
import { managerSpendOn, type ManagerSpend } from './spend.js';
import { getDecision, listDecisions, recordDecision, PAST, type Decision, type DecisionActor, type DecisionKind } from './decisions.js';
import { MAX_QUESTION } from './limits.js';
import { projectName } from './caller.js';
import type { FactoryManagerInfo } from '../../shared/protocol.js';

const logger = createLogger('manager');

/**
 * Settings → Factory → Manager over HTTP (project/factory-manager.md): read the settings, change
 * them, turn the manager on or off. The user's routes, behind the access gate and, for writes,
 * the same origin and identity checks as Settings → Factory (review-settings.ts). No agent
 * route writes any of this: settings are always the user's.
 */

export interface ManagerView {
  settings: ManagerSettings;
  /** Its session, when one exists. */
  session: { id: string; running: boolean; account: string } | null;
  info: FactoryManagerInfo | null;
  /** Today's spend on the runs that followed its actions (spend.ts): recorded, never capped. */
  spendToday: ManagerSpend;
  accounts: string[];
  interventionsRange: { min: number; max: number };
}

export interface ManagerRouteDeps {
  lifecycle(): ManagerLifecycleDeps;
  verify?: (ip: string) => Promise<unknown>;
}

export interface DecisionView extends Decision {
  project: string;
  /** "released", "asked you", …: the drawer's and the log's verb. */
  past: string;
}

function decisionView(d: Decision): DecisionView {
  return { ...d, project: projectName({ cwd: d.projectCwd }), past: PAST[d.action] ?? d.action };
}

function view(deps: ManagerLifecycleDeps): ManagerView {
  const row = managerRow();
  return {
    settings: managerSettings(),
    session: row ? { id: row.id, running: deps.isRunning(row.id), account: row.account } : null,
    info: managerInfo(),
    spendToday: managerSpendOn(),
    accounts: accountNames(),
    interventionsRange: { ...INTERVENTIONS_RANGE },
  };
}

export function registerManagerRoutes(app: FastifyInstance, deps: ManagerRouteDeps): void {
  const verify = deps.verify ?? verifyTailscaleConnection;

  /** Writes change config.json or start a session: the Settings routes' checks. */
  async function refused(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (!isAllowedWebSocketOrigin(request.headers.origin, request.headers.host)) {
      logger.warn({ origin: request.headers.origin }, 'manager settings write rejected: cross-origin');
      await reply.status(403).send({ error: 'Cross-origin request refused' });
      return true;
    }
    if (!(await verify(extractIpFromRequest(request)))) {
      await reply.status(403).send({ error: 'Not authorized' });
      return true;
    }
    return false;
  }

  function failed(reply: FastifyReply, error: unknown): unknown {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof AccountRefusedError) return reply.status(409).send({ error: message, refusal: error.refusal });
    logger.warn({ error: message }, 'manager: request refused');
    return reply.status(409).send({ error: message });
  }

  app.get('/api/factory/manager', async () => view(deps.lifecycle()));

  // The decision log (overlay, from the Manager chip) and an item's drawer: newest first.
  // `actor` defaults to the manager; `kind` decided or asked; `cwd` and `unit` for one unit.
  app.get<{ Querystring: { actor?: string; kind?: string; cwd?: string; unit?: string; limit?: string } }>('/api/factory/decisions', async (request, reply) => {
    const q = request.query;
    const actor = (q.actor ?? 'manager') as DecisionActor | 'all';
    if (!['manager', 'user', 'session', 'all'].includes(actor)) return reply.status(400).send({ error: 'actor must be manager, user, session or all' });
    if (q.kind !== undefined && q.kind !== 'decided' && q.kind !== 'asked') return reply.status(400).send({ error: 'kind must be decided or asked' });
    if ((q.cwd === undefined) !== (q.unit === undefined)) return reply.status(400).send({ error: 'cwd and unit go together' });
    const limit = q.limit === undefined ? 200 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1) return reply.status(400).send({ error: 'limit must be a whole number' });
    const decisions = listDecisions({
      ...(actor === 'all' ? {} : { actor }),
      ...(q.kind ? { kind: q.kind as DecisionKind } : {}),
      ...(q.cwd !== undefined ? { projectCwd: q.cwd, unitId: q.unit } : {}),
      limit,
    });
    return { decisions: decisions.map(decisionView) };
  });

  app.put<{ Body?: unknown }>('/api/factory/manager', async (request, reply) => {
    if (await refused(request, reply)) return reply;
    const checked = checkManagerPatch(request.body ?? {});
    if ('error' in checked) return reply.status(400).send({ error: checked.error });
    const lifecycle = deps.lifecycle();
    try {
      const { account, ...rest } = checked.patch;
      if (account !== undefined) await setManagerAccount(lifecycle, account);
      if (Object.keys(rest).length > 0) saveManagerSettings(rest);
    } catch (error) {
      return failed(reply, error);
    }
    factoryEvents.emitChange();
    pokeManager();
    return view(lifecycle);
  });

  // Pause (the chip's and Settings' switch): events keep queueing, its actions are refused
  // (caller.ts actionReason), no wake-up lines. The user can still talk to it.
  app.post<{ Body?: unknown }>('/api/factory/manager/pause', async (request, reply) => {
    if (await refused(request, reply)) return reply;
    const body = request.body as { paused?: unknown } | undefined;
    if (typeof body?.paused !== 'boolean') return reply.status(400).send({ error: 'Send { paused: true } or { paused: false }' });
    saveManagerSettings({ paused: body.paused });
    factoryEvents.emitChange();
    // Resumed: what queued meanwhile wakes it.
    pokeManager();
    return view(deps.lifecycle());
  });

  // The user answers an escalation (the board, the phone): a decision of theirs on the unit,
  // which closes it and sends the manager an `answered` event (decisions.ts).
  app.post<{ Body?: unknown }>('/api/factory/manager/answer', async (request, reply) => {
    if (await refused(request, reply)) return reply;
    const body = request.body as { id?: unknown; answer?: unknown } | undefined;
    if (!Number.isInteger(body?.id)) return reply.status(400).send({ error: 'id must be the escalation id' });
    if (typeof body?.answer !== 'string' || !body.answer.trim() || body.answer.length > MAX_QUESTION) {
      return reply.status(400).send({ error: `answer must be text of at most ${MAX_QUESTION} characters` });
    }
    const asked = getDecision(body.id as number);
    if (!asked || asked.kind !== 'asked') return reply.status(404).send({ error: 'No such escalation' });
    if (asked.answeredAt) return reply.status(409).send({ error: `Already answered: ${asked.answer ?? ''}` });
    recordDecision({ projectCwd: asked.projectCwd, unitId: asked.unitId, featureIds: asked.featureIds, action: 'reply', note: body.answer, by: 'board' });
    factoryEvents.emitChange();
    return { ok: true, decision: decisionView(getDecision(asked.id) as Decision) };
  });

  // On: revive in place, or create it. Off: parked, to come back as it was.
  app.post<{ Body?: unknown }>('/api/factory/manager/power', async (request, reply) => {
    if (await refused(request, reply)) return reply;
    const body = request.body as { on?: unknown } | undefined;
    if (typeof body?.on !== 'boolean') return reply.status(400).send({ error: 'Send { on: true } or { on: false }' });
    const lifecycle = deps.lifecycle();
    try {
      if (body.on) await startManager(lifecycle);
      else await stopManager(lifecycle);
    } catch (error) {
      return failed(reply, error);
    }
    factoryEvents.emitChange();
    pokeManager();
    return view(lifecycle);
  });
}
