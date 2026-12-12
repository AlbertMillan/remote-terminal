import { html, type SafeHtml } from './html-utils.js';
import { claimStatus } from './factory-claims.js';
import type { FactoryStepCounts, FactoryUnitSummary } from '../shared/protocol.js';

/**
 * Where a unit is, as the board v2 cards and the drawer's stepper show it
 * (project/factory-board-v2.md): its column, its status dot and line, and its
 * workflow's steps. The steps come from the server (`workflowSteps`, from its
 * template in factory/templates.ts), never a copy here, which would drift.
 */

/** Steps that run only on a condition: before the current step with no run, they were skipped. */
const CONDITIONAL = new Set(['mockup', 'fix', 'review-fix', 'next-feature']);
/** Steps no agent runs: the project's checks and the merge queue. */
const NO_AGENT = new Set(['verify', 'merge']);
/** Hidden from the bar and the stepper: a bookkeeping step with no work of its own. */
const HIDDEN = new Set(['next-feature']);

export type BoardColumn = 'triage' | 'ready' | 'progress' | 'review' | 'merging' | 'done';

export const BOARD_COLUMNS: { id: BoardColumn; label: string }[] = [
  { id: 'triage', label: 'Triage' },
  { id: 'ready', label: 'Ready' },
  { id: 'progress', label: 'In progress' },
  { id: 'review', label: 'Review' },
  { id: 'merging', label: 'Merging' },
  { id: 'done', label: 'Done' },
];

/**
 * The column a unit's card sits in. Shaping is work in progress; anything else that
 * waits for you (a question, a park, an escalated review) is your call, in Review;
 * a parked merge stays in Merging, where its retry is.
 */
export function boardColumn(u: FactoryUnitSummary): BoardColumn {
  if (u.triage) return 'triage';
  if (u.column === 'done') return 'done';
  if (u.column === 'merging') return 'merging';
  if (u.needsYou) return 'review';
  if (u.column === 'intake' || u.column === 'running') return 'progress';
  return u.column;
}

/** The card's dot: working (green), queued (blue hollow), between steps (grey), your call (amber). */
export type CardState = 'working' | 'queued' | 'verify' | 'you' | 'merge' | 'done' | 'ready';

/**
 * The dot comes from the server's `runState` (factory/board-seats.ts: an agent holds a
 * seat, waits for one, or the unit is between runs); the column only settles what it
 * doesn't cover (done, merging, ready). runState is null only for a done unit.
 */
export function cardState(u: FactoryUnitSummary): CardState {
  if (u.column === 'done') return 'done';
  if (u.needsYou || u.runState === 'yourCall') return 'you';
  if (u.column === 'merging') return 'merge';
  if (u.column === 'ready') return 'ready';
  if (u.runState === 'working') return 'working';
  if (u.runState === 'queued') return 'queued';
  if (u.runState === 'between') return 'verify';
  return 'done';
}

/** "Working · features", "Queued #1 · review", "Between steps · verify", or why it is your call. */
export function cardHeadline(u: FactoryUnitSummary): string {
  const claimed = claimStatus(u);
  if (claimed) return claimed;
  if (u.held) return 'Held';
  const step = u.step ?? (u.column === 'intake' ? 'shape' : 'start');
  const pos = u.queuePos ? ` #${u.queuePos}` : '';
  switch (cardState(u)) {
    case 'working':
      return `Working · ${step}`;
    case 'queued':
      return `Queued${pos} · ${step}`;
    case 'verify':
      return `Between steps · ${step}`;
    case 'you':
      return youReason(u);
    case 'merge':
      return u.mergeStatus === 'parked' ? 'Merge parked' : 'Merge queue';
    case 'ready':
      if (u.waitsFor.length > 0) return `Waits for ${u.waitsFor.join(', ')}`;
      return u.queuePos ? `Ready · #${u.queuePos} for a seat` : 'Ready';
    case 'done':
      return 'Merged';
  }
}

/** Why a unit waits for you, in a few words: the first line of its reason, the step prefix dropped. */
export function youReason(u: FactoryUnitSummary): string {
  // An escalation joins its reasons with "; " (review-step.ts): the card names the first, the drawer all.
  const reasons = (u.reason ?? '').split('\n')[0].replace(/^review: (escalated: )?/, '').trim().split(/;\s+/).filter(Boolean);
  if (reasons.length > 0) {
    const line = `${reasons[0]}${reasons.length > 1 ? ` +${reasons.length - 1}` : ''}`;
    return line.charAt(0).toUpperCase() + line.slice(1);
  }
  return u.escalated ? 'Escalated to you' : `Waits for you at ${u.step ?? u.column}`;
}

