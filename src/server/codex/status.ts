import type { AgentStatus } from '../../shared/protocol.js';
import { isCodexSessionId } from '../sessions/codex-agent.js';

/**
 * What a Codex session is doing, from its hooks (scripts/codex-hook.mjs). `unknown` until
 * the first one runs in this terminal: the user trusts them once in Codex (`/hooks`), and
 * until then the session is a plain terminal. In memory: a new terminal starts unknown.
 */
const statuses = new Map<string, AgentStatus>();

export function codexStatusOf(sessionId: string): AgentStatus {
  return statuses.get(sessionId) ?? 'unknown';
}

/** A new terminal for the session: nothing its old hooks said still holds. */
export function resetCodexStatus(sessionId: string): void {
  statuses.delete(sessionId);
}

export const CODEX_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd'] as const;
export type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number];

export interface CodexHookReport {
  event: CodexHookEvent;
  codexSessionId: string;
  /** SessionStart's: startup, resume, clear, compact or fork. */
  source: string | null;
  /** UserPromptSubmit's: the claude-remote messages the prompt holds (messages/routes.ts codexPrompt). */
  messageIds: string[];
  /** UserPromptSubmit's: it is the prompt the session was started with. */
  opening: boolean;
}

const MAX_MESSAGE_IDS = 20;

/** A hook post's body, or null when it isn't one. */
export function parseHookReport(body: unknown): CodexHookReport | null {
  const b = (body && typeof body === 'object' ? body : {}) as { event?: unknown; codexSessionId?: unknown; source?: unknown; messageIds?: unknown; opening?: unknown };
  if (!(CODEX_HOOK_EVENTS as readonly unknown[]).includes(b.event) || !isCodexSessionId(b.codexSessionId)) return null;
  return {
    event: b.event as CodexHookEvent,
    codexSessionId: b.codexSessionId,
    source: typeof b.source === 'string' ? b.source : null,
    messageIds: Array.isArray(b.messageIds) ? b.messageIds.filter((id): id is string => typeof id === 'string').slice(0, MAX_MESSAGE_IDS) : [],
    opening: b.opening === true,
  };
}

export interface CodexHookEffect {
  /** The id to store on the row, when it changed. */
  storeId: string | null;
  notify: 'needs-input' | 'completed' | null;
  statusChanged: boolean;
}

/**
 * Apply one report. The id comes from any event, not only SessionStart, whose hook failed
 * once in the test (project/codex-sessions.md). `storedId` is the row's.
 */
export function applyHookReport(sessionId: string, storedId: string | null, report: CodexHookReport): CodexHookEffect {
  const { event, codexSessionId, source } = report;
  // The end of a conversation the terminal has already left (`/new`): its successor's id stays.
  if (event === 'SessionEnd' && storedId !== null && storedId !== codexSessionId) {
    return { storeId: null, notify: null, statusChanged: false };
  }
  const before = codexStatusOf(sessionId);
  let next: AgentStatus;
  if (event === 'UserPromptSubmit' || event === 'PermissionRequest') next = 'working';
  else if (event === 'SessionEnd') next = 'ended';
  // A compaction restarts the session in the middle of a turn.
  else if (event === 'SessionStart' && source === 'compact') next = before === 'unknown' ? 'working' : before;
  else next = 'idle';
  statuses.set(sessionId, next);
  return {
    storeId: storedId === codexSessionId ? null : codexSessionId,
    notify: event === 'PermissionRequest' ? 'needs-input' : event === 'Stop' ? 'completed' : null,
    statusChanged: next !== before,
  };
}
