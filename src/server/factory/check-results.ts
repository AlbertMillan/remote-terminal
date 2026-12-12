import type {
  FactoryCheckFinding,
  FactoryCheckResult,
  FactoryCheckSeverity,
  FactoryStepCounts,
} from '../../shared/protocol.js';
import { getDatabase } from '../db/schema.js';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';

export type { FactoryCheckFinding, FactoryCheckResult, FactoryCheckSeverity } from '../../shared/protocol.js';

const logger = createLogger('factory-checks');

/**
 * Check results as data (project/factory-run-telemetry.md, f-48nozm): every
 * self-review and review verdict, with its findings normalised to
 * `{severity, title, file, line, detail}`, one row per check run in
 * `factory_check_results`. Before this they lived only in the run's transcript
 * and a unit note. Like the ledger, nothing deletes these rows: Cancel and a
 * new send start a new run state, and reads scope to it by time.
 *
 * Also the loop check, two ways to be stuck (FIX_LOOP_MAX stays the outer bound):
 * - the SAME finding (same file, similar title) comes back in consecutive rounds
 *   of a check, a fix between them (`stuckOn`);
 * - one FILE collects findings, the same or not, in several check rounds running
 *   (`stuckFile`; Settings → Factory, three by default): each fix there leaves or
 *   opens another problem, and one more pass rarely settles it.
 * Rounds of different problems in different files are progress, not a loop.
 */

const SEVERITIES = new Set<FactoryCheckSeverity>(['critical', 'important', 'nice']);

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** A finding's title when it gave none: its first sentence, kept short. */
export function titleFrom(detail: string): string {
  const first = detail.split(/(?<=[.!?])\s|\n/)[0]?.trim() ?? '';
  return first.length > 100 ? `${first.slice(0, 97)}…` : first;
}

/**
 * One finding from whatever an agent wrote: an object in the new shape, the
 * reviewer's `{file, line, issue}`, or the old self-review's bare string.
 * Lenient by design: a missing or unknown severity is `important`, never a
 * reason to throw away the finding. Null only when there is nothing to say.
 */
export function normaliseFinding(raw: unknown): FactoryCheckFinding | null {
  if (typeof raw === 'string') {
    const detail = raw.trim();
    return detail ? { severity: 'important', title: titleFrom(detail), file: null, line: null, detail } : null;
  }
  if (!isObject(raw)) return null;
  const detail = text(raw.detail) || text(raw.issue);
  const title = text(raw.title) || titleFrom(detail);
  if (!detail && !title) return null;
  const severity = SEVERITIES.has(raw.severity as FactoryCheckSeverity) ? (raw.severity as FactoryCheckSeverity) : 'important';
  const line = typeof raw.line === 'number' && Number.isInteger(raw.line) && raw.line > 0 ? raw.line : null;
  return { severity, title, file: text(raw.file) || null, line, detail: detail || title };
}

/** How a finding reads in a fix prompt or a note. */
export function formatFinding(f: FactoryCheckFinding): string {
  const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
  const body = f.detail && f.detail !== f.title ? `: ${f.detail}` : '';
  return `[${f.severity}] ${f.title}${where}${body}`;
}

// ---------------------------------------------------------------------------
// The loop check

/** Words that say nothing about which problem a title names. */
const STOPWORDS = new Set(['the', 'for', 'and', 'with', 'not', 'but', 'are', 'was', 'its', 'this', 'that', 'from', 'into', 'when', 'has', 'have']);

/** A title's words, lowercased, stopwords out, a plural `s` dropped ("tests" is "test"). */
const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((w) => w.length > 2 && !STOPWORDS.has(w))
      .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
  );

const fileKey = (f: string | null) => (f ? f.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase() : null);

/** Share of title words two findings have in common (Jaccard) for them to be the same. */
export const SIMILAR_TITLE = 0.6;

/** The same finding: the same file (or both none) and titles that mostly share their words. */
export function sameFinding(a: FactoryCheckFinding, b: FactoryCheckFinding): boolean {
  if (fileKey(a.file) !== fileKey(b.file)) return false;
  const wa = words(a.title);
  const wb = words(b.title);
  if (wa.size === 0 || wb.size === 0) return a.title.trim().toLowerCase() === b.title.trim().toLowerCase();
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / (wa.size + wb.size - shared) >= SIMILAR_TITLE;
}

