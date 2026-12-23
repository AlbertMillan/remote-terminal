import type { IPty } from 'node-pty';
import type { AgentKind } from './agent-kind.js';

export interface Session {
  id: string;
  name: string;
  shell: string;
  cwd: string;
  createdAt: Date;
  lastAccessedAt: Date;
  ownerId?: string; // Tailscale user ID
  status: SessionStatus;
  cols: number;
  rows: number;
  /** The Claude login it runs under (accounts.ts). */
  account: string;
  /** The agent its terminal is for (docs/codex-sessions.md); unset is `claude`. */
  agentKind?: AgentKind;
}

export type SessionStatus = 'active' | 'idle' | 'terminated';

export interface ActiveSession extends Session {
  pty: IPty;
  tmuxSession?: string; // Linux only
  scrollback: string[];
  connectedClients: Set<string>;
}

/** What a session may write: `read` is a read-only peer (project/builder-critic-pairs.md). */
export type SessionAccess = 'read';

export interface SessionCreateOptions {
  name?: string;
  shell?: string;
  cwd?: string;
  ownerId?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  /** The session that started this one through the agent-sessions API. */
  spawnedBy?: string;
  /** The `--permission-mode` that session typed into this one. */
  permissionMode?: string;
  /** MCP servers it may load (launch-profile.ts); unset is the user's full roster. */
  mcpServers?: string[] | null;
  /** `read` for a read-only peer beside its track's builder (launch-profile.ts); unset is write. */
  access?: SessionAccess | null;
  /** The account it runs under; unset is its project's default, else the configured one. */
  account?: string;
  /** `codex` for a Codex session: no Claude preflight, and a PATH its sandbox can use. */
  agentKind?: AgentKind;
  /** Only for a Log in session (accounts-routes.ts): it runs so the login can be fixed. */
  skipPreflight?: boolean;
  /**
   * Create `cwd` first (sessions/folder-picker.ts), once the session limit and the account
   * preflight have passed, so a refused launch leaves no folder behind.
   */
  createCwd?: { git: boolean; projectDoc: boolean };
  /** `manager` for the factory manager's session (src/server/manager/); unset for every other. */
  role?: string | null;
}

export interface SessionMetadata {
  id: string;
  name: string;
  shell: string;
  cwd: string;
  createdAt: string;
  lastAccessedAt: string;
  ownerId: string | null;
  status: SessionStatus;
  cols: number;
  rows: number;
  tmuxSession: string | null;
  categoryId: string | null;
  sortOrder: number;
  claudeSessionId: string | null;
  /** The agent its terminal is for; unset is `claude`. */
  agentKind?: AgentKind;
  /** The Codex conversation, never in `claudeSessionId`: everything that reads that looks for
   *  Claude's files under it (transcripts, history, the usage ledger, SESSION-LOG). */
  codexSessionId?: string | null;
  /** When a started Codex session's agent got its opening prompt. Claude's is read from its transcript. */
  promptReceivedAt?: string | null;
  isFork: boolean;
  forkJsonlPath: string | null;
  /** The session that started this one (docs/session-orchestration.md); null for the user's own. */
  spawnedBy?: string | null;
  permissionMode?: string | null;
  /** The MCP servers every launch of its `claude` gets (launch-profile.ts); null is the full roster. */
  mcpServers?: string[] | null;
  /** `read` for a read-only peer (project/builder-critic-pairs.md); null is write. */
  access?: string | null;
  /** The Claude login it runs under (accounts.ts); every revive, Resume and Fork reuses it. */
  account: string;
  /** `manager` for the factory manager (src/server/manager/, docs/factory-manager.md); null otherwise. */
  role?: string | null;
  /** Carmille is alerted when it waits (alerts/wire.ts). Written only by setSessionAlerts. */
  alerts?: boolean;
}

export interface CategoryMetadata {
  id: string;
  name: string;
  sortOrder: number;
  collapsed: boolean;
  ownerId: string | null;
  createdAt: string;
}
