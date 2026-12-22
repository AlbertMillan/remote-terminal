/**
 * Which agent a session's terminal is for (docs/codex-sessions.md), stored on its row as
 * `agent_kind`. `claude` is every session that isn't a Codex one, a plain shell included.
 * A leaf module, so anything may import it.
 */
export type AgentKind = 'claude' | 'codex';

export interface AgentKindRow {
  agentKind?: AgentKind | null;
}

export function agentKindOf(row: AgentKindRow | null | undefined): AgentKind {
  return row?.agentKind === 'codex' ? 'codex' : 'claude';
}

/** Whether the row runs on a Claude login: preflight, account watch and account moves are about those only. */
export function usesClaudeLogin(row: AgentKindRow | null | undefined): boolean {
  return agentKindOf(row) === 'claude';
}
