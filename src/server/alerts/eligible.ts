import { agentKindOf, type AgentKind } from '../sessions/agent-kind.js';

/** Why a session can't be opted in to the alerts, or null: only a Claude the user opened. */
export function alertsBlockedReason(session: {
  spawnedBy?: string | null;
  role?: string | null;
  agentKind?: AgentKind;
}): string | null {
  if (session.spawnedBy) return 'Another session started it: that one is told when it needs something';
  if (session.role === 'manager') return 'The factory manager has its own notifications';
  if (agentKindOf(session) === 'codex') return 'A Codex session: its waits are not known here';
  return null;
}
