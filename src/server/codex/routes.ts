import type { FastifyInstance } from 'fastify';
import { AgentSessionError, authenticate } from '../agent/agent-common.js';
import { getSession, setCodexSessionId, setPromptReceived } from '../db/queries.js';
import { notificationService } from '../notifications/service.js';
import { markCodexDelivered } from '../messages/store.js';
import { agentKindOf, type AgentKindRow } from '../sessions/agent-kind.js';
import { sessionForToken } from '../sessions/session-env.js';
import { broadcastSessionRow } from '../websocket/connections.js';
import { codexInstalled } from './install.js';
import { codexLimits, type CodexLimitsReader } from './limits.js';
import { applyHookReport, parseHookReport } from './status.js';

export interface CodexRouteDeps {
  sessionForToken(token: string): string | null;
  getSession(id: string): (AgentKindRow & { codexSessionId?: string | null }) | null;
  setCodexSessionId(id: string, codexSessionId: string): void;
  notify(id: string, type: 'needs-input' | 'completed'): void;
  rowChanged(id: string): void;
  installed(): boolean;
  limits: Pick<CodexLimitsReader, 'current'>;
}

export const defaultCodexRouteDeps: CodexRouteDeps = {
  sessionForToken,
  getSession,
  setCodexSessionId,
  notify: (id, type) => notificationService.notify(id, type),
  rowChanged: (id) => broadcastSessionRow(id),
  installed: () => codexInstalled(),
  limits: codexLimits,
};

/** docs/codex-sessions.md */
export function registerCodexRoutes(app: FastifyInstance, deps: CodexRouteDeps = defaultCodexRouteDeps): void {
  // Whether New Session offers Codex. Starts nothing.
  app.get('/api/codex', async () => ({ installed: deps.installed() }));

  // The sidebar's Codex line: its own route, so it never mixes with the Claude readings.
  app.get('/api/codex/limits', async () => deps.limits.current());

  // scripts/codex-hook.mjs, from a Codex session's terminal: loopback and that session's
  // token (`authenticate`), so nothing else can set an id that is later typed into a shell.
  app.post('/api/agent/codex-hook', { bodyLimit: 4 * 1024 }, async (request, reply) => {
    let id: string;
    try {
      id = authenticate(request, deps);
    } catch (error) {
      if (error instanceof AgentSessionError) return reply.status(error.status).send({ error: error.message });
      throw error;
    }
    const report = parseHookReport(request.body);
    if (!report) return reply.status(400).send({ error: 'Not a Codex hook report' });
    const row = deps.getSession(id);
    // A `codex` the user (or an agent) ran inside a Claude session or a plain terminal: that
    // row stays what it is.
    if (!row || agentKindOf(row) !== 'codex') return { applied: false };
    const effect = applyHookReport(id, row.codexSessionId ?? null, report);
    if (effect.storeId) deps.setCodexSessionId(id, effect.storeId);
    if (report.event === 'UserPromptSubmit') {
      const now = new Date().toISOString();
      markCodexDelivered(id, report.messageIds, now);
      if (report.opening) setPromptReceived(id, now);
    }
    if (effect.notify) deps.notify(id, effect.notify);
    if (effect.storeId || effect.statusChanged) deps.rowChanged(id);
    return { applied: true };
  });
}
