import type { Screen } from '../../client/prompt-box.js';
import type { PromptDelivery } from '../agent/prompt-delivery.js';
import type { SessionMetadata } from './types.js';
import { agentKindOf, type AgentKind } from './agent-kind.js';
import { claudeAgent } from './claude-agent.js';
import { codexAgent } from './codex-agent.js';

/** The row fields an agent's rules read. */
export interface AgentRow {
  agentKind?: AgentKind | null;
  cwd: string;
  account?: string | null;
  claudeSessionId?: string | null;
  codexSessionId?: string | null;
  permissionMode?: string | null;
  mcpServers?: string[] | null;
  access?: string | null;
  role?: string | null;
  spawnedBy?: string | null;
}

/**
 * What differs between the agents a session can run: one module per kind, so opening and
 * reviving code asks this instead of testing for Codex at each place.
 */
export interface SessionAgent {
  /** The conversation the row can resume, or null when it never reported one. */
  conversationOf(row: AgentRow): string | null;
  /** The row names a conversation that is known to be gone. */
  conversationMissing(row: AgentRow): boolean;
  /** Whether a session another one started got its opening prompt; `screen` is what its terminal shows. */
  promptDelivery(row: SessionMetadata, screen: () => Screen | null): PromptDelivery;
  /** Flags that take a check outside this process first; it throws when the row can't be launched as it must be. */
  prepareResume?(row: AgentRow): Promise<string>;
  /** `prepareResume()` can take long for this row, so a boot doesn't wait for it before listening. */
  slowToResume?(row: AgentRow): boolean;
  /** The command typed to resume `conversation`, with what `prepareResume()` gave. */
  resumeLine(session: { id: string; name: string; cwd: string; account: string }, row: AgentRow, conversation: string, flags?: string): string;
}

const AGENTS: Record<AgentKind, SessionAgent> = { claude: claudeAgent, codex: codexAgent };

export function agentFor(row: AgentRow): SessionAgent {
  return AGENTS[agentKindOf(row)];
}
