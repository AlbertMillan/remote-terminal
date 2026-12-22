import { claudeJsonPath, findTranscript } from '../accounts.js';
import { promptDelivery } from '../agent/prompt-delivery.js';
import { isSafeQuotedText } from '../utils/shell-quote.js';
import type { SessionAgent } from './agents.js';
import { launchFlags, type LaunchProfile } from './launch-profile.js';

/**
 * ` --name "<name>"`, so the session shows in Claude's `ListAgents` under its claude-remote
 * name instead of one derived from its folder (docs/session-orchestration.md). A name no
 * shell quotes safely gets no flag: Claude falls back to its own name, which is harmless,
 * where a broken quote would run the rest of the line as shell.
 */
export function claudeNameFlag(name: string | null | undefined): string {
  const trimmed = name?.trim();
  if (!trimmed || !isSafeQuotedText(trimmed)) return '';
  return ` --name "${trimmed}"`;
}

/**
 * `profile` is a started session's (launch-profile.ts): its permission mode, the MCP
 * servers it may load, and a read-only peer's access. Without it a revived or resumed started session comes back in the
 * default mode with the user's whole MCP roster, re-read on every turn.
 */
export function claudeResumeLine(
  session: { id: string; name: string; cwd: string; account: string },
  resumeId: string,
  profile?: LaunchProfile
): string {
  // A dropped server is logged in launchFlags and stays on the row: it loads again once the
  // config has it back.
  const flags = profile ? launchFlags(session.id, session.cwd, profile, claudeJsonPath(session.account)).flags : '';
  return `claude ${flags}--resume ${resumeId}${claudeNameFlag(session.name)}`;
}

export const claudeAgent: SessionAgent = {
  conversationOf: (row) => row.claudeSessionId ?? null,
  conversationMissing: (row) => !!row.claudeSessionId && !findTranscript(row.cwd, row.claudeSessionId, row.account),
  promptDelivery: (row) => promptDelivery(row),
  resumeLine: (session, row, conversation) =>
    claudeResumeLine(session, conversation, {
      permissionMode: row.permissionMode ?? null,
      mcpServers: row.mcpServers ?? null,
      access: row.access ?? null,
      role: row.role ?? null,
    }),
};
