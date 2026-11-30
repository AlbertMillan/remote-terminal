import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Per-run telemetry (project/factory-run-telemetry.md, f-9mx9mi): ledger rows
 * joined to agent runs by session and run window, the fresh/resumed/cold split
 * and the unit totals the board v2 and the token-efficiency work measure with.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-run-metrics-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const { invalidateUsageCache, recordRunStart } = await import('../src/server/usage/store.js');
const m = await import('../src/server/usage/run-metrics.js');
type RunRow = import('../src/server/usage/run-metrics.js').RunRow;
type CallRow = import('../src/server/usage/run-metrics.js').CallRow;

const JOB = 'factory:abcd1234:f-aaa111';
const OTHER = 'factory:abcd1234:f-bbb222';
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';

beforeAll(() => {
  loadConfig();
  initDatabase();
});

afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  getDatabase().exec('DELETE FROM usage_messages; DELETE FROM agent_runs');
  invalidateUsageCache();
});

function run(id: number, session: string, start: string, end: string | null, over: Partial<RunRow> = {}): RunRow {
  return {
    id,
    session_id: session,
    job_id: JOB,
    stage: 'implement',
    feature_id: 'f-aaa111',
    started_at: start,
    ended_at: end,
    queued_at: null,
    resumed: 0,
    earlier_in_session: 0,
    ...over,
  };
}

function call(session: string, ts: string, t: { input?: number; output?: number; read?: number; w1h?: number; model?: string } = {}): CallRow {
  return {
    session_id: session,
    ts,
    model: t.model ?? 'claude-opus-5-5',
    speed: null,
    input_tokens: t.input ?? 10,
    output_tokens: t.output ?? 100,
    cache_read_tokens: t.read ?? 0,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: t.w1h ?? 0,
  };
}

const T = (min: number) => new Date(Date.UTC(2026, 10, 28, 10, min)).toISOString();

describe('attribution join', () => {
  it('gives a call to the run of its session whose window holds it', () => {
    const runs = [run(1, S1, T(0), T(10)), run(2, S1, T(20), T(30)), run(3, S2, T(0), T(30))];
    const calls = [call(S1, T(5)), call(S1, T(25)), call(S1, T(15)), call(S2, T(5)), call(S2, T(29))];
    const by = m.attributeCalls(runs, calls);
    expect(by.get(1)?.map((c) => c.ts)).toEqual([T(5)]);
    expect(by.get(2)?.map((c) => c.ts)).toEqual([T(25)]);
    // Between two runs of a session (a Take over): no run's.
    expect([...by.values()].flat().some((c) => c.ts === T(15))).toBe(false);
    expect(by.get(3)?.length).toBe(2);
  });

  it('keeps a live run open-ended, and prefers the newest-started run like the ledger', () => {
    const runs = [run(1, S1, T(0), null), run(2, S1, T(10), null)];
    const by = m.attributeCalls(runs, [call(S1, T(5)), call(S1, T(12))]);
    expect(by.get(1)?.map((c) => c.ts)).toEqual([T(5)]);
    expect(by.get(2)?.map((c) => c.ts)).toEqual([T(12)]);
  });

  it('compares times, not strings, so a transcript stamp without milliseconds still matches', () => {
    const by = m.attributeCalls([run(1, S1, '2026-11-28T10:00:00.000Z', '2026-11-28T10:05:00.000Z')], [call(S1, '2026-11-28T10:05:00Z')]);
    expect(by.get(1)?.length).toBe(1);
  });
});

describe('sessionMode', () => {
  it('is fresh without a resume, whatever the cache did', () => {
    expect(m.classifySessionMode(false, call(S1, T(0), { input: 1000, read: 0 }))).toBe('fresh');
  });

  it('is resumed when the first call read most of its context from cache', () => {
    expect(m.classifySessionMode(true, call(S1, T(0), { input: 100, read: 90_000, w1h: 2_000 }))).toBe('resumed');
  });

  it('is cold when a resume read under half its context from cache (the cache had expired)', () => {
    expect(m.classifySessionMode(true, call(S1, T(0), { input: 100, read: 1_000, w1h: 90_000 }))).toBe('cold');
  });

  it('is resumed, not cold, before any call reached the ledger', () => {
    expect(m.classifySessionMode(true, null)).toBe('resumed');
  });
});

