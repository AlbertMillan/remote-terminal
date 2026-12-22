import { spawn } from 'child_process';
import { homedir } from 'os';
import type { Readable, Writable } from 'stream';
import { killTree } from '../agent/claude-run.js';

/**
 * One question to `codex app-server` over stdio: who is signed in and what is left. It uses
 * no prompt, and the process ends with its stdin. Errors carry Codex's error code at most,
 * never its text or an answer, which name the user's account (docs/codex-sessions.md).
 */

const TIMEOUT_MS = 20_000;
/** How long it gets to exit once its stdin closes. */
const EXIT_MS = 5_000;
const MAX_BUFFER = 1024 * 1024;

export interface AppServerAnswers {
  account: unknown;
  /** Null when Codex refused it, as it does with no ChatGPT login. */
  rateLimits: unknown;
}

const INIT = 1;
const ACCOUNT = 2;
const LIMITS = 3;

/** The exchange over a pair of streams, apart from the process so tests can play Codex. */
export function askLimits(input: Writable, output: Readable): Promise<AppServerAnswers> {
  return new Promise((resolve, reject) => {
    const answers = new Map<number, unknown>();
    let buffer = '';
    const send = (message: object) => input.write(`${JSON.stringify(message)}\n`);
    const onMessage = (line: string) => {
      let message: { id?: unknown; result?: unknown; error?: { code?: unknown } };
      try {
        message = JSON.parse(line);
      } catch {
        return; // not protocol: some notice on stdout
      }
      if (!message || typeof message.id !== 'number') return; // a notification
      if (message.id === INIT) {
        if (message.error) return reject(new Error(`initialize failed (${String(message.error.code)})`));
        send({ method: 'initialized' });
        send({ id: ACCOUNT, method: 'account/read', params: { refreshToken: false } });
        send({ id: LIMITS, method: 'account/rateLimits/read' });
        return;
      }
      if (message.id === ACCOUNT && message.error) return reject(new Error(`account/read failed (${String(message.error.code)})`));
      answers.set(message.id, message.error ? null : message.result);
      // In either order: account/read has answered last.
      if (answers.has(ACCOUNT) && answers.has(LIMITS)) {
        resolve({ account: answers.get(ACCOUNT), rateLimits: answers.get(LIMITS) });
      }
    };
    output.setEncoding('utf-8');
    output.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_BUFFER) return reject(new Error('answer too long'));
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) onMessage(line);
    });
    output.on('end', () => reject(new Error('codex app-server ended without an answer')));
    input.on('error', () => reject(new Error('codex app-server closed its input')));
    send({ id: INIT, method: 'initialize', params: { clientInfo: { name: 'claude-remote', title: null, version: '1.0.0' }, capabilities: null } });
  });
}

export async function readFromAppServer(): Promise<AppServerAnswers> {
  if (process.env.VITEST) throw new Error('No test may start the real codex');
  // shell:true finds codex.cmd on Windows; the line is fixed. Its stderr is not read or logged.
  const child = spawn('codex app-server', { cwd: homedir(), shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      askLimits(child.stdin!, child.stdout!),
      new Promise<never>((_, reject) => {
        child.on('error', () => reject(new Error('could not start codex app-server')));
        timer = setTimeout(() => reject(new Error('codex app-server timed out')), TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    child.stdin?.end();
    // The whole tree: behind the shell, killing the child alone would leave Codex running.
    const kill = setTimeout(() => void killTree(child), EXIT_MS);
    void closed.then(() => clearTimeout(kill));
  }
}
