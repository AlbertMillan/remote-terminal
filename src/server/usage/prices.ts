/**
 * API list prices, per million tokens, for pricing the usage ledger.
 *
 * Transcripts carry tokens and never dollars, so cost is ours to compute. It is
 * an ESTIMATE at list price: these runs bill against the Pro/Max subscription,
 * and the UI labels the figure that way.
 *
 * Cache writes are priced by TTL — 1.25x input for 5 minutes, 2x for one hour —
 * and Claude Code writes mostly 1-hour cache, so collapsing the two would
 * under-price nearly every session. Cache reads are 0.1x input except where a
 * model publishes its own rate.
 *
 * Verified 2026-09-24 against a real `claude -p` envelope: the ledger's figure
 * for a Haiku session matched `total_cost_usd` to the last digit. Source:
 * Anthropic's published pricing. Update the table when a model ships; an id not
 * listed here prices as unknown (null), never as free.
 */

export interface ModelRates {
  input: number;
  output: number;
  /** Per-MTok cache-read rate, when the model publishes one other than 0.1x input. */
  cacheRead?: number;
  /** Multiplier for `speed: "fast"` responses. */
  fast?: number;
  /**
   * Rates for a request whose prompt (input + cache read + cache writes) is over
   * LONG_PROMPT_TOKENS, for a model that prices long prompts apart. Decided per
   * request, so the ledger groups messages by it before summing (`isLongPrompt`,
   * and `LONG_PROMPT_SQL` in usage/store.ts).
   */
  longPrompt?: { input: number; output: number };
}

/**
 * Where long-prompt rates start. One threshold for every model that has them
 * (Haiku 5.5 today); a model with another threshold needs its own here and in
 * the ledger's grouping.
 */
export const LONG_PROMPT_TOKENS = 100_000;

/** Keyed by the model id's family prefix; dated snapshots match by prefix. */
const RATES: Record<string, ModelRates> = {
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-mythos-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-mythos-5': { input: 10, output: 50, cacheRead: 1 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, fast: 2 },
  'claude-opus-5': { input: 5, output: 25, fast: 2 },
  'claude-opus-4-8': { input: 5, output: 25, fast: 2 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  // $0.10 / $0.50 for prompts up to 100K tokens, $0.50 / $2.50 beyond; no
  // published cache-read rate, so 0.1x input. Without this entry every Haiku
  // factory run priced as unknown and the board read $0.
  'claude-haiku-5-5': { input: 0.1, output: 0.5, longPrompt: { input: 0.5, output: 2.5 } },
  'claude-haiku-4-5': { input: 1, output: 5 },
};

/** Longest prefix first, so `claude-opus-5-5` is never priced as `claude-opus-5`. */
const PREFIXES = Object.keys(RATES).sort((a, b) => b.length - a.length);

export function ratesFor(model: string): ModelRates | null {
  const id = model.toLowerCase();
  const prefix = PREFIXES.find((p) => id === p || id.startsWith(`${p}-`));
  return prefix ? RATES[prefix] : null;
}

export interface PricedTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
}

/** Whether one request's prompt is past LONG_PROMPT_TOKENS (its output does not count). */
export function isLongPrompt(t: PricedTokens): boolean {
  return t.inputTokens + t.cacheReadTokens + t.cacheWrite5mTokens + t.cacheWrite1hTokens > LONG_PROMPT_TOKENS;
}

/**
 * List-price cost of one bucket of tokens, or null for a model we cannot price.
 * `longPrompt`: every request in the bucket had a prompt past LONG_PROMPT_TOKENS
 * (ignored for a model without long-prompt rates).
 */
export function priceTokens(model: string, t: PricedTokens, speed?: string | null, longPrompt = false): number | null {
  const base = ratesFor(model);
  if (!base) return null;
  const rates = longPrompt && base.longPrompt ? { ...base, ...base.longPrompt } : base;
  // A published cache-read rate is for the base tier; a long prompt's derives from its input.
  const read = (rates === base ? rates.cacheRead : undefined) ?? rates.input * 0.1;
  const perMTok =
    t.inputTokens * rates.input +
    t.outputTokens * rates.output +
    t.cacheReadTokens * read +
    t.cacheWrite5mTokens * rates.input * 1.25 +
    t.cacheWrite1hTokens * rates.input * 2;
  const multiplier = speed === 'fast' ? (rates.fast ?? 1) : 1;
  return (perMTok / 1_000_000) * multiplier;
}