/** "Sonnet" for `sonnet`: the model the current step runs on. */
export function modelLabel(tier: string | null): string | null {
  if (!tier) return null;
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

/**
 * The model a card leaves unsaid (project/factory-board-trims.md): Opus, what a run with
 * no tier gets from Claude Code on the plans the factory runs under, and the reviewer's
 * model (server factory/run-settings.ts REVIEWER_MODEL). A card names any other.
 */
export const DEFAULT_MODEL = 'opus';

export function isDefaultModel(tier: string | null): boolean {
  return !tier || tier === DEFAULT_MODEL;
}

/**
 * The model the unit's current step runs on: `runModel` where that step has its own
 * (the summary's Settings model, the reviewer's), else the unit's tier.
 * `?? null`: a server from before `runModel` sends none.
 */
export function unitModel(u: Pick<FactoryUnitSummary, 'runModel' | 'modelTier'>): string | null {
  return u.runModel ?? u.modelTier ?? null;
}

/** `next`: the current step while no agent runs it yet (queued for a seat, ready, merging). */
export type StepState = 'done' | 'now' | 'next' | 'you' | 'verify' | 'todo' | 'skipped' | 'back';

export interface StepView {
  id: string;
  state: StepState;
  /** Runs it made (from the metrics), 0 when unknown. */
  runs: number;
  /** Times it sent the work back (a check's `changes`). */
  sentBack: number;
}

/**
 * The unit's workflow, step by step. Without metrics (a card) a step before the
 * current one is done; with them (the drawer) a conditional step that never ran
 * was skipped, and a check that sent the work back is marked so.
 */
export function stepViews(u: FactoryUnitSummary, counts?: FactoryStepCounts[]): StepView[] {
  const steps = (u.workflowSteps ?? []).filter((s) => !HIDDEN.has(s));
  const byStep = new Map((counts ?? []).map((c) => [c.step, c]));
  const current = u.column === 'done' ? steps.length : currentIndex(u, steps);
  const state = cardState(u);
  return steps.map((id, i) => {
    const c = byStep.get(id);
    const runs = c?.runCount ?? 0;
    const sentBack = c?.sentBackCount ?? 0;
    let s: StepState;
    if (i < current) {
      if (counts && runs === 0 && CONDITIONAL.has(id)) s = 'skipped';
      else s = sentBack > 0 ? 'back' : 'done';
    } else if (i === current) {
      s = state === 'you' ? 'you' : state === 'verify' ? 'verify' : state === 'working' ? 'now' : 'next';
    } else s = 'todo';
    return { id, state: s, runs, sentBack };
  });
}

function currentIndex(u: FactoryUnitSummary, steps: string[]): number {
  if (u.column === 'merging') return steps.indexOf('merge');
  if (u.step === 'next-feature') return steps.indexOf('features');
  const at = u.step ? steps.indexOf(u.step) : -1;
  return at >= 0 ? at : 0;
}

/** The card's step bar: one segment per step, the current one in the card's colour. */
export function stepBar(u: FactoryUnitSummary): SafeHtml | '' {
  const views = stepViews(u);
  if (views.length === 0) return '';
  return html`<span class="fb-steps" aria-label="${stepBarLabel(views)}">${views.map(
    (v) => html`<i class="${v.state}" title="${v.id}"></i>`
  )}</span>`;
}

function stepBarLabel(views: StepView[]): string {
  const at = views.findIndex((v) => v.state !== 'done' && v.state !== 'skipped' && v.state !== 'back');
  return at < 0 ? 'all steps done' : `step ${at + 1} of ${views.length}: ${views[at].id}`;
}

/** Whether a step runs an agent (and so has a model and run counts). */
export function runsAgent(step: string): boolean {
  return !NO_AGENT.has(step) && step !== 'mockup';
}

/** What the card's copy icon copies: a loose item's feature id; a track's unit id and its feature ids. */
export function copyIdOf(u: FactoryUnitSummary): string {
  if (!u.isTrack) return u.featureIds[0] ?? u.unitId;
  return [u.unitId, ...u.featureIds].join(' ');
}
