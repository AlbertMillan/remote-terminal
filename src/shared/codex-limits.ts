/** `GET /api/codex/limits` (docs/codex-sessions.md). Types only, for server and client alike. */

export interface CodexWindow {
  usedPercent: number;
  /** The window's length, which names it: never its position in Codex's answer. */
  durationMins: number | null;
  /** Unix seconds; null when Codex gave none. */
  resetsAt: number | null;
}

/**
 * `limits`: signed in with ChatGPT and read. `no-allowance`: an API key or another provider,
 * which has no plan windows. `unknown`: not read yet, or it could not be.
 */
export type CodexLimitsState = 'limits' | 'signed-out' | 'no-allowance' | 'unknown';

export interface CodexLimits {
  installed: boolean;
  state: CodexLimitsState;
  windows: CodexWindow[];
  /** When this server got the reading (Codex sends no time of its own). */
  observedAt: string | null;
}
