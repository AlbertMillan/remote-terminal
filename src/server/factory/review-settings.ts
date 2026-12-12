import type { FastifyInstance } from 'fastify';
import { getConfig, setFactoryConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';
import { isAllowedWebSocketOrigin } from '../websocket/origin.js';
import { extractIpFromRequest, verifyTailscaleConnection } from '../auth/tailscale.js';
import { checkLimitsPatch, factoryLimits, LIMIT_RANGES, type FactoryLimits } from './limits.js';
import { FIX_LOOP_MAX } from './templates.js';
import {
  CONTEXT_CAP_RANGE,
  CONTINUATIONS_RANGE,
  factoryRunSettings,
  isContextCap,
  isContinuations,
  isSmallItemLines,
  isStuckRounds,
  isSummaryModel,
  SMALL_ITEM_LINES_RANGE,
  STUCK_ROUNDS_RANGE,
  SUMMARY_MODELS,
  type FactoryRunSettings,
} from './run-settings.js';
import { checkSeatsPatch, factorySeatSettings, SEATS_RANGE, type FactorySeatSettings } from './seats.js';
import { refillSeats } from '../agent/claude-run.js';
import { REVIEW_GRANULARITIES, type ReviewGranularity } from './types.js';

const logger = createLogger('factory-settings');

/**
 * Settings → Factory (project/code-factory.md, "The review gate is an agent by
 * default, configurable"; project/factory-track-lanes.md for limits and lanes).
 * Kept in the server's config (`factory.review`, `factory.limits`,
 * `factory.lanes`, `factory.runs` in run-settings.ts), like Settings → Sessions, and read on every use, so a change
 * applies to the next review or dispatch pass without a restart.
 */

/** Who decides a unit's review: the reviewer agent, the agent with escalation rules, or the user. */
export type ReviewMode = 'agent' | 'agent-escalate' | 'me';

export const REVIEW_MODES: readonly ReviewMode[] = ['agent', 'agent-escalate', 'me'];

/** The escalation rules, each a switch. Only applied in `agent-escalate` mode. */
export interface EscalationRules {
  /** Touches auth/, the access gate, accounts or migrations (src/server/db/schema.ts). */
  sensitivePaths: boolean;
  /** Changes more than `largeDiffLines` lines, tests, lockfiles and generated files excluded. */
  largeDiff: boolean;
  /** The unit needed the full fix-loop count before the reviewer approved it. */
  fixLoops: boolean;
  /** The summary lists assumptions the unit made instead of asking. */
  assumptions: boolean;
  /** A package.json gains a dependency. */
  newDependency: boolean;
}

export type RuleKey = keyof EscalationRules;

export const RULE_KEYS: readonly RuleKey[] = ['sensitivePaths', 'largeDiff', 'fixLoops', 'assumptions', 'newDependency'];

export interface FactoryReviewSettings {
  mode: ReviewMode;
  rules: EscalationRules;
  largeDiffLines: number;
  granularity: ReviewGranularity;
}

export const LARGE_DIFF_RANGE = { min: 50, max: 100_000 } as const;

export const DEFAULT_REVIEW_SETTINGS: FactoryReviewSettings = {
  mode: 'agent-escalate',
  rules: { sensitivePaths: true, largeDiff: true, fixLoops: true, assumptions: true, newDependency: false },
  largeDiffLines: 600,
  granularity: 'track',
};

/**
 * How a track sent to the factory is split (project/factory-track-lanes.md):
 * `auto` splits unlinked feature groups into lanes on send, `never` keeps every
 * track one agent.
 */
export type SplitLanes = 'auto' | 'never';
export const SPLIT_MODES: readonly SplitLanes[] = ['auto', 'never'];

/**
 * The review of a whole track once its lanes have merged: `agent` follows the
 * review mode above (so with the reviewer agent it reaches you only on an
 * escalation), `me` waits for you, `skip` goes straight to Land.
 */
export type TrackReviewMode = 'agent' | 'me' | 'skip';
export const TRACK_REVIEW_MODES: readonly TrackReviewMode[] = ['agent', 'me', 'skip'];

export interface FactoryLaneSettings {
  split: SplitLanes;
  trackReview: TrackReviewMode;
}

export const DEFAULT_LANE_SETTINGS: FactoryLaneSettings = { split: 'auto', trackReview: 'agent' };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const isLines = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= LARGE_DIFF_RANGE.min && v <= LARGE_DIFF_RANGE.max;

/**
 * The settings in force: what config.json holds, each unusable value (a
 * hand-edited typo) replaced by its default rather than failing the review.
 */
export function factoryReviewSettings(raw: unknown = getConfig().factory?.review): FactoryReviewSettings {
  const d = DEFAULT_REVIEW_SETTINGS;
  const r = isObject(raw) ? raw : {};
  const rules = isObject(r.rules) ? r.rules : {};
  return {
    mode: (REVIEW_MODES as readonly unknown[]).includes(r.mode) ? (r.mode as ReviewMode) : d.mode,
    rules: Object.fromEntries(
      RULE_KEYS.map((k) => [k, typeof rules[k] === 'boolean' ? rules[k] : d.rules[k]])
    ) as unknown as EscalationRules,
    largeDiffLines: isLines(r.largeDiffLines) ? r.largeDiffLines : d.largeDiffLines,
    granularity: (REVIEW_GRANULARITIES as readonly unknown[]).includes(r.granularity)
      ? (r.granularity as ReviewGranularity)
      : d.granularity,
  };
}

/** The lane settings in force (config `factory.lanes`), bad values replaced by their defaults. */
export function factoryLaneSettings(raw: unknown = getConfig().factory?.lanes): FactoryLaneSettings {
  const d = DEFAULT_LANE_SETTINGS;
  const r = isObject(raw) ? raw : {};
  return {
    split: (SPLIT_MODES as readonly unknown[]).includes(r.split) ? (r.split as SplitLanes) : d.split,
    trackReview: (TRACK_REVIEW_MODES as readonly unknown[]).includes(r.trackReview) ? (r.trackReview as TrackReviewMode) : d.trackReview,
  };
}

export interface SettingsPatch {
  review: Partial<FactoryReviewSettings>;
  limits: Partial<FactoryLimits>;
  lanes: Partial<FactoryLaneSettings>;
  runs: Partial<FactoryRunSettings>;
  seats: Partial<FactorySeatSettings>;
}

/**
 * A checked patch of every Settings → Factory key (review keys at the top level,
 * `limits`, `split`, `trackReview`), or why the body is refused. Every key is
 * checked before any is kept, so a refused body changes nothing.
 */
export function checkSettingsPatch(body: unknown): { patch: SettingsPatch } | { error: string } {
  if (!isObject(body)) return { error: 'Send a JSON object' };
  const { limits, split, trackReview, summaryModel, contextCap, timeoutContinuations, smallItems, smallItemLines, stuckByFile, stuckByFileRounds, seats, ...rest } = body;
  const patch: SettingsPatch = { review: {}, limits: {}, lanes: {}, runs: {}, seats: {} };
  if (Object.keys(rest).length > 0) {
    const review = checkReviewPatch(rest);
    if ('error' in review) return review;
    patch.review = review.patch;
  }
  if (limits !== undefined) {
    const checked = checkLimitsPatch(limits);
    if ('error' in checked) return checked;
    patch.limits = checked.patch;
  }
  if (split !== undefined) {
    if (!(SPLIT_MODES as readonly unknown[]).includes(split)) return { error: `split must be one of ${SPLIT_MODES.join(', ')}` };
    patch.lanes.split = split as SplitLanes;
  }
  if (trackReview !== undefined) {
    if (!(TRACK_REVIEW_MODES as readonly unknown[]).includes(trackReview)) {
      return { error: `trackReview must be one of ${TRACK_REVIEW_MODES.join(', ')}` };
    }
    patch.lanes.trackReview = trackReview as TrackReviewMode;
  }
  if (summaryModel !== undefined) {
    if (!isSummaryModel(summaryModel)) return { error: `summaryModel must be one of ${SUMMARY_MODELS.join(', ')}` };
    patch.runs.summaryModel = summaryModel;
  }
  if (contextCap !== undefined) {
    if (!isContextCap(contextCap)) {
      return { error: `contextCap must be 0 (no cap) or a whole number of tokens from ${CONTEXT_CAP_RANGE.min} to ${CONTEXT_CAP_RANGE.max}` };
    }
    patch.runs.contextCap = contextCap;
  }
  if (timeoutContinuations !== undefined) {
    if (!isContinuations(timeoutContinuations)) {
      return { error: `timeoutContinuations must be a whole number from ${CONTINUATIONS_RANGE.min} to ${CONTINUATIONS_RANGE.max}` };
    }
    patch.runs.timeoutContinuations = timeoutContinuations;
  }
  if (smallItems !== undefined) {
    if (typeof smallItems !== 'boolean') return { error: 'smallItems must be true or false' };
    patch.runs.smallItems = smallItems;
  }
  if (smallItemLines !== undefined) {
    if (!isSmallItemLines(smallItemLines)) {
      return { error: `smallItemLines must be a whole number from ${SMALL_ITEM_LINES_RANGE.min} to ${SMALL_ITEM_LINES_RANGE.max}` };
    }
    patch.runs.smallItemLines = smallItemLines;
  }
  if (stuckByFile !== undefined) {
    if (typeof stuckByFile !== 'boolean') return { error: 'stuckByFile must be true or false' };
    patch.runs.stuckByFile = stuckByFile;
  }
  if (stuckByFileRounds !== undefined) {
    if (!isStuckRounds(stuckByFileRounds)) {
      return { error: `stuckByFileRounds must be a whole number from ${STUCK_ROUNDS_RANGE.min} to ${STUCK_ROUNDS_RANGE.max}` };
    }
    patch.runs.stuckByFileRounds = stuckByFileRounds;
  }
  if (seats !== undefined) {
    const checked = checkSeatsPatch(seats);
    if ('error' in checked) return checked;
    patch.seats = checked.patch;
  }
  const count =
    Object.keys(patch.review).length +
    Object.keys(patch.limits).length +
    Object.keys(patch.lanes).length +
    Object.keys(patch.runs).length +
    Object.keys(patch.seats).length;
  if (count === 0) {
    return {
      error:
        'Nothing to change: send mode, rules, largeDiffLines, granularity, limits, split, trackReview, summaryModel, contextCap, timeoutContinuations, smallItems, smallItemLines, stuckByFile, stuckByFileRounds or seats',
    };
  }
  return { patch };
}

/** A checked patch of the review keys, or why the body is refused. Every key is checked before any is kept. */
export function checkReviewPatch(body: unknown): { patch: Partial<FactoryReviewSettings> } | { error: string } {
  if (!isObject(body)) return { error: 'Send a JSON object' };
  const patch: Partial<FactoryReviewSettings> = {};
  if ('mode' in body) {
    if (!(REVIEW_MODES as readonly unknown[]).includes(body.mode)) return { error: `mode must be one of ${REVIEW_MODES.join(', ')}` };
    patch.mode = body.mode as ReviewMode;
  }
  if ('granularity' in body) {
    if (!(REVIEW_GRANULARITIES as readonly unknown[]).includes(body.granularity)) {
      return { error: `granularity must be one of ${REVIEW_GRANULARITIES.join(', ')}` };
    }
    patch.granularity = body.granularity as ReviewGranularity;
  }
  if ('largeDiffLines' in body) {
    if (!isLines(body.largeDiffLines)) {
      return { error: `The diff size must be a whole number from ${LARGE_DIFF_RANGE.min} to ${LARGE_DIFF_RANGE.max}` };
    }
    patch.largeDiffLines = body.largeDiffLines;
  }
  if ('rules' in body) {
    if (!isObject(body.rules)) return { error: 'rules must be an object' };
    const rules: Partial<EscalationRules> = {};
    for (const [key, value] of Object.entries(body.rules)) {
      if (!(RULE_KEYS as readonly string[]).includes(key)) return { error: `Unknown rule ${key}` };
      if (typeof value !== 'boolean') return { error: `Rule ${key} must be true or false` };
      rules[key as RuleKey] = value;
    }
    // Merged over the rules in force: a client sending one switch keeps the others.
    patch.rules = { ...factoryReviewSettings().rules, ...rules };
  }
  if (Object.keys(patch).length === 0) return { error: 'Nothing to change: send mode, rules, largeDiffLines or granularity' };
  return { patch };
}

export interface FactorySettingsView extends FactoryReviewSettings, FactoryLaneSettings, FactoryRunSettings {
  largeDiffRange: { min: number; max: number };
  /** What `contextCap` may be set to, besides 0 (no cap). */
  contextCapRange: { min: number; max: number };
  continuationsRange: { min: number; max: number };
  smallItemLinesRange: { min: number; max: number };
  stuckByFileRoundsRange: { min: number; max: number };
  fixLoopMax: number;
  /** The engine's dispatch limits in force (limits.ts). */
  limits: FactoryLimits;
  /** What each limit may be set to. */
  limitRanges: Record<keyof FactoryLimits, { min: number; max: number }>;
  /** Seats and Back-to-back (seats.ts). */
  seats: FactorySeatSettings;
  seatsRange: { min: number; max: number };
}

export interface FactorySettingsDeps {
  verify?: (ip: string) => Promise<unknown>;
}

export function registerFactorySettingsRoutes(app: FastifyInstance, deps: FactorySettingsDeps = {}): void {
  const verify = deps.verify ?? verifyTailscaleConnection;
  const view = (): FactorySettingsView => ({
    ...factoryReviewSettings(),
    ...factoryLaneSettings(),
    ...factoryRunSettings(),
    largeDiffRange: { ...LARGE_DIFF_RANGE },
    contextCapRange: { ...CONTEXT_CAP_RANGE },
    continuationsRange: { ...CONTINUATIONS_RANGE },
    smallItemLinesRange: { ...SMALL_ITEM_LINES_RANGE },
    stuckByFileRoundsRange: { ...STUCK_ROUNDS_RANGE },
    fixLoopMax: FIX_LOOP_MAX,
    limits: factoryLimits(),
    limitRanges: Object.fromEntries(Object.entries(LIMIT_RANGES).map(([k, r]) => [k, { ...r }])) as FactorySettingsView['limitRanges'],
    seats: factorySeatSettings(),
    seatsRange: { ...SEATS_RANGE },
  });

  app.get('/api/factory/settings', async () => view());

  app.put<{ Body?: unknown }>('/api/factory/settings', async (request, reply) => {
    // Writes the config file: the same checks as the session limits (server-settings.ts).
    if (!isAllowedWebSocketOrigin(request.headers.origin, request.headers.host)) {
      logger.warn({ origin: request.headers.origin }, 'factory settings write rejected: cross-origin');
      return reply.status(403).send({ error: 'Cross-origin request refused' });
    }
    if (!(await verify(extractIpFromRequest(request)))) {
      return reply.status(403).send({ error: 'Not authorized' });
    }
    const checked = checkSettingsPatch(request.body ?? {});
    if ('error' in checked) return reply.status(400).send({ error: checked.error });
    try {
      const { review, limits, lanes, runs, seats } = checked.patch;
      if (Object.keys(review).length > 0) setFactoryConfig('review', review as Record<string, unknown>);
      if (Object.keys(limits).length > 0) setFactoryConfig('limits', limits as Record<string, unknown>);
      if (Object.keys(lanes).length > 0) setFactoryConfig('lanes', lanes as Record<string, unknown>);
      if (Object.keys(runs).length > 0) setFactoryConfig('runs', runs as Record<string, unknown>);
      if (Object.keys(seats).length > 0) {
        setFactoryConfig('seats', seats as Record<string, unknown>);
        // A raised Seats admits the agents waiting now, not one per finished run.
        refillSeats();
      }
    } catch (error) {
      logger.error({ error: error instanceof Error ? error.message : String(error) }, 'could not save the factory settings');
      // Generic: the message can name the config path and quote part of the file.
      return reply.status(500).send({ error: 'Could not save the factory settings; the server log has the reason.' });
    }
    return view();
  });
}
