import { getConfig } from '../config.js';

/**
 * Settings → Factory keys about how a unit's agent runs are made
 * (project/factory-fresh-handoffs.md, project/factory-context-controls.md), kept
 * in config `factory.runs` and read on every use, so a change applies to the
 * next run without a restart.
 */

/** The models the summary may run on: the tiers a unit can be sent with. */
export const SUMMARY_MODELS = ['haiku', 'sonnet', 'opus'] as const;
export type SummaryModel = (typeof SUMMARY_MODELS)[number];

/**
 * What `contextCap` may be set to. 100k is the CLI's own floor for
 * `--autocompact`; 0 passes no cap, leaving the CLI's default (compaction near
 * the model's whole window: ~967k on a 1M model).
 */
export const CONTEXT_CAP_RANGE = { min: 100_000, max: 1_000_000 } as const;

export interface FactoryRunSettings {
  /**
   * The model the summary page is written on. It runs fresh from the diff and the
   * specs, so it needs no strong model's memory of the build: Sonnet by default.
   */
  summaryModel: SummaryModel;
  /**
   * Tokens of context a factory run may grow to before Claude Code compacts it
   * (`claude -p --autocompact`); 0 = no cap. No factory session compacted on
   * 28–29 Nov and one run peaked at 701k, re-read on every turn.
   */
  contextCap: number;
  /**
   * A work step's run killed at the step timeout is resumed at once, its cache
   * still warm, up to this many times (each piece gets the whole timeout) before
   * the unit parks; 0 parks at the first kill. Parked, a release came hours later
   * and resumed cold: all five first Rust feature runs were killed at 20:00 and
   * resumed ~8 h later.
   */
  timeoutContinuations: number;
  /**
   * The small-item fast path (small-item.ts): a loose item intake (or the sender)
   * sized small skips shape, self-review and summary. Off, every item runs the full
   * path, a `--small` override included.
   */
  smallItems: boolean;
  /**
   * A small item whose real diff after implement passes this many changed lines
   * (review-step.ts's counter: tests, lockfiles and generated files excluded) gets
   * self-review and summary back.
   */
  smallItemLines: number;
  /**
   * Park a unit as stuck, the file named, once one file had findings in
   * `stuckByFileRounds` check rounds running (check-results.ts `stuckFile`), instead
   * of looping to the fix cap: one file once took 18 findings over 7 checks.
   */
  stuckByFile: boolean;
  stuckByFileRounds: number;
}

export const CONTINUATIONS_RANGE = { min: 0, max: 5 } as const;
export const SMALL_ITEM_LINES_RANGE = { min: 10, max: 5000 } as const;
/** From 2: one round of findings is what a check is for. */
export const STUCK_ROUNDS_RANGE = { min: 2, max: 10 } as const;

export const DEFAULT_RUN_SETTINGS: FactoryRunSettings = {
  summaryModel: 'sonnet',
  contextCap: 300_000,
  timeoutContinuations: 2,
  smallItems: true,
  smallItemLines: 300,
  stuckByFile: true,
  stuckByFileRounds: 3,
};

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const wholeIn = (range: { min: number; max: number }) => (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= range.min && v <= range.max;
const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean';
const wholeError = (key: string, range: { min: number; max: number }) => `${key} must be a whole number from ${range.min} to ${range.max}`;

type RunChecks = { [K in keyof FactoryRunSettings]: { ok: (v: unknown) => v is FactoryRunSettings[K]; error: string } };

/** Each key's check and the message Settings → Factory refuses a bad value with; config reads fall back to the default instead. */
const RUN_CHECKS: RunChecks = {
  summaryModel: {
    ok: (v): v is SummaryModel => (SUMMARY_MODELS as readonly unknown[]).includes(v),
    error: `summaryModel must be one of ${SUMMARY_MODELS.join(', ')}`,
  },
  contextCap: {
    ok: (v): v is number => v === 0 || wholeIn(CONTEXT_CAP_RANGE)(v),
    error: `contextCap must be 0 (no cap) or a whole number of tokens from ${CONTEXT_CAP_RANGE.min} to ${CONTEXT_CAP_RANGE.max}`,
  },
  timeoutContinuations: { ok: wholeIn(CONTINUATIONS_RANGE), error: wholeError('timeoutContinuations', CONTINUATIONS_RANGE) },
  smallItems: { ok: isBoolean, error: 'smallItems must be true or false' },
  smallItemLines: { ok: wholeIn(SMALL_ITEM_LINES_RANGE), error: wholeError('smallItemLines', SMALL_ITEM_LINES_RANGE) },
  stuckByFile: { ok: isBoolean, error: 'stuckByFile must be true or false' },
  stuckByFileRounds: { ok: wholeIn(STUCK_ROUNDS_RANGE), error: wholeError('stuckByFileRounds', STUCK_ROUNDS_RANGE) },
};

/** The run keys, in the order a patch is checked (the first bad one is the one named). */
export const RUN_KEYS = Object.keys(RUN_CHECKS) as (keyof FactoryRunSettings)[];

/** The reviewer agent's model (review-step.ts), whatever the unit's tier. Here so the board can name it without importing the step. */
export const REVIEWER_MODEL = 'opus';

/**
 * The model a unit's run at `step` is made on when it is not the unit's own tier:
 * the summary on Settings → Factory's summary model (steps.ts), the reviewer on
 * REVIEWER_MODEL. Null for every other step: those run on the tier. The board's
 * model chip reads it (`FactoryUnitSummary.runModel`), so keep it in step with the
 * `model:` each of those steps passes to `ctx.agent()`.
 */
export function stepModel(step: string | null, settings: FactoryRunSettings = factoryRunSettings()): string | null {
  if (step === 'summary') return settings.summaryModel;
  if (step === 'review') return REVIEWER_MODEL;
  return null;
}

/** The run settings in force (config `factory.runs`), bad values replaced by their defaults. */
export function factoryRunSettings(raw: unknown = getConfig().factory?.runs): FactoryRunSettings {
  const r = isObject(raw) ? raw : {};
  const out: Record<string, unknown> = { ...DEFAULT_RUN_SETTINGS };
  for (const key of RUN_KEYS) if (RUN_CHECKS[key].ok(r[key])) out[key] = r[key];
  return out as unknown as FactoryRunSettings;
}

/** A checked patch of the run keys `body` sends, or the first bad value's message. Every key is checked before any is kept. */
export function checkRunsPatch(body: Record<string, unknown>): { patch: Partial<FactoryRunSettings> } | { error: string } {
  const patch: Record<string, unknown> = {};
  for (const key of RUN_KEYS) {
    if (body[key] === undefined) continue;
    if (!RUN_CHECKS[key].ok(body[key])) return { error: RUN_CHECKS[key].error };
    patch[key] = body[key];
  }
  return { patch: patch as Partial<FactoryRunSettings> };
}
