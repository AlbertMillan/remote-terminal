import type { ChildProcess } from 'child_process';

/**
 * How long after a command exits its output may still arrive. Output the
 * command itself wrote is already in the pipe by then, so this only has to
 * cover the last read.
 */
export const EXIT_GRACE_MS = 2000;

/**
 * Call `done` once `child` has finished: on 'close' (exited, output read), or
 * `graceMs` after 'exit' when its output is still open.
 *
 * Why not 'close' alone: 'close' waits for every holder of the child's
 * stdout/stderr, and a process the command started can outlive it holding
 * them. A Gradle daemon does this (`cargo xtask ci` → gradlew → daemon), and a
 * caller waiting on 'close' then sat until its own timeout although the
 * command had passed long before. The leftover process is not killed here:
 * once its parent has exited Windows has no tree to walk to it, and a daemon
 * ends itself when idle.
 */
export function onFinished(
  child: ChildProcess,
  done: (code: number | null) => void,
  graceMs = EXIT_GRACE_MS
): void {
  let fired = false;
  let grace: NodeJS.Timeout | undefined;
  const fire = (code: number | null) => {
    if (fired) return;
    fired = true;
    clearTimeout(grace);
    done(code);
  };
  child.on('close', (code) => fire(code));
  child.on('exit', (code) => {
    grace = setTimeout(() => {
      // Stop reading: the pipe's other end belongs to a process that is not the command.
      child.stdout?.destroy();
      child.stderr?.destroy();
      fire(code);
    }, graceMs);
  });
}
