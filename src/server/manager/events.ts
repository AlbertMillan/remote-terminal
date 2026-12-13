import { getDatabase } from '../db/schema.js';
import { createLogger } from '../utils/logger.js';
import { pathKey } from '../utils/paths.js';
import { unitIdOf } from '../factory/run-state.js';

const logger = createLogger('manager-events');

/**
 * The manager's events (project/factory-manager.md, feature 3): typed rows written from
 * records where they happen, never by diffing the board.
 *
 * - `parked`: a park opened (parks.ts openPark, which every stop goes through, the merge
 *   queue's included);
 * - `triage`: work filed into triage (store.ts createItem: intake, followups, bug reports);
 * - `merged`: a unit's work merged (merge-queue.ts);
 * - `answered`: the user answered one of its escalations (feature 5).
 *
 * Written whether the manager is on or not, so they queue while it is off. Recording never
 * throws into the factory: a failure is logged and the factory carries on.
 */

export type ManagerEventKind = 'parked' | 'triage' | 'merged' | 'answered';

export interface ManagerEvent {
  id: number;
  projectCwd: string;
  unitId: string | null;
  featureIds: string[];
  kind: ManagerEventKind;
  detail: string | null;
  createdAt: string;
  handledAt: string | null;
}

interface Row {
  id: number;
  project_cwd: string;
  unit_id: string | null;
  feature_ids: string;
  kind: ManagerEventKind;
  detail: string | null;
  created_at: string;
  handled_at: string | null;
}

function toEvent(row: Row): ManagerEvent {
  let featureIds: string[] = [];
  try {
    const parsed = JSON.parse(row.feature_ids) as unknown;
    if (Array.isArray(parsed)) featureIds = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    /* a bad row lists no features */
  }
  return {
    id: row.id,
    projectCwd: row.project_cwd,
    unitId: row.unit_id,
    featureIds,
    kind: row.kind,
    detail: row.detail,
    createdAt: row.created_at,
    handledAt: row.handled_at,
  };
}

type Listener = (event: ManagerEvent) => void;
let listener: Listener | null = null;

/** The wake-up (wake.ts) listens; one listener, set at boot. */
export function onManagerEvent(fn: Listener | null): void {
  listener = fn;
}

export function recordManagerEvent(
  event: { projectCwd: string; unitId?: string | null; featureIds?: string[]; kind: ManagerEventKind; detail?: string | null },
  now = Date.now()
): ManagerEvent | null {
  try {
    const info = getDatabase()
      .prepare(
        `INSERT INTO manager_events (project_key, project_cwd, unit_id, feature_ids, kind, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pathKey(event.projectCwd),
        event.projectCwd,
        event.unitId ?? null,
        JSON.stringify(event.featureIds ?? []),
        event.kind,
        event.detail ?? null,
        new Date(now).toISOString()
      );
    const row = getDatabase().prepare('SELECT * FROM manager_events WHERE id = ?').get(Number(info.lastInsertRowid)) as Row;
    const recorded = toEvent(row);
    try {
      listener?.(recorded);
    } catch (error) {
      logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'manager events: the listener failed');
    }
    return recorded;
  } catch (error) {
    logger.warn({ kind: event.kind, error: error instanceof Error ? error.message : String(error) }, 'manager events: could not record an event');
    return null;
  }
}

/** The open items of a unit (its park's key), read straight from the store's table. */
export function unitFeatureIds(projectCwd: string, unitId: string): string[] {
  try {
    const rows = getDatabase()
      .prepare(
        `SELECT feature_id, track_name, workflow, lane FROM factory_items
         WHERE project_key = ? AND status NOT IN ('done', 'cancelled') ORDER BY created_at, rowid`
      )
      .all(pathKey(projectCwd)) as { feature_id: string; track_name: string; workflow: string; lane: number | null }[];
    return rows
      .filter((r) => unitIdOf({ featureId: r.feature_id, trackName: r.track_name, workflow: r.workflow, lane: r.lane }) === unitId)
      .map((r) => r.feature_id);
  } catch {
    return [];
  }
}

/** Unhandled events, oldest first; `projectCwd` limits them to one project. */
export function listManagerEvents(filter: { projectCwd?: string; handled?: boolean } = {}): ManagerEvent[] {
  const where = [filter.handled ? 'handled_at IS NOT NULL' : 'handled_at IS NULL'];
  const values: string[] = [];
  if (filter.projectCwd !== undefined) {
    where.push('project_key = ?');
    values.push(pathKey(filter.projectCwd));
  }
  const rows = getDatabase()
    .prepare(`SELECT * FROM manager_events WHERE ${where.join(' AND ')} ORDER BY id`)
    .all(...values) as Row[];
  return rows.map(toEvent);
}

/** The newest event's id, 0 for none. */
export function lastManagerEventId(): number {
  const row = getDatabase().prepare('SELECT MAX(id) AS id FROM manager_events').get() as { id: number | null };
  return row.id ?? 0;
}

/**
 * Mark events handled. All or none: an id that is no event, or already handled, refuses the
 * whole call naming it, so a typo never leaves half a batch marked.
 */
export function markManagerEventsHandled(ids: number[], now = Date.now()): { handled: number[] } | { error: string } {
  const db = getDatabase();
  const get = db.prepare('SELECT * FROM manager_events WHERE id = ?');
  for (const id of ids) {
    const row = get.get(id) as Row | undefined;
    if (!row) return { error: `No event ${id}` };
    if (row.handled_at) return { error: `Event ${id} is already handled` };
  }
  const at = new Date(now).toISOString();
  const mark = db.prepare('UPDATE manager_events SET handled_at = ? WHERE id = ?');
  db.transaction(() => {
    for (const id of ids) mark.run(at, id);
  })();
  return { handled: ids };
}
