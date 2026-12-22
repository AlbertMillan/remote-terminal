import { getDatabase } from '../db/schema.js';
import type { AgentKind } from '../sessions/agent-kind.js';

/**
 * Messages between a Codex session and any other (docs/codex-sessions.md, "Messages").
 *
 * - `waiting`: for a Claude session; the text is here until its agent reads it.
 * - `queued`: handed to `codex queue`; Codex has the text, this row doesn't. Also one that command
 *   never answered for, which Codex may or may not have.
 * - `delivered`: the agent read it, or Codex's hook named it in the prompt it started on.
 * - `expired`: nobody read it within UNREAD_MS. Without an end, a session revived weeks later
 *   would be told of it, and it would be checked for all that time.
 */
export type MessageState = 'waiting' | 'queued' | 'delivered' | 'expired';

export const UNREAD_MS = 24 * 3600_000;
/** A read message's text is kept this long, for `messages --all`. */
export const KEEP_TEXT_MS = 30 * 24 * 3600_000;

export interface SessionMessage {
  id: string;
  fromSession: string;
  fromName: string;
  fromAgent: AgentKind;
  toSession: string;
  toName: string;
  text: string | null;
  state: MessageState;
  /** When the one-line notice was typed for it; null when it hasn't been. */
  announcedAt: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

const SELECT = `SELECT id, from_session AS fromSession, from_name AS fromName, from_agent AS fromAgent,
  to_session AS toSession, to_name AS toName, text, state, announced_at AS announcedAt,
  created_at AS createdAt, delivered_at AS deliveredAt FROM session_messages`;

const all = (where: string, ...params: unknown[]) => getDatabase().prepare(`${SELECT} ${where}`).all(...params) as SessionMessage[];

export function insertMessage(m: Omit<SessionMessage, 'announcedAt' | 'deliveredAt'>): void {
  getDatabase()
    .prepare(
      `INSERT INTO session_messages (id, from_session, from_name, from_agent, to_session, to_name, text, state, created_at)
       VALUES (@id, @fromSession, @fromName, @fromAgent, @toSession, @toName, @text, @state, @createdAt)`
    )
    .run(m);
}

/** One Codex never took: it was not sent. */
export function deleteMessage(id: string): void {
  getDatabase().prepare('DELETE FROM session_messages WHERE id = ?').run(id);
}

/** Between the two, either way round, since `since`: what the rate cap counts. */
export function countBetween(a: string, b: string, since: string): number {
  const row = getDatabase()
    .prepare(
      `SELECT COUNT(*) AS n FROM session_messages WHERE created_at >= ?
       AND ((from_session = ? AND to_session = ?) OR (from_session = ? AND to_session = ?))`
    )
    .get(since, a, b, b, a) as { n: number };
  return row.n;
}

const before = (now: number, ms: number) => new Date(now - ms).toISOString();

/** Ends what waited too long. Before anything reads or announces: every 5 s while one waits, so it reads only those (an index). */
export function expireUnread(now: number): void {
  getDatabase()
    .prepare("UPDATE session_messages SET state = 'expired', text = NULL WHERE state = 'waiting' AND created_at <= ?")
    .run(before(now, UNREAD_MS));
}

/** Drops old texts. It reads every row, so never on a timer. */
export function dropOldTexts(now: number): void {
  getDatabase().prepare('UPDATE session_messages SET text = NULL WHERE text IS NOT NULL AND created_at <= ?').run(before(now, KEEP_TEXT_MS));
}

/** Sessions with a message whose notice hasn't been typed. */
export function sessionsToNotify(): string[] {
  return (
    getDatabase()
      .prepare("SELECT DISTINCT to_session AS id FROM session_messages WHERE state = 'waiting' AND announced_at IS NULL")
      .all() as { id: string }[]
  ).map((r) => r.id);
}

export function markAnnounced(toSession: string, at: string): void {
  getDatabase()
    .prepare("UPDATE session_messages SET announced_at = ? WHERE to_session = ? AND state = 'waiting' AND announced_at IS NULL")
    .run(at, toSession);
}

/** The unread ones, oldest first, now read. */
export function readUnread(toSession: string, at: string): SessionMessage[] {
  return getDatabase().transaction(() => {
    const unread = all("WHERE to_session = ? AND state = 'waiting' ORDER BY created_at, rowid", toSession);
    const mark = getDatabase().prepare("UPDATE session_messages SET state = 'delivered', delivered_at = ? WHERE id = ?");
    for (const m of unread) mark.run(at, m.id);
    return unread;
  })();
}

export function recentReceived(toSession: string, limit: number): SessionMessage[] {
  return all('WHERE to_session = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', toSession, limit).reverse();
}

export function recentSent(fromSession: string, limit: number): SessionMessage[] {
  return all('WHERE from_session = ? ORDER BY created_at DESC, rowid DESC LIMIT ?', fromSession, limit).reverse();
}

/** Codex started on these: only ones queued to that very session count, whatever the ids say. */
export function markCodexDelivered(toSession: string, ids: string[], at: string): number {
  const mark = getDatabase().prepare(
    "UPDATE session_messages SET state = 'delivered', delivered_at = ? WHERE id = ? AND to_session = ? AND state = 'queued'"
  );
  return ids.reduce((n, id) => n + mark.run(at, id, toSession).changes, 0);
}