/**
 * The findings of `current` that `previous` already raised, `nice` ones left
 * out (they never send work back). Empty: the round made progress.
 */
export function repeatedFindings(previous: FactoryCheckFinding[], current: FactoryCheckFinding[]): FactoryCheckFinding[] {
  const blocking = (f: FactoryCheckFinding) => f.severity !== 'nice';
  const before = previous.filter(blocking);
  return current.filter(blocking).filter((f) => before.some((p) => sameFinding(p, f)));
}

// ---------------------------------------------------------------------------
// Storage

interface CheckRow {
  id: number;
  step: string;
  feature_id: string | null;
  run_id: number | null;
  verdict: FactoryCheckResult['verdict'];
  findings: string;
  round: number;
  stuck: number;
  created_at: string;
}

function toResult(row: CheckRow): FactoryCheckResult {
  let findings: FactoryCheckFinding[] = [];
  try {
    const raw: unknown = JSON.parse(row.findings);
    if (Array.isArray(raw)) findings = raw.map(normaliseFinding).filter((f): f is FactoryCheckFinding => f !== null);
  } catch {
    // A row that does not parse has no findings to show.
  }
  return {
    id: row.id,
    step: row.step,
    featureId: row.feature_id,
    runId: row.run_id,
    verdict: row.verdict,
    findings,
    round: row.round,
    stuck: row.stuck === 1,
    createdAt: row.created_at,
  };
}

export interface CheckToRecord {
  step: string;
  featureId: string | null;
  /** The check run's session: its agent_runs row is looked up by it and the step. */
  sessionId: string | null;
  verdict: FactoryCheckResult['verdict'];
  findings: FactoryCheckFinding[];
  /** Fix passes the unit had finished (progress.fixRounds, never reset): equal on two results means no fix ran between. */
  round: number;
}

