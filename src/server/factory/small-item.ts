import { countChangedLines, isSensitivePath, type ChangedFile } from './diff-rules.js';
import { getIntake, type IntakeRecord, type ItemSize } from './intake-store.js';
import { factoryRunSettings, type FactoryRunSettings } from './run-settings.js';
import { ensureRunState, getRunState, saveRunState, type RunState } from './run-state.js';
import type { Progress } from './templates.js';

/**
 * The small-item fast path (project/code-factory.md, "Small items").
 *
 * A loose item intake sized `small` (or the sender marked `--small`) runs
 * implement, verify, review, (review-fix), merge: its run state starts with
 * `skip` = shape, self-review and summary. The intake requirements are its brief
 * (no spec is written) and it runs on its tier, or Sonnet without one. Review
 * still runs, gates the merge and keeps its escalation rules.
 *
 * Right after implement the real diff is measured with the reviewer's own rules
 * (diff-rules.ts): over Settings → Factory's line limit, or touching a sensitive
 * path, the item gets self-review and summary back, once, and the reason is kept
 * on the unit for the board.
 *
 * Tracks and lanes never get a size (their spec is the input), and a mockup-first
 * item is never small.
 */

/** The steps a small item leaves out. */
export const SMALL_SKIP: readonly string[] = ['shape', 'self-review', 'summary'];

/** What a small item gets back when its real diff turns out not to be small. */
export const RESTORED_STEPS: readonly string[] = ['self-review', 'summary'];

/** `progress.notes` key: set (`small`) when the unit started on the fast path. */
export const SMALL_ITEM_NOTE = 'small-item';
/** `progress.notes` key: why a small item got the full checks back (the board shows it). */
export const SMALL_FULL_NOTE = 'small-item-full';
/** `progress.notes` key: the post-implement diff check ran (it runs once). */
const SMALL_CHECKED_NOTE = 'small-item-checked';

/** A small item's model when nothing set one (no sender's tier, no shaping to pick one). */
export const SMALL_ITEM_MODEL = 'sonnet';

/** The sender's override: `small` (`--small`) or `normal` (`--full`); undefined for none. */
export type SizeOverride = ItemSize | undefined;

/** A size as sent over HTTP: none and `auto` are no override; null when it is not a size at all. */
export function parseSizeOverride(size: unknown): { size: SizeOverride } | null {
  if (size === undefined || size === null || size === 'auto') return { size: undefined };
  if (size === 'small' || size === 'normal') return { size };
  return null;
}

/**
 * The size stored for a new item: normal whenever the switch is off or the item
 * wants a mockup first; otherwise the sender's override, else intake's guess.
 */
export function effectiveSize(input: { guess: ItemSize; override?: SizeOverride; mockupFirst: boolean; enabled: boolean }): ItemSize {
  if (!input.enabled || input.mockupFirst) return 'normal';
  return input.override ?? input.guess;
}

/**
 * The steps a unit leaves out when its run state is first made: SMALL_SKIP for a
 * loose item stored small (re-checked against the switch and the mockup flag now,
 * so an item filed before the switch went off runs the full path), else none.
 */
export function initialSkip(
  unit: { isTrack: boolean },
  intake: Pick<IntakeRecord, 'size' | 'mockupFirst'> | null,
  settings: Pick<FactoryRunSettings, 'smallItems'> = factoryRunSettings()
): string[] {
  if (unit.isTrack || !intake || !settings.smallItems) return [];
  if (intake.size !== 'small' || intake.mockupFirst) return [];
  return [...SMALL_SKIP];
}

/**
 * The unit's run state, made the first time with the steps it skips. A small
 * item's state is marked (SMALL_ITEM_NOTE), which is what the post-implement
 * check and the board read.
 */
export function startRunState(
  projectCwd: string,
  unit: { unitId: string; isTrack: boolean; featureIds: string[] },
  now = Date.now()
): RunState {
  const existing = getRunState(projectCwd, unit.unitId);
  if (existing) return existing;
  const intake = unit.isTrack ? null : getIntake(projectCwd, unit.featureIds[0]);
  const skip = initialSkip(unit, intake);
  const state = ensureRunState(projectCwd, unit.unitId, skip, now);
  // Only a state this call made with the small skip (a racing creator's is left alone).
  if (skip.length > 0 && SMALL_SKIP.every((s) => state.progress.skip.includes(s)) && !state.progress.notes[SMALL_ITEM_NOTE]) {
    state.progress.notes[SMALL_ITEM_NOTE] = 'small';
    saveRunState(projectCwd, unit.unitId, { progress: state.progress }, now);
  }
  return state;
}

export const isSmallRun = (progress: Progress): boolean => progress.notes[SMALL_ITEM_NOTE] === 'small';

/** Still on the fast path: started small and not given the full checks back. */
export const onFastPath = (progress: Progress): boolean => isSmallRun(progress) && !progress.notes[SMALL_FULL_NOTE];

/**
 * Why a small item's real diff needs the full checks, or null when it is small:
 * over `limit` changed lines (tests, lockfiles and generated files excluded) or a
 * sensitive path changed.
 */
export function fullChecksReason(files: ChangedFile[], limit: number): string | null {
  const reasons: string[] = [];
  const lines = countChangedLines(files);
  if (lines > limit) reasons.push(`${lines} changed lines (over the small-item limit of ${limit})`);
  const sensitive = files.map((f) => f.path).filter(isSensitivePath);
  if (sensitive.length > 0) {
    const shown = sensitive.slice(0, 5).join(', ') + (sensitive.length > 5 ? `, … (${sensitive.length})` : '');
    reasons.push(`touches auth, the access gate, accounts or migrations (${shown})`);
  }
  return reasons.length > 0 ? reasons.join('; ') : null;
}

/** Give a small item its self-review and summary back, recording why. */
export function restoreFullChecks(progress: Progress, reason: string): void {
  progress.skip = progress.skip.filter((s) => !RESTORED_STEPS.includes(s));
  progress.notes[SMALL_FULL_NOTE] = reason;
}

/**
 * The post-implement check (runner.ts, once the implement step finished): measure
 * the branch's diff against its base and restore the full checks when it is not
 * small. One time only; a failed measurement restores them too (when in doubt,
 * check). Returns the reason when it restored them. Mutates `progress`; the
 * caller saves it.
 */
export async function checkSmallDiff(
  progress: Progress,
  measure: () => Promise<ChangedFile[]>,
  limit: number = factoryRunSettings().smallItemLines
): Promise<string | null> {
  if (!onFastPath(progress) || progress.notes[SMALL_CHECKED_NOTE]) return null;
  let reason: string | null;
  try {
    reason = fullChecksReason(await measure(), limit);
  } catch (error) {
    reason = `the diff could not be measured (${(error as Error).message})`;
  }
  progress.notes[SMALL_CHECKED_NOTE] = '1';
  if (reason) restoreFullChecks(progress, reason);
  return reason;
}

/** What the board shows of a unit's size: small, and why it got the full checks back if it did. */
export function smallItemView(progress: Progress | null | undefined, intake: Pick<IntakeRecord, 'size' | 'mockupFirst'> | null, isTrack: boolean): {
  small: boolean;
  smallFullChecks: string | null;
} {
  if (isTrack) return { small: false, smallFullChecks: null };
  if (progress) return { small: isSmallRun(progress), smallFullChecks: isSmallRun(progress) ? (progress.notes[SMALL_FULL_NOTE] ?? null) : null };
  // Not run yet: what its run would start as.
  return { small: initialSkip({ isTrack }, intake).length > 0, smallFullChecks: null };
}
