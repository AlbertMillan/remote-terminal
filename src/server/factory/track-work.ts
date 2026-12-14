import { listMerges } from './merge-queue-store.js';
import { listItems } from './store.js';
import { CLOSED_STATUSES } from './types.js';

/**
 * The lanes of a track still to merge into its branch (project/factory-track-lanes.md):
 * the lane numbers with an item not yet closed and not yet handed to the track review.
 * The track's review unit waits until this is empty.
 */
export function lanesLeft(projectCwd: string, trackName: string): number[] {
  const lanes = new Set<number>();
  for (const i of listItems({ projectCwd })) {
    if (i.trackName === trackName && i.lane !== null && i.workflow === 'track' && !CLOSED_STATUSES.includes(i.status)) lanes.add(i.lane);
  }
  return [...lanes].sort((a, b) => a - b);
}

/**
 * A track's factory work that Land and Update of that track must wait for
 * (docs/track-branches.md): an item an agent is running (a `run` claim), or a
 * factory merge entry queued, holding or running. Landing or updating under
 * either merges and tears down a worktree an agent is still writing in, or
 * races the queue's own merge into the track.
 *
 * Also any lane of the track not yet merged into it (project/factory-track-lanes.md),
 * running or not: a lane waiting for a seat or parked is part of the track still
 * to come, and landing without it leaves it to branch from and merge into a track
 * branch that is gone.
 *
 * Doesn't block: a unit a terminal session holds (Land closes the worktree's
 * sessions after every refusal), a parked or closed whole-track unit, and
 * `ownMerge`, the queue's own entry whose Land or update is the one asking.
 * With `waitingMergesPass` (`update --continue`), nor do entries queued or
 * holding, or the lanes in them: they wait for the merge being finished.
 *
 * Returns one line per blocker, naming it and what it is doing; empty when
 * nothing blocks. Reads only the factory's leaf stores, so projects/ can call it.
 */
export function trackFactoryWork(
  projectCwd: string,
  trackName: string,
  ownMerge?: string,
  opts: { waitingMergesPass?: boolean } = {}
): string[] {
  const items = listItems({ projectCwd }).filter((i) => i.trackName === trackName);
  const ids = new Set(items.map((i) => i.featureId));
  const out: string[] = [];
  for (const i of items) {
    if (i.status === 'in_progress' && i.claimKind === 'run') {
      out.push(`${i.featureId} (an agent is running ${i.step ?? 'its first step'})`);
    }
  }
  const running = new Set(items.filter((i) => i.status === 'in_progress' && i.claimKind === 'run').map((i) => i.featureId));
  const merges = listMerges(projectCwd, ['queued', 'holding', 'running']);
  const passes = (status: string) => !!opts.waitingMergesPass && status !== 'running';
  const waiting = new Set(merges.filter((m) => passes(m.status)).flatMap((m) => m.featureIds));
  for (const lane of lanesLeft(projectCwd, trackName)) {
    const ids = items.filter((i) => i.lane === lane && i.workflow === 'track' && !CLOSED_STATUSES.includes(i.status)).map((i) => i.featureId);
    if (ids.every((id) => running.has(id) || waiting.has(id))) continue;
    out.push(`lane ${lane} (${ids.join(', ')}), not yet merged into the track`);
  }
  for (const m of merges) {
    if (m.id === ownMerge || m.kind === 'session-land' || passes(m.status)) continue;
    if (m.trackName !== trackName && !m.featureIds.some((f) => ids.has(f))) continue;
    out.push(`the factory's merge of ${m.kind === 'track' ? `"${trackName}"` : m.featureIds.join(', ')} (${m.status} in the merge queue)`);
  }
  return out;
}

/** The refusal Land and Update give while trackFactoryWork() is not empty. */
export function trackFactoryWorkMessage(verb: 'land' | 'update', blockers: string[]): string {
  return `The factory is still working on this track: ${blockers.join('; ')}. Wait for it to finish, or cancel it, before you ${verb} the track`;
}