/** Store one check run's result. Never throws: a check is not failed by its bookkeeping. */
export function recordCheckResult(projectCwd: string, unitId: string, check: CheckToRecord, now = Date.now()): FactoryCheckResult | null {
  try {
    const db = getDatabase();
    const run = check.sessionId
      ? (db
          .prepare('SELECT id FROM agent_runs WHERE session_id = ? AND stage = ? ORDER BY id DESC LIMIT 1')
          .get(check.sessionId, check.step) as { id: number } | undefined)
      : undefined;
    const createdAt = new Date(now).toISOString();
    const info = db
      .prepare(
        `INSERT INTO factory_check_results (project_key, project_cwd, unit_id, step, feature_id, run_id, verdict, findings, round, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pathKey(projectCwd),
        projectCwd,
        unitId,
        check.step,
        check.featureId,
        run?.id ?? null,
        check.verdict,
        JSON.stringify(check.findings),
        check.round,
        createdAt
      );
    return {
      id: Number(info.lastInsertRowid),
      step: check.step,
      featureId: check.featureId,
      runId: run?.id ?? null,
      verdict: check.verdict,
      findings: check.findings,
      round: check.round,
      stuck: false,
      createdAt,
    };
  } catch (error) {
    logger.warn({ error, projectCwd, unitId, step: check.step }, 'factory: could not record a check result');
    return null;
  }
}

/** Mark a result as the one the runner parked on: the next round does not compare with it. */
export function markCheckStuck(id: number): void {
  try {
    getDatabase().prepare('UPDATE factory_check_results SET stuck = 1 WHERE id = ?').run(id);
  } catch (error) {
    logger.warn({ error, id }, 'factory: could not mark a check result stuck');
  }
}

/** A unit's check results, oldest first; `since` (ISO) limits them to one run state. */
export function listCheckResults(projectCwd: string, unitId: string, since?: string): FactoryCheckResult[] {
  try {
    const rows = getDatabase()
      .prepare(
        `SELECT id, step, feature_id, run_id, verdict, findings, round, stuck, created_at FROM factory_check_results
          WHERE project_key = ? AND unit_id = ? AND created_at >= ?
          ORDER BY id`
      )
      .all(pathKey(projectCwd), unitId, since ?? '') as CheckRow[];
    return rows.map(toResult);
  } catch (error) {
    logger.warn({ error, projectCwd, unitId }, 'factory: could not read check results');
    return [];
  }
}

/** The newest check result of a step (for a feature, or the whole unit), or null. */
export function latestCheckResult(projectCwd: string, unitId: string, step: string, featureId: string | null = null, since?: string): FactoryCheckResult | null {
  const all = listCheckResults(projectCwd, unitId, since).filter((r) => r.step === step && r.featureId === featureId);
  return all[all.length - 1] ?? null;
}

/**
 * The findings that make `current` a stuck round: the previous result of the
 * same step and feature, in the same run state, also asked for changes and
 * raised them, and a fix ran between the two (a higher `round`). Without that,
 * a check re-run after an interruption, or after the user released a unit the
 * runner parked here, would read as stuck before anything tried to fix it.
 */
export function stuckOn(projectCwd: string, unitId: string, current: FactoryCheckResult, since: string): FactoryCheckFinding[] {
  if (current.verdict !== 'changes') return [];
  const earlier = listCheckResults(projectCwd, unitId, since).filter(
    (r) => r.step === current.step && r.featureId === current.featureId && r.id < current.id
  );
  const previous = earlier[earlier.length - 1];
  if (!previous || previous.verdict !== 'changes' || previous.stuck || current.round <= previous.round) return [];
  return repeatedFindings(previous.findings, current.findings);
}

export interface StuckFile {
  /** As the newest finding spells it. */
  file: string;
  rounds: number;
  /** The newest round's findings in it. */
  findings: FactoryCheckFinding[];
}

/**
 * The file that collected findings in `rounds` check rounds running, ending with
 * `current`, or null. A round is everything checked between two fixes: self-review
 * and review count together, since both send the same work back to the same fixer.
 * `nice` findings don't count (they send nothing back). A round that ran no check
 * (its fix was for a failed verify) is no gap; one whose checks left the file alone
 * is. A result the runner parked on as stuck ends the count, so a release gets the
 * whole number of rounds again. Several files: the one with the most findings.
 */
export function stuckFile(projectCwd: string, unitId: string, current: FactoryCheckResult, since: string, rounds: number): StuckFile | null {
  if (current.verdict !== 'changes') return null;
  let results = listCheckResults(projectCwd, unitId, since).filter((r) => r.featureId === current.featureId && r.id <= current.id);
  const parked = results.map((r) => r.stuck && r.id !== current.id).lastIndexOf(true);
  if (parked >= 0) results = results.slice(parked + 1);
  const byRound = new Map<number, FactoryCheckFinding[]>();
  for (const r of results) {
    const found = r.verdict === 'changes' ? r.findings.filter((f) => f.file && f.severity !== 'nice') : [];
    byRound.set(r.round, [...(byRound.get(r.round) ?? []), ...found]);
  }
  const last = [...byRound.keys()].sort((a, b) => b - a).slice(0, rounds);
  if (last.length < rounds) return null;
  const inFile = (round: number, key: string | null) => (byRound.get(round) ?? []).filter((f) => fileKey(f.file) === key);
  let best: (StuckFile & { total: number }) | null = null;
  for (const key of new Set((byRound.get(last[0]) ?? []).map((f) => fileKey(f.file)))) {
    const each = last.map((round) => inFile(round, key));
    if (each.some((found) => found.length === 0)) continue;
    const total = each.reduce((n, found) => n + found.length, 0);
    if (!best || total > best.total) best = { file: each[0][0].file as string, rounds, findings: each[0], total };
  }
  return best && { file: best.file, rounds: best.rounds, findings: best.findings };
}

/**
 * Per step of a unit: its runs (from agent_runs under the unit's ledger job,
 * every send included, since rows are never deleted) and its sent-back count
 * (check results that asked for changes).
 */
export function stepCounts(jobId: string, checks: FactoryCheckResult[]): FactoryStepCounts[] {
  const out = new Map<string, FactoryStepCounts>();
  const entry = (step: string) => {
    let e = out.get(step);
    if (!e) out.set(step, (e = { step, runCount: 0, sentBackCount: 0 }));
    return e;
  };
  try {
    const rows = getDatabase()
      .prepare('SELECT stage, COUNT(*) AS n FROM agent_runs WHERE job_id = ? AND stage IS NOT NULL GROUP BY stage ORDER BY MIN(id)')
      .all(jobId) as { stage: string; n: number }[];
    for (const r of rows) entry(r.stage).runCount = r.n;
  } catch (error) {
    logger.warn({ error, jobId }, 'factory: could not count step runs');
  }
  for (const c of checks) if (c.verdict === 'changes') entry(c.step).sentBackCount++;
  return [...out.values()];
}
