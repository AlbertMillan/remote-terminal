import { spawn } from 'child_process';
import { killTree } from '../utils/kill-tree.js';
import { codexProgram } from './install.js';

/**
 * One short `codex` command, started without a shell and stopped after a while. Its errors never
 * carry its arguments (Node's own spawn error lists them) or its output: either can hold another
 * agent's text or the user's tokens.
 */

/** It was stopped for taking too long: what it was asked may have happened all the same. */
export class ProgramTimedOut extends Error {}

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  /** Bytes of stdout to give back at most; left out, stdout is not read. */
  maxOutput?: number;
}

/** `what` names the command in errors. */
export function runProgram(what: string, file: string, args: string[], options: RunOptions): Promise<string> {
  const { cwd, timeoutMs, maxOutput } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, windowsHide: true, stdio: ['ignore', maxOutput === undefined ? 'ignore' : 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = (error: Error) => {
      clearTimeout(timer);
      void killTree(child);
      reject(error);
    };
    const timer = setTimeout(() => stop(new ProgramTimedOut(`${what} timed out`)), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > (maxOutput ?? 0)) stop(new Error(`${what} gave too much output`));
      else chunks.push(chunk);
    });
    child.on('error', () => {
      clearTimeout(timer);
      reject(new Error(`${what} could not be started`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf-8'));
      else reject(new Error(`${what} failed (exit ${code})`));
    });
  });
}

export async function runCodex(what: string, args: string[], options: RunOptions): Promise<string> {
  if (process.env.VITEST) throw new Error('No test may start the real codex');
  const program = codexProgram();
  if (!program) throw new Error('the codex command was not found on the server’s PATH');
  return runProgram(what, program.file, [...program.args, ...args], options);
}
