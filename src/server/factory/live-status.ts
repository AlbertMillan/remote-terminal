import { getDatabase } from '../db/schema.js';
import { pathKey } from '../utils/paths.js';
import { classifyRunFailure, isFailureKind, openParkOf, parkInfo, parkKindOf } from './parks.js';
import { getRunState, unitIdOf, type RunState } from './run-state.js';
import { getItem } from './store.js';
import type { FactoryItem } from './types.js';
import type { FactoryParkInfo, FactoryUnitStatus } from '../../shared/protocol.js';

/** `progress.notes` key: when the current step started, ISO (the card's "build · 12m"); the runner sets it. */
export const STEP_AT_NOTE = 'step-at';

/**
 * What a card's one status line needs (project/factory-park-history.md): the open
 * park, typed; when what it shows began (the step's start, the park, the wait);
 * and, for a wait on another item, whether that item is moving at all.
 */
export interface LiveStatus {
  park: FactoryParkInfo | null;
  since: string | null;
  blockerNote: string | null;
}

/**
 * A park from before the park history (no row): its kind read from the reason. A
 * step's failure was stored as `<step> failed: <error>`, so an old launch crash
 * still reads as one, and gets Retry rather than review decisions.
 */
function legacyPark(state: RunState): FactoryParkInfo | null {
  const reason = state.parkReason;
  if (!reason) return null;
  const failed = /^([\w-]+) failed: ([\s\S]*)$/.exec(reason);
  if (failed) {
    const f = classifyRunFailure(new Error(failed[2]));
    const kind = f.kind === 'shutdown' ? 'failed-launch' : f.kind;
    return { kind, failure: isFailureKind(kind), step: state.progress.parked, detail: f.detail, file: null, since: state.updatedAt };
  }
  const kind = parkKindOf(reason);
  return { kind, failure: false, step: state.progress.parked, detail: null, file: null, since: state.updatedAt };
}

/** When the unit started waiting on `blocker`: the edge's creation, or its last requeue for it. */
function waitingSince(projectCwd: string, unitId: string, featureIds: string[], blocker: string): string | null {
  const open = openParkOf(projectCwd, unitId);
  if (open?.kind === 'blocker') return open.startedAt;
  const marks = featureIds.map(() => '?').join(', ');
  const row = getDatabase()
    .prepare(
      `SELECT MIN(created_at) AS at FROM factory_deps
       WHERE project_key = ? AND type = 'blocks' AND to_feature = ? AND from_feature IN (${marks})`
    )
    .get(pathKey(projectCwd), blocker, ...featureIds) as { at: string | null } | undefined;
  return row?.at ?? null;
}

/** "f-xzkuyw not started" when the item it waits on isn't moving; null while it is. */
function blockerNoteOf(projectCwd: string, blocker: string): string | null {
  const item = getItem(projectCwd, blocker);
  if (!item) return null;
  if (item.status === 'parked') return `${blocker} waits on you`;
  if (item.status === 'triage') return `${blocker} is ${item.held ? 'held' : 'in triage'}`;
  if (item.status === 'open' && !item.claimOwner && !getRunState(projectCwd, unitIdOf(item))) return `${blocker} not started`;
  return null;
}

export function liveStatusOf(unit: {
  projectCwd: string;
  unitId: string;
  status: FactoryUnitStatus;
  state: RunState | null;
  items: FactoryItem[];
  waitsFor: string[];
}): LiveStatus {
  const { projectCwd, unitId, status, state, items, waitsFor } = unit;
  if (status === 'parked') {
    const row = openParkOf(projectCwd, unitId);
    const park = row && row.kind !== 'blocker' ? parkInfo(row) : state ? legacyPark(state) : null;
    // Parked by the merge queue before its parks had rows, there is none, and the run state was last written at the
    // hand-off: the items' own update is when it parked.
    const itemsAt = items.map((i) => i.updatedAt).sort().pop() ?? null;
    return { park, since: park?.since ?? itemsAt, blockerNote: null };
  }
  if (status === 'in_progress' && state?.progress.current) {
    return { park: null, since: state.progress.notes[STEP_AT_NOTE] ?? null, blockerNote: null };
  }
  if (status === 'open' && waitsFor.length > 0) {
    const ids = items.map((i) => i.featureId);
    return { park: null, since: waitingSince(projectCwd, unitId, ids, waitsFor[0]), blockerNote: blockerNoteOf(projectCwd, waitsFor[0]) };
  }
  return { park: null, since: null, blockerNote: null };
}
