/**
 * Typing one line into an idle agent's prompt without landing on the user: the rules the
 * manager's wake-up (manager/wake.ts) and the message notice (messages/notice.ts) share. The
 * caller knows that the agent is idle and since when; this says how long to hold still, and
 * types.
 */

export const KEYSTROKE_QUIET_MS = 30_000;
export const IDLE_SETTLE_MS = 2_000;
/** Between the text and its Enter: one write is a paste to Claude's input, not a submit. */
export const ENTER_DELAY_MS = 200;

/**
 * How long until a line may be typed, 0 for now: the agent has been idle for IDLE_SETTLE_MS, so
 * the line never lands between a `SessionStart` and the prompt that follows it, and nobody
 * typed there for KEYSTROKE_QUIET_MS.
 */
export function holdFor(idleSince: number, typedAt: number | null, now: number): number {
  return Math.max(0, idleSince + IDLE_SETTLE_MS - now, typedAt === null ? 0 : typedAt + KEYSTROKE_QUIET_MS - now);
}

/**
 * The line, then its Enter. `stillOurs` is asked just before the Enter: when the user typed in
 * between, their letters are in the same prompt, and submitting it would send them too.
 */
export function typeLine(
  line: string,
  io: { write(data: string): void; setTimer(fn: () => void, ms: number): unknown; stillOurs?(): boolean }
): void {
  io.write(line);
  io.setTimer(() => {
    if (io.stillOurs?.() ?? true) io.write('\r');
  }, ENTER_DELAY_MS);
}
