import type { FactoryParkKind } from '../../shared/protocol.js';
import { getIntake, type ShapeQuestion } from './intake-store.js';
import { latestMergeFor, type MergeRecord } from './merge-queue-store.js';
import { MOCKUP_REVISIONS_MAX, readMockupState } from './mockup-files.js';
import { isFailureKind, openParkOf, type ParkRow } from './parks.js';
import { getRunState, type RunState } from './run-state.js';
import { unitOf, unitSessionHolder, type UnitOf } from './takeover.js';

/**
 * What can be done about a stopped unit now (project/factory-status-detail.md): the one
 * rule `factory status` lists as `actions` and the agent commands (`factory release |
 * approve | changes | retry | answer`, project/factory-agent-commands.md) check before
 * acting. A second copy of it would list an action the server then refuses.
 *
 * The board's own routes accept a little more than this (a release with no outcome on
 * any parked unit, an approval at any park at `review`), as they always did; those are
 * buttons the board never shows. What this lists, they accept: `takesOutcome()` below
 * is shared with them.
 */

export type UnitAction = 'release' | 'approve' | 'changes' | 'retry' | 'answer';

export const UNIT_ACTIONS: readonly UnitAction[] = ['release', 'approve', 'changes', 'retry', 'answer'];

/** Everything the rule reads about one unit, read once. */
export interface UnitStop {
  unit: UnitOf;
  state: RunState | null;
  /** The open park row, never a `blocker` wait; null when parked before the park history. */
  park: ParkRow | null;
  /** Its typed kind, from the park row only (never re-derived from the reason text). */
  kind: FactoryParkKind | null;
  /** Some item of the unit is parked. */
  parked: boolean;
  /** The step it is parked at: the run state's, or `merge` for a merge-queue park. */
  step: string | null;
  /** Handed to the merge queue: its entry, when there is one. */
  handedOff: boolean;
  merge: MergeRecord | null;
  /** The terminal session holding it, if any. */
  holder: string | null;
  /** Shaping's question is waiting for an answer. */
  questionPending: boolean;
  /** The item has a shaping question at all (answered or not). */
  hasQuestion: boolean;
  /** That question, as `factory status` lists it; null for a track or an item with none. */
  question: ShapeQuestion | null;
  mockup: { ready: boolean; revisions: number } | null;
}

/** The facts for the unit `featureId` belongs to; null when the factory has no such item. */
export function unitStop(projectCwd: string, featureId: string): UnitStop | null {
  const unit = unitOf(projectCwd, featureId);
  if (!unit) return null;
  const state = getRunState(projectCwd, unit.unitId);
  const row = openParkOf(projectCwd, unit.unitId);
  const park = row && row.kind !== 'blocker' ? row : null;
  const parked = unit.items.some((i) => i.status === 'parked');
  const handedOff = !!state?.handedOffAt;
  const merge = handedOff && state?.branch ? latestMergeFor(projectCwd, state.branch) : null;
  const intake = unit.isTrack ? null : getIntake(projectCwd, unit.lead.featureId);
  const step = handedOff ? 'merge' : (state?.progress.parked ?? null);
  const mockupState = state && step === 'mockup' ? readMockupState(state.progress) : null;
  return {
    unit,
    state,
    park,
    kind: park?.kind ?? null,
    parked,
    step,
    handedOff,
    merge,
    holder: unitSessionHolder(unit),
    questionPending: !!intake?.question && !intake.answer,
    hasQuestion: !!intake?.question,
    question: intake?.question ?? null,
    mockup: mockupState ? { ready: mockupState.ready, revisions: mockupState.revisions } : null,
  };
}

/**
 * Whether a parked step takes an outcome (`approved`, `changes`): a review, and a
 * mockup's approval. The board's release route and this rule both ask it.
 */
export function takesOutcome(parkedAt: string | null | undefined, outcome: string): boolean {
  return parkedAt === 'review' || (parkedAt === 'mockup' && outcome === 'approved');
}

/** Kinds released for another round (or, for `report-gate`, to merge anyway). */
const RELEASED: ReadonlySet<FactoryParkKind> = new Set(['stuck', 'loop-cap', 'runaway', 'report-gate', 'verify-failed', 'dirty-worktree', 'other']);

/**
 * Whether the unit's parked merge entry can go back to its builder with a note
 * (unit-commands.ts sendBackMerge): the queue's verify failed on it. Judged on the
 * park's typed kind and step only, never the reason text, and whether or not that run
 * merged the base in (a retried entry may already hold it). A conflict or any other
 * merge park, and an entry not parked, is not; nor is a unit whose workflow has no
 * review and review-fix to send it back to.
 */
export function canSendBack(stop: UnitStop): boolean {
  const steps = stop.unit.template?.steps ?? [];
  return (
    steps.some((s) => s.id === 'review') &&
    steps.some((s) => s.id === 'review-fix') &&
    stop.parked &&
    !stop.holder &&
    stop.handedOff &&
    stop.merge?.status === 'parked' &&
    stop.merge.kind !== 'session-land' &&
    stop.park?.kind === 'verify-failed' &&
    stop.park.step === 'merge'
  );
}

