import type { SessionAgent } from './agents.js';

/** A Codex thread id: a plain UUID. Checked where one arrives and again where one is typed. */
const CODEX_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCodexSessionId(value: unknown): value is string {
  return typeof value === 'string' && CODEX_SESSION_ID.test(value);
}

/**
 * Every `codex` claude-remote types carries `--no-daemon`: without it Codex may run the
 * session's commands in a shared background server, with another process's env (no
 * session token, no CLI) and outliving the terminal. docs/codex-sessions.md
 */
export const CODEX_START_LINE = 'codex --no-daemon';

export function codexResumeLine(codexSessionId: string): string {
  // Typed into a shell: an id that isn't one never gets there, whatever the row holds.
  if (!isCodexSessionId(codexSessionId)) throw new Error('Not a Codex session id');
  return `codex resume --no-daemon ${codexSessionId}`;
}

export const codexAgent: SessionAgent = {
  conversationOf: (row) => (isCodexSessionId(row.codexSessionId) ? row.codexSessionId : null),
  // Codex keeps its sessions until the user deletes them, and they are its own files to
  // find: a deleted one makes `codex resume` say so in the terminal.
  conversationMissing: () => false,
  resumeLine: (_session, _row, conversation) => codexResumeLine(conversation),
};
