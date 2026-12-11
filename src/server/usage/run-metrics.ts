import type {
  FactoryRunMetrics,
  FactoryRunTokens,
  FactorySessionMode,
  FactoryUnitRunTotals,
} from '../../shared/protocol.js';
import { getDatabase } from '../db/schema.js';
import { createLogger } from '../utils/logger.js';
import { isLongPrompt, priceTokens, type PricedTokens } from './prices.js';

const logger = createLogger('usage-run-metrics');

/**
 * Per-run telemetry for a factory unit (project/factory-run-telemetry.md): what
 * each agent run cost and how it used context, read from the transcript ledger
 * only (docs/token-usage-feature.md), never the `claude -p` envelope.
 *
 * A ledger row belongs to a run when it is in the run's session and its `ts`
 * falls inside the run's `[started_at, ended_at]` (open while the run is
 * live); of several such runs, the newest-started wins, the same rule as the
 * ledger's per-stage split (`STAGE_OF_MESSAGE` in store.ts). Measured on 28–29
 * Nov this matched every row of two real units.
 *
 * Read on demand (the board's drawer asks for one unit), so it is not cached:
 * it never sits on a poll path.
 */

/** A `cold` resume: the first call read less than this share of its context from cache. */
export const COLD_CACHE_SHARE = 0.5;

/** One agent_runs row, as the metrics read it. */
export interface RunRow {
  id: number;
  session_id: string;
  job_id: string | null;
  stage: string | null;
  feature_id: string | null;
  started_at: string;
  ended_at: string | null;
  queued_at: string | null;
  /** 1 resumed, 0 fresh, null on rows from before it was recorded. */
  resumed: number | null;
  /** An earlier run in the same session exists: how a resume is inferred when `resumed` is null. */
  earlier_in_session: number;
}

/** One usage_messages row: one model call. */
export interface CallRow {
  session_id: string;
  ts: string;
  model: string;
  speed: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
}

const ms = (iso: string) => Date.parse(iso);

/** A call's context: everything it sent the model (input, cache read and cache writes). */
export function callContext(c: CallRow): number {
  return c.input_tokens + c.cache_read_tokens + c.cache_write_5m_tokens + c.cache_write_1h_tokens;
}

/**
 * `fresh` without `--resume`; `resumed` with it; `cold` when resumed and the
 * first call read under COLD_CACHE_SHARE of its context from cache (the
 * session's cache had expired, so the whole conversation was written again).
 */
export function classifySessionMode(resumed: boolean, first: CallRow | null): FactorySessionMode {
  if (!resumed) return 'fresh';
  if (!first) return 'resumed';
  const context = callContext(first);
  return context > 0 && first.cache_read_tokens < context * COLD_CACHE_SHARE ? 'cold' : 'resumed';
}

/**
 * Each call's run: same session, inside the window, newest-started first.
 * `runs` must hold every run of the calls' sessions (not only one unit's), or a
 * call of another unit's run in the same session would be given to this one.
 */
export function attributeCalls(runs: RunRow[], calls: CallRow[]): Map<number, CallRow[]> {
  const bySession = new Map<string, RunRow[]>();
  for (const r of runs) {
    const list = bySession.get(r.session_id) ?? [];
    list.push(r);
    bySession.set(r.session_id, list);
  }
  for (const list of bySession.values()) list.sort((a, b) => ms(b.started_at) - ms(a.started_at));
  const out = new Map<number, CallRow[]>();
  for (const c of calls) {
    const t = ms(c.ts);
    const run = bySession
      .get(c.session_id)
      ?.find((r) => ms(r.started_at) <= t && (r.ended_at === null || ms(r.ended_at) >= t));
    if (!run) continue;
    const list = out.get(run.id) ?? [];
    list.push(c);
    out.set(run.id, list);
  }
  return out;
}

const priced = (c: CallRow): PricedTokens => ({
  inputTokens: c.input_tokens,
  outputTokens: c.output_tokens,
  cacheReadTokens: c.cache_read_tokens,
  cacheWrite5mTokens: c.cache_write_5m_tokens,
  cacheWrite1hTokens: c.cache_write_1h_tokens,
});

/**
 * One run's metrics from its calls. The run's model is the one most of its
 * calls used; start and peak context are read from that model's calls only, so
 * a small side call on another model never reads as the run's context.
 */