describe('one run', () => {
  it('reads start and peak context, tokens, cost, duration and queue wait', () => {
    const r = run(1, S1, T(2), T(12), { queued_at: T(0), resumed: 1 });
    const calls = [
      call(S1, T(4), { input: 50, read: 80_000, w1h: 1_000, output: 200 }),
      call(S1, T(3), { input: 100, read: 60_000, w1h: 4_000, output: 100 }),
      // A side call on another model is counted and priced, but is not the run's context.
      call(S1, T(5), { input: 500_000, output: 10, model: 'claude-haiku-5-5' }),
    ];
    const x = m.runMetrics(r, calls, Date.now());
    expect(x.model).toBe('claude-opus-5-5');
    expect(x.startContext).toBe(64_100);
    expect(x.peakContext).toBe(81_050);
    expect(x.sessionMode).toBe('resumed');
    expect(x.queuedMinutes).toBe(2);
    expect(x.durationMs).toBe(10 * 60_000);
    expect(x.calls).toBe(3);
    expect(x.tokens).toEqual({ input: 500_150, output: 310, cacheRead: 140_000, cacheWrite: 5_000 });
    const opus = (150 * 4 + 300 * 20 + 140_000 * 0.2 + 5_000 * 8) / 1e6;
    const haiku = (500_000 * 0.5 + 10 * 2.5) / 1e6; // past 100K: the long-prompt rates
    expect(x.costUsd).toBeCloseTo(opus + haiku, 12);
    expect(x.unpriced).toBe(false);
  });

  it('infers a resume on a row from before it was recorded, from an earlier run in its session', () => {
    const x = m.runMetrics(run(1, S1, T(0), T(1), { resumed: null, earlier_in_session: 1 }), [], Date.now());
    expect(x.sessionMode).toBe('resumed');
    expect(x.startContext).toBeNull();
    expect(x.queuedMinutes).toBeNull();
  });
});

describe('unit totals', () => {
  it('splits what resumed and cold runs cost from the rest', () => {
    const base = m.runMetrics(run(1, S1, T(0), T(1)), [], 0);
    const runs = [
      { ...base, costUsd: 1, sessionMode: 'fresh' as const, peakContext: 50 },
      { ...base, costUsd: 2, sessionMode: 'resumed' as const, peakContext: 300 },
      { ...base, costUsd: 4, sessionMode: 'cold' as const, peakContext: null },
    ];
    expect(m.unitRunTotals(runs)).toEqual({
      runs: 3,
      costUsd: 7,
      costInResumedSessionUsd: 6,
      coldCostUsd: 4,
      peakContext: 300,
      unpriced: false,
    });
  });
});

describe('runMetricsForJob', () => {
  const insertCall = (id: string, session: string, ts: string, job: string, t: { input?: number; read?: number; w1h?: number } = {}) =>
    getDatabase()
      .prepare(
        `INSERT INTO usage_messages (message_id, session_id, project_cwd, job_id, model, ts, input_tokens, output_tokens,
           cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens)
         VALUES (?, ?, 'C:\\p\\alpha', ?, 'claude-opus-5-5', ?, ?, 10, ?, 0, ?)`
      )
      .run(id, session, job, ts, t.input ?? 10, t.read ?? 0, t.w1h ?? 0);

  it("reads a unit's runs from the ledger, leaving another unit's run in the same session out", () => {
    const db = getDatabase();
    const ins = db.prepare(
      `INSERT INTO agent_runs (session_id, project_cwd, kind, job_id, stage, feature_id, started_at, ended_at, queued_at, resumed)
       VALUES (?, 'C:\\p\\alpha', 'factory', ?, ?, ?, ?, ?, ?, ?)`
    );
    ins.run(S1, JOB, 'implement', 'f-aaa111', T(0), T(10), T(0), 0);
    ins.run(S2, JOB, 'self-review', 'f-aaa111', T(11), T(15), T(10), 0);
    ins.run(S1, JOB, 'summary', 'f-aaa111', T(20), T(25), T(20), 1);
    // The same session later serves another unit's run (it never does today; the join must not care).
    ins.run(S1, OTHER, 'implement', 'f-bbb222', T(30), T(40), T(30), 1);
    insertCall('a', S1, T(1), JOB, { input: 5_000, w1h: 20_000 });
    insertCall('b', S1, T(5), JOB, { input: 100, read: 25_000, w1h: 3_000 });
    insertCall('c', S2, T(12), JOB, { input: 8_000 });
    insertCall('d', S1, T(21), JOB, { input: 100, read: 2_000, w1h: 30_000 });
    insertCall('e', S1, T(35), OTHER, { input: 100, read: 30_000 });

    const out = m.runMetricsForJob(JOB, Date.parse(T(50)))!;
    expect(out.runs.map((r) => [r.step, r.calls, r.sessionMode])).toEqual([
      ['implement', 2, 'fresh'],
      ['self-review', 1, 'fresh'],
      ['summary', 1, 'cold'],
    ]);
    expect(out.runs[0]).toMatchObject({ startContext: 25_000, peakContext: 28_100, featureId: 'f-aaa111', queuedMinutes: 0 });
    expect(out.runs[1].queuedMinutes).toBe(1);
    expect(out.totals.runs).toBe(3);
    expect(out.totals.peakContext).toBe(32_100);
    expect(out.totals.coldCostUsd).toBeCloseTo(out.runs[2].costUsd, 12);
    expect(out.totals.costInResumedSessionUsd).toBeCloseTo(out.runs[2].costUsd, 12);
  });

  it('reads queue time and resume as runClaude records them', () => {
    recordRunStart(S1, { projectCwd: 'C:\\p\\alpha', kind: 'factory', jobId: JOB, stage: 'fix' }, { queuedAt: T(0), resumed: true });
    const [r] = m.runMetricsForJob(JOB)!.runs;
    expect(r.step).toBe('fix');
    expect(r.running).toBe(true);
    expect(r.sessionMode).toBe('resumed');
    expect(r.queuedMinutes).toBeGreaterThan(0);
  });
});
