import { isCodexSessionId } from '../sessions/codex-agent.js';
import { runCodex } from './run.js';

/**
 * `codex queue`: a message for an open Codex conversation, which runs it as its next prompt
 * (docs/codex-sessions.md, "Messages"). Nothing is typed into its terminal, and it exits 0
 * whether or not the conversation ever takes the message. A `ProgramTimedOut` says nothing
 * either way: Codex may have the message.
 *
 * The text is somebody else's: it goes as one argument to a program started without a shell.
 */

const TIMEOUT_MS = 20_000;

export async function queueToCodex(threadId: string, text: string, cwd: string): Promise<void> {
  if (!isCodexSessionId(threadId)) throw new Error('Not a Codex session id');
  await runCodex('codex queue', ['queue', '--thread', threadId, `--message=${text}`], { cwd, timeoutMs: TIMEOUT_MS });
}
