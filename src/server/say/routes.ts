import type { FastifyInstance, FastifyReply } from 'fastify';
import { AccountRefusedError, projectsDir } from '../accounts.js';
import { RunAbortedError, RunTimedOutError } from '../agent/claude-run.js';
import { getSession } from '../db/queries.js';
import { projectCwdFor } from '../projects/worktree-owner.js';
import { tryGetTranscriptPath } from '../sessions/transcript.js';
import { createLogger } from '../utils/logger.js';
import { MAX_OPTIONS, MAX_OWN_WORDS, MAX_SENTENCE } from '../../shared/say-it-right.js';
import { readLastExchange, type Exchange } from './last-exchange.js';
import { BadAnswerError, oneLine, parseSuggestion, runSuggest, suggestPrompt, type SayRun } from './suggest.js';

const logger = createLogger('say-it-right');

/** The session a prompt is being typed in. */
export interface SaySession {
  cwd: string;
  /** The project its spend is counted under: a worktree's is the project it belongs to. */
  projectCwd: string;
  account: string;
  claudeSessionId: string | null;
}

export interface SayRouteDeps {
  session(id: string): SaySession | null;
  exchange(session: SaySession): Promise<Exchange | null>;
  suggest(run: SayRun): Promise<string>;
}

export const defaultSayRouteDeps: SayRouteDeps = {
  session(id) {
    const row = getSession(id);
    return row && { cwd: row.cwd, projectCwd: projectCwdFor(row.cwd) ?? row.cwd, account: row.account, claudeSessionId: row.claudeSessionId };
  },
  async exchange({ cwd, account, claudeSessionId }) {
    // Its own account's folder only: another login's copy of the conversation may be older.
    const path = claudeSessionId ? tryGetTranscriptPath(projectsDir(account), cwd, claudeSessionId) : null;
    return path ? readLastExchange(path) : null;
  },
  suggest: runSuggest,
};

/** Aborts `controller` when the client goes away before its answer: the panel was closed. */
export function abortOnHangUp(reply: FastifyReply, controller: AbortController): void {
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
}

/** Say It Right's routes (project/say-it-right.md). The access gate covers them like every `/api/*`. */
export function registerSayRoutes(app: FastifyInstance, deps: SayRouteDeps = defaultSayRouteDeps): void {
  /** The run in flight per session: a new request replaces it. */
  const running = new Map<string, AbortController>();

  app.post<{ Body?: { sessionId?: unknown; sentence?: unknown; offered?: unknown; notQuite?: unknown } }>(
    '/api/say/suggest',
    async (request, reply) => {
      const { sessionId, sentence, offered, notQuite } = request.body ?? {};
      if (typeof sentence !== 'string' || !sentence.trim()) return reply.status(400).send({ error: 'sentence required' });
      if (sentence.length > MAX_SENTENCE) return reply.status(400).send({ error: 'This prompt is too long to read' });
      const session = typeof sessionId === 'string' ? deps.session(sessionId) : null;
      if (typeof sessionId !== 'string' || !session) return reply.status(404).send({ error: 'Session not found' });
      const before = (Array.isArray(offered) ? offered : [])
        .filter((t): t is string => typeof t === 'string')
        .slice(0, MAX_OPTIONS)
        .map((t) => oneLine(t).slice(0, MAX_OWN_WORDS));
      const own = typeof notQuite === 'string' ? oneLine(notQuite).slice(0, MAX_OWN_WORDS) : '';

      running.get(sessionId)?.abort();
      const controller = new AbortController();
      running.set(sessionId, controller);
      abortOnHangUp(reply, controller);
      try {
        const answer = await deps.suggest({
          prompt: suggestPrompt({ sentence, exchange: await deps.exchange(session), offered: before, notQuite: own }),
          account: session.account,
          projectCwd: session.projectCwd,
          sessionId,
          signal: controller.signal,
        });
        return parseSuggestion(answer, sentence, { second: before.length > 0 || own !== '', offered: before });
      } catch (error) {
        if (error instanceof RunAbortedError) return reply.status(409).send({ error: 'Replaced by a newer request' });
        if (error instanceof AccountRefusedError) return reply.status(error.status).send({ error: error.message });
        // The sentence is the user's: never in the log.
        logger.warn({ sessionId, error: (error as Error).message }, 'say it right: no suggestion');
        const why =
          error instanceof RunTimedOutError ? 'Claude took too long to read it'
          : error instanceof BadAnswerError ? 'Claude’s answer made no sense'
          : 'Claude could not be asked';
        return reply.status(502).send({ error: why });
      } finally {
        if (running.get(sessionId) === controller) running.delete(sessionId);
      }
    }
  );
}
