import { getDatabase } from '../db/schema.js';
import { getManagerSession } from '../db/queries.js';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';
import { recordManagerEvent } from './events.js';

const logger = createLogger('manager-decisions');

/**
 * The decision log (project/factory-manager.md, feature 4): every action on factory work,
 * written by the shared command functions (unit-commands.ts, answerItem, triage) and the
 * cancel and take routes, so the board's actions are logged as the user's. Records, never
 * inferences (docs/change-provenance.md). Recording never throws into the action: the
 * action is done by then.
 */

export type DecisionKind = 'decided' | 'asked';
/** Who acted: the manager, the user (the board, the phone), or another session. */
export type DecisionActor = 'manager' | 'user' | 'session';

export interface Decision {
  id: number;
  at: string;
  projectCwd: string;
  unitId: string | null;
  featureIds: string[];
  action: string;
  reason: string | null;
  note: string | null;
  kind: DecisionKind;
  actor: DecisionActor;
  sessionId: string | null;
  /** An escalation's close: when the user next acted on its unit, and what they did or said. */
  answeredAt: string | null;
  answer: string | null;
}

interface Row {
  id: number;
  at: string;
  project_cwd: string;
  unit_id: string | null;
  feature_ids: string;
  action: string;
  reason: string | null;
  note: string | null;
  kind: DecisionKind;
  actor: DecisionActor;
  session_id: string | null;
  answered_at: string | null;
  answer: string | null;
}

function toDecision(row: Row): Decision {
  let featureIds: string[] = [];
  try {
    const parsed = JSON.parse(row.feature_ids) as unknown;
    if (Array.isArray(parsed)) featureIds = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    /* none */
  }
  return {
    id: row.id,
    at: row.at,
    projectCwd: row.project_cwd,
    unitId: row.unit_id,
    featureIds,
    action: row.action,
    reason: row.reason,
    note: row.note,
    kind: row.kind,
    actor: row.actor,
    sessionId: row.session_id,
    answeredAt: row.answered_at ?? null,
    answer: row.answer ?? null,
  };
}

/**
 * Who `by` is: the board's actor (`board`, parks.ts BOARD_ACTOR) or nothing is the user; the
 * manager's session id the manager; any other session id another session.
 */
export function actorOf(by: string | null | undefined): { actor: DecisionActor; sessionId: string | null } {
  if (!by || by === 'board') return { actor: 'user', sessionId: null };
  let managerId: string | null = null;
  try {
    managerId = getManagerSession()?.id ?? null;
  } catch {
    /* no database: not the manager */
  }
  return { actor: by === managerId ? 'manager' : 'session', sessionId: by };
}

type Listener = (decision: Decision) => void;
let listener: Listener | null = null;

/** Limits (feature 5) and the feed listen; one listener, set at boot. */
export function onDecision(fn: Listener | null): void {
  listener = fn;
}

