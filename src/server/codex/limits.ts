import type { CodexLimits, CodexWindow } from '../../shared/codex-limits.js';
import { createLogger } from '../utils/logger.js';
import { readFromAppServer, type AppServerAnswers } from './app-server.js';
import { codexInstalled } from './install.js';

/**
 * The ChatGPT account's Codex limits for the sidebar (docs/codex-sessions.md). Apart from the
 * Claude readings (usage/plan-limits.ts) and never read by the factory.
 *
 * Each reading is a whole new one (a short-lived `codex app-server`), so Codex's partial
 * `account/rateLimits/updated` messages are never merged into anything.
 */

const logger = createLogger('codex-limits');

/** Well inside the 10 minutes after which the sidebar calls a reading stale. */
const FRESH_MS = 4 * 60_000;

type Reading = Omit<CodexLimits, 'installed'>;
const NONE: Reading = { state: 'unknown', windows: [], observedAt: null };

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function windowOf(raw: unknown): CodexWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const w = raw as Record<string, unknown>;
  const used = finite(w.usedPercent);
  if (used === null) return null;
  return { usedPercent: Math.min(100, Math.max(0, used)), durationMins: finite(w.windowDurationMins), resetsAt: finite(w.resetsAt) };
}

/**
 * Only what the sidebar shows, from the two answers. The email, the ids and the plan's
 * internal name are dropped here and never logged. Null when they say nothing usable.
 */
export function parseLimits(answers: AppServerAnswers, now: number): Reading | null {
  const observedAt = new Date(now).toISOString();
  const account = answers.account as { account?: { type?: unknown } | null; requiresOpenaiAuth?: unknown } | null;
  if (!account || typeof account !== 'object' || account.account === undefined) return null;
  if (account.account === null) {
    return { state: account.requiresOpenaiAuth === false ? 'no-allowance' : 'signed-out', windows: [], observedAt };
  }
  if (account.account.type !== 'chatgpt') return { state: 'no-allowance', windows: [], observedAt };
  const limits = (answers.rateLimits as { rateLimits?: { primary?: unknown; secondary?: unknown } | null } | null)?.rateLimits;
  if (!limits || typeof limits !== 'object') return null;
  const windows = [windowOf(limits.primary), windowOf(limits.secondary)].filter((w): w is CodexWindow => w !== null);
  // Shortest first, as the Claude lines read; one of unknown length last.
  windows.sort((a, b) => (a.durationMins ?? Infinity) - (b.durationMins ?? Infinity) || 0);
  return { state: 'limits', windows, observedAt };
}

export class CodexLimitsReader {
  private last: Reading = NONE;
  private triedAt = -Infinity;
  private running: Promise<void> | null = null;

  constructor(
    private readonly read: () => Promise<AppServerAnswers> = readFromAppServer,
    private readonly installed: () => boolean = codexInstalled
  ) {}

  /** The last reading, at once; an old one starts a new read in the background. */
  current(now = Date.now()): CodexLimits {
    if (!this.installed()) return { installed: false, ...NONE };
    if (now - this.triedAt >= FRESH_MS) void this.refresh(now);
    return { installed: true, ...this.last };
  }

  /** One read at a time. A failed one keeps the last reading, whose age then shows. */
  refresh(now = Date.now()): Promise<void> {
    if (this.running) return this.running;
    this.triedAt = now;
    this.running = this.read()
      .then((answers) => {
        const reading = parseLimits(answers, Date.now());
        if (reading) this.last = reading;
        else logger.warn('codex-limits: Codex gave no usable limits');
      })
      .catch((error: unknown) => {
        logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'codex-limits: could not read the limits');
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }
}

export const codexLimits = new CodexLimitsReader();
