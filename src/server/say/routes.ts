import type { FastifyInstance, FastifyReply } from 'fastify';
import { AccountRefusedError, projectsDir } from '../accounts.js';
import { RunAbortedError, RunTimedOutError } from '../agent/claude-run.js';
import { getConfig } from '../config.js';
import { getSession } from '../db/queries.js';
import { projectCwdFor } from '../projects/worktree-owner.js';
import { tryGetTranscriptPath } from '../sessions/transcript.js';
import { createLogger } from '../utils/logger.js';
import { MAX_OPTIONS, MAX_OWN_WORDS, MAX_SENTENCE, type SaySuggestion } from '../../shared/say-it-right.js';
import { BadPictureError, drawnAt, drawPicture, readPicture, runDraw } from './draw.js';
import { readLastExchange, type Exchange } from './last-exchange.js';
import { BadAnswerError, cleanTerm, oneLine, parseSuggestion, runSuggest, suggestPrompt, type SayRun } from './suggest.js';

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
  draw(run: Omit<SayRun, 'signal'>): Promise<string>;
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
  draw: runDraw,
};

/** Settings → Sessions → "Draw missing pictures". */
const canDraw = (): boolean => getConfig().sayItRight?.drawPictures === true;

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
        const { word, options } = parseSuggestion(answer, sentence, { second: before.length > 0 || own !== '', offered: before });
        // Pictures already drawn show with the setting off too: it is about drawing new ones.
        const drawn = await Promise.all(options.map((o) => (o.id ? null : drawnAt(o.term))));
        return { word, options: options.map((o, i) => ({ ...o, drawn: drawn[i] })), canDraw: canDraw() } satisfies SaySuggestion;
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

  // Answers once the picture is there. It is drawn to the end when the panel closes meanwhile.
  app.post<{ Body?: { sessionId?: unknown; term?: unknown; means?: unknown; sentence?: unknown } }>('/api/say/draw', async (request, reply) => {
    if (!canDraw()) return reply.status(403).send({ error: 'Drawing pictures is off in Settings' });
    const { sessionId, term, means, sentence } = request.body ?? {};
    const clean = cleanTerm(term, means);
    if (!clean) return reply.status(400).send({ error: 'This is not a term to draw' });
    if (typeof sentence !== 'string' || sentence.length > MAX_SENTENCE) return reply.status(400).send({ error: 'sentence required' });
    const session = typeof sessionId === 'string' ? deps.session(sessionId) : null;
    if (typeof sessionId !== 'string' || !session) return reply.status(404).send({ error: 'Session not found' });
    const { account, projectCwd } = session;
    try {
      return { drawn: await drawPicture({ ...clean, sentence }, (prompt) => deps.draw({ prompt, account, projectCwd, sessionId })) };
    } catch (error) {
      if (error instanceof AccountRefusedError) return reply.status(error.status).send({ error: error.message });
      logger.warn({ sessionId, error: (error as Error).message }, 'say it right: no picture');
      const why =
        error instanceof RunTimedOutError ? 'it took too long'
        : error instanceof BadPictureError ? error.message
        : 'Claude could not be asked';
      return reply.status(502).send({ error: why });
    }
  });

  app.get<{ Params: { file: string } }>('/api/say/pictures/:file', async (request, reply) => {
    const picture = await readPicture(request.params.file);
    if (!picture) return reply.status(404).send({ error: 'No such picture' });
    return reply
      .header('Content-Type', 'image/svg+xml')
      // Opened directly it is a page of its own: no script, nothing loaded, no origin.
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(picture);
  });
}
