// Codex's hook for claude-remote (docs/codex-sessions.md): tells the server what the Codex in
// this terminal is doing and which conversation it holds. Installed in Codex's hooks.json by
// scripts/install-codex-hooks.mjs, and run only once the user trusts it there (`/hooks`).
//
// Sends the event, the session id, SessionStart's source, the ids of the claude-remote
// messages a prompt holds and whether it is this session's opening prompt; never the prompt itself, the command or the folder. Does nothing
// outside a claude-remote terminal (the Codex desktop app shares the same hooks.json). Always
// exits 0, and fast: Codex waits for it.
import { readFileSync } from 'node:fs';

const TIMEOUT_MS = 800; // SessionEnd's hook gets 3 s at most, Node's start included

/** The first line of a message the server queued (src/server/messages/routes.ts codexPrompt). */
const MESSAGE = /^\[claude-remote message ([0-9a-f-]{36})\]$/gm;

async function main() {
  const url = process.env.CLAUDE_REMOTE_URL;
  const token = process.env.CLAUDE_REMOTE_TOKEN;
  if (!url || !token || !process.env.CLAUDE_REMOTE_SESSION_ID) return;
  const input = JSON.parse(readFileSync(0, 'utf-8'));
  // Stop's stdout is read as JSON; plain text there is an error, and elsewhere it would be
  // added to the conversation.
  if (input.hook_event_name === 'Stop') process.stdout.write('{}\n');
  // A started session's opening prompt names its own prompt file (src/server/sessions/codex-agent.ts).
  const opening = typeof input.prompt === 'string' && input.prompt.includes(`/prompts/${process.env.CLAUDE_REMOTE_SESSION_ID}/prompt.md`);
  const ids = typeof input.prompt === 'string' ? [...input.prompt.matchAll(MESSAGE)].map((m) => m[1]) : [];
  await fetch(`${url.replace(/\/+$/, '')}/api/agent/codex-hook`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: input.hook_event_name, codexSessionId: input.session_id, source: input.source, ...(ids.length > 0 ? { messageIds: ids } : {}), ...(opening ? { opening: true } : {}) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

main().catch(() => {}); // a server that is down never shows up as a failed hook