export function recordDecision(
  d: {
    projectCwd: string;
    unitId?: string | null;
    featureIds?: string[];
    action: string;
    reason?: string | null;
    note?: string | null;
    kind?: DecisionKind;
    by?: string | null;
  },
  now = Date.now()
): Decision | null {
  try {
    const { actor, sessionId } = actorOf(d.by);
    const db = getDatabase();
    const info = db
      .prepare(
        `INSERT INTO factory_decisions (at, project_key, project_cwd, unit_id, feature_ids, action, reason, note, kind, actor, session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        new Date(now).toISOString(),
        pathKey(d.projectCwd),
        d.projectCwd,
        d.unitId ?? null,
        JSON.stringify(d.featureIds ?? []),
        d.action,
        d.reason?.trim() || null,
        d.note?.trim() || null,
        d.kind ?? 'decided',
        actor,
        sessionId
      );
    const decision = toDecision(db.prepare('SELECT * FROM factory_decisions WHERE id = ?').get(Number(info.lastInsertRowid)) as Row);
    if (actor === 'user' && decision.unitId) closeEscalations(decision);
    try {
      listener?.(decision);
    } catch (error) {
      logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'decisions: the listener failed');
    }
    return decision;
  } catch (error) {
    logger.warn({ action: d.action, error: error instanceof Error ? error.message : String(error) }, 'decisions: could not record a decision');
    return null;
  }
}

/**
 * The user acted on a unit the manager asked about: on the board's answer box (`reply`) or by
 * releasing, approving or cancelling it themselves. Every open escalation on it closes with
 * what they did, and an `answered` event takes it back to the manager (events.ts).
 */
function closeEscalations(by: Decision): void {
  const db = getDatabase();
  const open = db
    .prepare(`SELECT * FROM factory_decisions WHERE kind = 'asked' AND answered_at IS NULL AND project_key = ? AND unit_id = ? ORDER BY id`)
    .all(pathKey(by.projectCwd), by.unitId) as Row[];
  if (open.length === 0) return;
  const answer = by.action === 'reply' ? by.note : `you ${PAST[by.action] ?? by.action} it${by.note ? `: ${by.note}` : ''}`;
  db.prepare(`UPDATE factory_decisions SET answered_at = ?, answer = ? WHERE id IN (${open.map(() => '?').join(', ')})`).run(by.at, answer, ...open.map((r) => r.id));
  for (const row of open) {
    recordManagerEvent({
      projectCwd: row.project_cwd,
      unitId: row.unit_id,
      featureIds: toDecision(row).featureIds,
      kind: 'answered',
      detail: `${row.reason ?? ''} → ${answer ?? ''}`.slice(0, 2000),
    });
  }
}

export function getDecision(id: number): Decision | null {
  const row = getDatabase().prepare('SELECT * FROM factory_decisions WHERE id = ?').get(id) as Row | undefined;
  return row ? toDecision(row) : null;
}

/** Escalations the user has not acted on yet, oldest first. */
export function openEscalations(): Decision[] {
  const rows = getDatabase().prepare(`SELECT * FROM factory_decisions WHERE kind = 'asked' AND answered_at IS NULL ORDER BY id`).all() as Row[];
  return rows.map(toDecision);
}

/**
 * Decided actions that are never interventions: new work (add, send, followup) and triage
 * (triage.ts's TRIAGE_ACTIONS, reopen, `backlog-*`; listed here, since triage.ts imports this
 * file). Triage happens before the unit runs: counted, an accept and one later release or
 * approve used up the default cap of 2, and an item the manager could settle went to the user.
 */
const NOT_INTERVENTIONS = ['add', 'send', 'followup', 'accept', 'backlog', 'dismiss', 'merge', 'separate', 'resolve', 'reopen'];

/**
 * The manager's interventions on a unit since the user last acted on it (feature 5): its
 * `decided` actions on the running or stopped unit (release, approve, changes, retry, answer,
 * cancel, take, ...), never new work or triage (NOT_INTERVENTIONS). Escalating is never one.
 */
export function interventionsSince(projectCwd: string, unitId: string): number {
  const marks = NOT_INTERVENTIONS.map(() => '?').join(', ');
  const row = getDatabase()
    .prepare(
      `SELECT COUNT(*) AS n FROM factory_decisions
        WHERE project_key = ? AND unit_id = ? AND actor = 'manager' AND kind = 'decided'
          AND action NOT IN (${marks}) AND action NOT LIKE 'backlog-%'
          AND id > COALESCE((SELECT MAX(id) FROM factory_decisions WHERE project_key = ? AND unit_id = ? AND actor = 'user'), 0)`
    )
    .get(pathKey(projectCwd), unitId, ...NOT_INTERVENTIONS, pathKey(projectCwd), unitId) as { n: number };
  return row.n;
}

export interface DecisionFilter {
  projectCwd?: string;
  unitId?: string;
  actor?: DecisionActor;
  kind?: DecisionKind;
  /** Only those at or after this ISO time. */
  since?: string;
  /** Newest first, at most this many (default 200). */
  limit?: number;
}

/** Newest first. */
export function listDecisions(filter: DecisionFilter = {}): Decision[] {
  const where: string[] = [];
  const values: (string | number)[] = [];
  if (filter.projectCwd !== undefined) {
    where.push('project_key = ?');
    values.push(pathKey(filter.projectCwd));
  }
  if (filter.unitId !== undefined) {
    where.push('unit_id = ?');
    values.push(filter.unitId);
  }
  if (filter.actor) {
    where.push('actor = ?');
    values.push(filter.actor);
  }
  if (filter.kind) {
    where.push('kind = ?');
    values.push(filter.kind);
  }
  if (filter.since) {
    where.push('at >= ?');
    values.push(filter.since);
  }
  values.push(Math.max(1, Math.min(filter.limit ?? 200, 1000)));
  const rows = getDatabase()
    .prepare(`SELECT * FROM factory_decisions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
    .all(...values) as Row[];
  return rows.map(toDecision);
}

/** The drawer's line: "Manager: released (stuck at review) — <reason>". */
export const PAST: Record<string, string> = {
  release: 'released',
  approve: 'approved',
  changes: 'sent back',
  retry: 'retried',
  answer: 'answered',
  cancel: 'cancelled',
  take: 'took over',
  accept: 'accepted',
  backlog: 'backlogged',
  dismiss: 'dismissed',
  merge: 'merged duplicates into',
  resolve: 'resolved',
  reopen: 'reopened',
  return: 'returned',
  done: 'marked done',
  reply: 'answered',
  escalate: 'asked you',
};
