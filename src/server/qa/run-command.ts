import { spawn } from 'child_process';
import { killTree } from '../agent/claude-run.js';
import { onFinished } from '../utils/child-exit.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('qa-command');

/**
 * One declared QA command (project/QA.md's `commands:`), run with no agent
 * involved, so its pass/fail can be trusted: the merge queue re-verifies with
 * these before it merges.
 */

export type CheckStatus = 'passed' | 'failed' | 'skipped';

export interface QaCheck {
  name: string;
  status: CheckStatus;
  /** Failure output or skip reason, trimmed for display. */
  detail: string | null;
}

/**
 * Per-command timeout when the caller names none; a hung test run must not hold
 * the queue open. The merge queue passes Settings → Factory's own instead.
 */
const COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_OUTPUT_CHARS = 1200;
/** Output kept per stream while a command runs: only its tail is ever shown. */
const KEPT_OUTPUT_CHARS = 64 * 1024;

function tail(text: string, limit = MAX_OUTPUT_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? `…${trimmed.slice(-limit)}` : trimmed;
}

/**
 * Run one command in `cwd`. A non-zero exit is a failure, full stop: this half does not interpret.
 *
 * Done when the command exits (onFinished), not when its output closes: a
 * process it leaves behind holding the output (a Gradle daemon) would
 * otherwise hold the merge queue until the timeout. On timeout the whole tree
 * is killed (killTree), not only the shell, or a hung build keeps running
 * after its merge parked.
 */
export function runCommand(cwd: string, command: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<QaCheck> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => (stdout = (stdout + String(d)).slice(-KEPT_OUTPUT_CHARS)));
    child.stderr?.on('data', (d) => (stderr = (stderr + String(d)).slice(-KEPT_OUTPUT_CHARS)));
    let settled = false;
    const finish = (check: QaCheck) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (check.status === 'passed') logger.info({ command }, 'qa: command passed');
      else logger.warn({ command }, 'qa: command failed');
      resolve(check);
    };
    // 0 is Settings → Factory's "no time limit", never "kill at once".
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            void killTree(child);
            finish({ name: command, status: 'failed', detail: `Timed out after ${Math.round(timeoutMs / 1000)}s` });
          }, timeoutMs)
        : undefined;
    child.on('error', (error) => finish({ name: command, status: 'failed', detail: error.message || 'failed' }));
    onFinished(child, (code) => {
      const output = `${stdout}\n${stderr}`;
      if (code === 0) finish({ name: command, status: 'passed', detail: tail(output, 300) || null });
      else finish({ name: command, status: 'failed', detail: tail(output) || `exited with ${code ?? 'a signal'}` });
    });
  });
}
