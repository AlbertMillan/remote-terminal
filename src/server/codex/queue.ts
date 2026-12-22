import { spawn } from 'child_process';
import { killTree } from '../agent/claude-run.js';
import { isCodexSessionId } from '../sessions/codex-agent.js';
import { codexProgram } from './install.js';

/**
 * `codex queue`: a message for an open Codex conversation, which runs it as its next prompt
 * (docs/codex-sessions.md, "Messages"). Nothing is typed into its terminal, and it exits 0
 * whether or not the conversation ever takes the message.
 *
 * The text is somebody else's: it goes as one argument to a program started without a shell.
 * Errors here never carry it (Node's own spawn error lists the arguments) nor Codex's output.
 */

const TIMEOUT_MS = 20_000;

export async function queueToCodex(threadId: string, text: string, cwd: string): Promise<void> {
  if (process.env.VITEST) throw new Error('No test may start the real codex');
  if (!isCodexSessionId(threadId)) throw new Error('Not a Codex session id');
  const program = codexProgram();
  if (!program) throw new Error('the codex command was not found on the server’s PATH');
  const child = spawn(program.file, [...program.args, 'queue', '--thread', threadId, `--message=${text}`], {
    cwd,
    windowsHide: true,
    stdio: 'ignore',
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', () => reject(new Error('codex queue could not be started')));
      child.on('close', resolve);
      timer = setTimeout(() => {
        void killTree(child);
        reject(new Error('codex queue timed out'));
      }, TIMEOUT_MS);
    });
    if (code !== 0) throw new Error(`codex queue failed (exit ${code})`);
  } finally {
    clearTimeout(timer);
  }
}
