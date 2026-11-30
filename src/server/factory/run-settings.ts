import { getConfig } from '../config.js';

/**
 * Settings → Factory keys about how a unit's agent runs are made
 * (project/factory-fresh-handoffs.md), kept in config `factory.runs` and read on
 * every use, so a change applies to the next run without a restart.
 */

/** The models the summary may run on: the tiers a unit can be sent with. */
export const SUMMARY_MODELS = ['haiku', 'sonnet', 'opus'] as const;
export type SummaryModel = (typeof SUMMARY_MODELS)[number];

export interface FactoryRunSettings {
  /**
   * The model the summary page is written on. It runs fresh from the diff and the
   * specs, so it needs no strong model's memory of the build: Sonnet by default.
   */
  summaryModel: SummaryModel;
}

export const DEFAULT_RUN_SETTINGS: FactoryRunSettings = { summaryModel: 'sonnet' };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export const isSummaryModel = (v: unknown): v is SummaryModel => (SUMMARY_MODELS as readonly unknown[]).includes(v);

/** The run settings in force (config `factory.runs`), bad values replaced by their defaults. */
export function factoryRunSettings(raw: unknown = getConfig().factory?.runs): FactoryRunSettings {
  const r = isObject(raw) ? raw : {};
  return { summaryModel: isSummaryModel(r.summaryModel) ? r.summaryModel : DEFAULT_RUN_SETTINGS.summaryModel };
}
