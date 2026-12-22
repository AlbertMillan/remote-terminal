import { readPrompt, type Screen } from '../../client/prompt-box.js';
import { lastKeystroke } from '../manager/activity.js';
import { claudeIdleSince } from '../sessions/claude-registry.js';
import { holdFor, typeLine } from '../sessions/idle-typing.js';
import { createLogger } from '../utils/logger.js';
import { dropOldTexts, expireUnread, markAnnounced, sessionsToNotify } from './store.js';

/**
 * Telling a Claude session it has a message: one fixed line typed into its prompt, never the
 * message. Only when Claude's registry says it is idle, nobody typed there lately
 * (idle-typing.ts), and its screen shows an empty prompt box: a question, a menu, a shell or
 * the user's unfinished draft would take the line instead. Anything unclear means not now.
 *
 * Each message is announced once. A line that was typed and never submitted isn't repeated, or
 * it would loop; the next message's line lists every unread one.
 */

const logger = createLogger('session-messages');
const POLL_MS = 5_000;

export const NOTICE_LINE = 'A message from another session is waiting. Read it, and answer it if it needs an answer: node "$CLAUDE_REMOTE_CLI" messages';

export interface NoticeDeps {
  /** The Claude conversation in a running session's terminal, or null. */
  conversation(sessionId: string): string | null;
  idleSince(claudeSessionId: string): number | null;
  lastKeystroke(sessionId: string): number | null;
  screen(sessionId: string): Screen | null;
  write(sessionId: string, data: string): void;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
}

/** Why the line can't be typed now, in the sender's words, or null when it can. */
export function holdReason(deps: NoticeDeps, sessionId: string): string | null {
  const conversation = deps.conversation(sessionId);
  const idle = conversation === null ? null : deps.idleSince(conversation);
  if (idle === null) return 'it is working, or its status is unknown';
  if (holdFor(idle, deps.lastKeystroke(sessionId), deps.now()) > 0) return 'it just went idle, or someone is typing there';
  const screen = deps.screen(sessionId);
  const prompt = screen && readPrompt(screen);
  if (!prompt || prompt.ok || !prompt.empty) return 'its prompt holds a draft or an open question';
  return null;
}

export class MessageNotifier {
  private polling = false;

  constructor(private readonly deps: NoticeDeps) {}

  /** A message was stored, or the server started: try now, then keep trying while any waits. */
  poke(): void {
    if (this.polling) return;
    try {
      dropOldTexts(this.deps.now());
    } catch (error) {
      logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'session-messages: could not drop old texts');
    }
    this.tick();
  }

  private tick(): void {
    this.polling = false;
    let waiting: string[] = [];
    try {
      expireUnread(this.deps.now());
      waiting = sessionsToNotify();
      for (const id of waiting) if (holdReason(this.deps, id) === null) this.announce(id);
    } catch (error) {
      logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'session-messages: check failed');
    }
    if (waiting.length === 0) return;
    this.polling = true;
    this.deps.setTimer(() => this.tick(), POLL_MS);
  }

  private announce(id: string): void {
    const now = this.deps.now();
    // First: a write that throws must not type the line again and again.
    markAnnounced(id, new Date(now).toISOString());
    const typedAt = this.deps.lastKeystroke(id);
    typeLine(NOTICE_LINE, {
      write: (data) => this.deps.write(id, data),
      setTimer: (fn, ms) => this.deps.setTimer(fn, ms),
      stillOurs: () => this.deps.lastKeystroke(id) === typedAt,
    });
    logger.info({ id }, 'session-messages: typed the notice');
  }
}

/** The parts that don't need the session manager. */
export const noticeBase = {
  idleSince: claudeIdleSince,
  lastKeystroke,
  now: () => Date.now(),
  setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms).unref(),
};