export function runMetrics(run: RunRow, calls: CallRow[], now: number): FactoryRunMetrics {
  const sorted = [...calls].sort((a, b) => ms(a.ts) - ms(b.ts));
  const tokens: FactoryRunTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let costUsd = 0;
  let unpriced = false;
  const perModel = new Map<string, number>();
  for (const c of sorted) {
    tokens.input += c.input_tokens;
    tokens.output += c.output_tokens;
    tokens.cacheRead += c.cache_read_tokens;
    tokens.cacheWrite += c.cache_write_5m_tokens + c.cache_write_1h_tokens;
    const t = priced(c);
    const cost = priceTokens(c.model, t, c.speed, isLongPrompt(t));
    if (cost === null) unpriced = true;
    else costUsd += cost;
    perModel.set(c.model, (perModel.get(c.model) ?? 0) + 1);
  }
  let model: string | null = null;
  for (const [m, n] of perModel) if (model === null || n > perModel.get(model)!) model = m;
  const main = sorted.filter((c) => c.model === model);
  const resumed = run.resumed === null ? run.earlier_in_session > 0 : run.resumed === 1;
  const started = ms(run.started_at);
  return {
    runId: run.id,
    step: run.stage,
    featureId: run.feature_id,
    model,
    startedAt: run.started_at,
    endedAt: run.ended_at,
    durationMs: (run.ended_at ? ms(run.ended_at) : now) - started,
    running: run.ended_at === null,
    calls: sorted.length,
    tokens,
    costUsd,
    unpriced,
    startContext: main.length > 0 ? callContext(main[0]) : null,
    peakContext: main.length > 0 ? Math.max(...main.map(callContext)) : null,
    sessionMode: classifySessionMode(resumed, main[0] ?? null),
    queuedMinutes: run.queued_at ? Math.max(0, started - ms(run.queued_at)) / 60_000 : null,
    // Set by the metrics route from the factory's park history (factory/parks.ts).
    failure: null,
  };
}

/** A unit's totals over its runs. */
export function unitRunTotals(runs: FactoryRunMetrics[]): FactoryUnitRunTotals {
  const sum = (xs: FactoryRunMetrics[]) => xs.reduce((s, r) => s + r.costUsd, 0);
  const peaks = runs.map((r) => r.peakContext).filter((x): x is number => x !== null);
  return {
    runs: runs.length,
    costUsd: sum(runs),
    costInResumedSessionUsd: sum(runs.filter((r) => r.sessionMode !== 'fresh')),
    coldCostUsd: sum(runs.filter((r) => r.sessionMode === 'cold')),
    peakContext: peaks.length > 0 ? Math.max(...peaks) : null,
    unpriced: runs.some((r) => r.unpriced),
  };
}

/**
 * Every run of one ledger job (a factory unit's `unitJobId`), oldest first, with
 * the unit's totals. Never throws: null when the ledger cannot be read.
 */
export function runMetricsForJob(jobId: string, now = Date.now()): { runs: FactoryRunMetrics[]; totals: FactoryUnitRunTotals } | null {
  try {
    const db = getDatabase();
    // Every run of the unit's sessions, so attribution sees runs of other jobs in them too.
    const runs = db
      .prepare(
        `SELECT r.id, r.session_id, r.job_id, r.stage, r.feature_id, r.started_at, r.ended_at, r.queued_at, r.resumed,
                EXISTS (SELECT 1 FROM agent_runs p WHERE p.session_id = r.session_id AND p.id < r.id) AS earlier_in_session
           FROM agent_runs r
          WHERE r.session_id IN (SELECT session_id FROM agent_runs WHERE job_id = ?)
          ORDER BY r.id`
      )
      .all(jobId) as RunRow[];
    const calls = db
      .prepare(
        `SELECT m.session_id, m.ts, m.model, m.speed, m.input_tokens, m.output_tokens, m.cache_read_tokens,
                m.cache_write_5m_tokens, m.cache_write_1h_tokens
           FROM usage_messages m
          WHERE m.session_id IN (SELECT session_id FROM agent_runs WHERE job_id = ?)`
      )
      .all(jobId) as CallRow[];
    const byRun = attributeCalls(runs, calls);
    const metrics = runs.filter((r) => r.job_id === jobId).map((r) => runMetrics(r, byRun.get(r.id) ?? [], now));
    return { runs: metrics, totals: unitRunTotals(metrics) };
  } catch (error) {
    logger.warn({ error, jobId }, 'usage: could not read run metrics');
    return null;
  }
}