/** The commands that would be accepted now, in a fixed order; empty when none would. */
export function unitActions(stop: UnitStop): UnitAction[] {
  if (!stop.parked || stop.holder) return [];
  const { kind, step } = stop;
  // Parked by the merge queue: the unit is handed off, so it runs again only as a merge,
  // or, when the queue's verify failed, back at its builder with a note (both verbs).
  if (stop.handedOff) {
    if (stop.merge?.status !== 'parked') return [];
    return canSendBack(stop) ? ['release', 'changes', 'retry'] : ['retry'];
  }
  if (kind && isFailureKind(kind)) return ['retry'];
  const out = new Set<UnitAction>();
  if (step === 'review' && (kind === null || kind === 'review-escalated' || kind === 'review-waiting' || kind === 'stuck')) {
    out.add('approve');
    out.add('changes');
    if (kind === 'stuck') out.add('release');
  } else if (step === 'mockup' && (kind === null || kind === 'mockup')) {
    if (stop.mockup?.ready) {
      out.add('approve');
      if (stop.mockup.revisions < MOCKUP_REVISIONS_MAX) out.add('changes');
    } else {
      // The run wrote no page: another round builds one.
      out.add('release');
    }
  } else if (kind === 'question' || (kind === null && stop.hasQuestion)) {
    if (stop.hasQuestion) out.add('answer');
    // An invalid shaping reply, or one after the answer: another round of shaping.
    if (!stop.questionPending) out.add('release');
  } else if (kind === null || RELEASED.has(kind)) {
    out.add('release');
  }
  return UNIT_ACTIONS.filter((a) => out.has(a));
}

const ACTION_WORDS: Record<UnitAction, string> = {
  release: 'release it',
  approve: 'approve it',
  changes: 'send changes',
  retry: 'retry it',
  answer: 'answer it',
};

/** A verify-failed merge park's two ways on (canSendBack): `release` and `changes` are one send-back. */
export const SEND_BACK_CHOICES = 'retry it, or send it back to the builder with a note (release or changes --note "…")';

/** What the unit waits on, in a few words: "waits on a mockup". */
function waitsOn(stop: UnitStop): string {
  if (stop.holder) return `is held by the terminal session ${stop.holder}; it must return it to the factory first`;
  if (stop.handedOff) {
    if (canSendBack(stop)) return "is parked in the merge queue with the project's checks failing";
    return stop.merge?.status === 'parked' ? 'is parked in the merge queue' : `is in the merge queue (${stop.merge?.status ?? 'handed off'})`;
  }
  if (!stop.parked) {
    const status = stop.unit.items[0]?.status ?? stop.unit.lead.status;
    return status === 'in_progress' ? 'is running, not stopped' : `is not stopped (${status})`;
  }
  const kind = stop.kind;
  if (kind && isFailureKind(kind)) return `stopped on a failed ${stop.step ?? 'setup'} (${kind})`;
  if (stop.step === 'mockup') {
    if (!stop.mockup?.ready) return 'waits on a mockup that was never written';
    return stop.mockup.revisions >= MOCKUP_REVISIONS_MAX ? `waits on a mockup already revised ${MOCKUP_REVISIONS_MAX} times` : 'waits on a mockup';
  }
  if (stop.questionPending) return 'waits on a shaping question';
  switch (kind) {
    case 'stuck':
      return `is stuck at ${stop.step ?? 'a check'}`;
    case 'loop-cap':
      return 'hit its fix-loop cap';
    case 'verify-failed':
      return "hit its fix-loop cap with the project's checks failing";
    case 'runaway':
      return 'was stopped by the runaway guard';
    case 'report-gate':
      return 'is held before its merge by its build report';
    case 'dirty-worktree':
      return 'waits on uncommitted changes in its track worktree';
    case 'review-escalated':
    case 'review-waiting':
      return 'waits on a review';
    default:
      return stop.step === 'review' ? 'waits on a review' : `is parked at ${stop.step ?? 'setup'}`;
  }
}

/** "a", "a, or b", "a, b, or c". */
function orList(words: string[]): string {
  return words.length <= 2 ? words.join(', or ') : `${words.slice(0, -1).join(', ')}, or ${words[words.length - 1]}`;
}

/** The refusal for an action the unit does not take now, naming the ones it does. */
export function actionRefusal(stop: UnitStop, featureId: string): string {
  const name = stop.unit.isTrack ? `"${stop.unit.lead.trackName}" (${stop.unit.unitId})` : featureId;
  const actions = unitActions(stop);
  const next =
    actions.length === 0
      ? 'nothing can be done about it from here'
      : canSendBack(stop)
        ? SEND_BACK_CHOICES
        : orList(actions.map((a) => ACTION_WORDS[a]));
  return `${name} ${waitsOn(stop)}: ${next}`;
}
