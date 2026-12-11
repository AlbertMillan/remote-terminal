import { getDatabase } from '../db/schema.js';
import { factoryEvents } from './events.js';

/**
 * The board's Pause switch (project/factory-park-history.md). Paused, the
 * dispatcher claims nothing new and each running unit stops after the step it is
 * in (runner.ts gives its claim back, progress kept), so once nothing runs it is
 * safe to shut the machine down. Resume lets dispatch claim them again, each from
 * where it stopped. Stored in `factory_flags` (migration 048), so a restart keeps it.
 */

const KEY = 'paused';

/** When the factory was paused, ISO; null while it runs. */
export function factoryPausedSince(): string | null {
  const row = getDatabase().prepare('SELECT value FROM factory_flags WHERE key = ?').get(KEY) as { value: string } | undefined;
  return row?.value ?? null;
}

export function isFactoryPaused(): boolean {
  return factoryPausedSince() !== null;
}

/** Pause or resume. Pausing again keeps the first time. */
export function setFactoryPaused(paused: boolean, now = Date.now()): void {
  const db = getDatabase();
  if (paused) {
    const at = new Date(now).toISOString();
    db.prepare('INSERT INTO factory_flags (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING').run(KEY, at, at);
  } else {
    db.prepare('DELETE FROM factory_flags WHERE key = ?').run(KEY);
  }
  factoryEvents.emitChange();
}

/**
 * Merge-queue entries running now (verify, the resolver, the merge itself). The queue
 * is not paused (a Land is the user's own request), but a shutdown would kill its
 * verify, so the board says it is safe only once none runs. A row left `running`
 * by a dead server is requeued at boot (merge-queue.ts resumeMergeQueues).
 */
export function runningMergeCount(): number {
  const row = getDatabase().prepare("SELECT COUNT(*) AS n FROM factory_merges WHERE status = 'running'").get() as { n: number };
  return row.n;
}

/** Recent runs of a step looked at for its typical length. */
const SAMPLE = 25;

/**
 * How long a step's agent run usually takes, in ms: the median of its recent
 * finished factory runs (agent_runs). Null for a step no agent runs (verify,
 * merge) or one that has never finished a run.
 */
export function typicalStepMs(step: string): number | null {
  const rows = getDatabase()
    .prepare(
      `SELECT (julianday(ended_at) - julianday(started_at)) * 86400000 AS ms FROM agent_runs
       WHERE kind = 'factory' AND stage = ? AND ended_at IS NOT NULL ORDER BY id DESC LIMIT ?`
    )
    .all(step, SAMPLE) as { ms: number }[];
  const ms = rows.map((r) => r.ms).filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (ms.length === 0) return null;
  // julianday() is a float: round off its noise to whole seconds.
  return Math.round(ms[Math.floor(ms.length / 2)] / 1000) * 1000;
}
